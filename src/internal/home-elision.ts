import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';

/**
 * Writes the operator's home directory as `~` in text bound for a RETAINED sink (telemetry rows, the memory summary):
 * issue #59, option 2. Never on text the model or the terminal sees, and never on a digest pre-image (ADR-0027 decision 5).
 *
 * ADR-0027 decision 3 governs the shape. The transform reads the home directory of the process, which can be well formed
 * and still not be the one in the text (a container's `/root`, output from another machine), so every row that passed
 * through it says whether it replaced anything in the text it KEPT. `applied: false` never means "no home path here", and
 * `applied: true` never means the rest of the row is clean: directory names below the home are kept (decision 4).
 */
export const HOME_ELISION_ID = 'home-tilde-v1';

export interface HomeElision {
  readonly applied: boolean;
  readonly transform: typeof HOME_ELISION_ID;
}

const escapeRegExp = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');

/** A path segment as text holds it: raw, or escaped by JSON.stringify where that differs. */
function segmentSource(segment: string): string {
  const inJson = JSON.stringify(segment).slice(1, -1);
  return inJson === segment ? escapeRegExp(segment) : `(?:${escapeRegExp(segment)}|${escapeRegExp(inJson)})`;
}

/**
 * The home's spelling in text, or null for one that must not be replaced: empty, relative, a root, or a single segment
 * (`/root`, `/home`), which names nobody and would rewrite unrelated paths.
 */
function homeSource(home: string): string | null {
  const windows = /^(?:[A-Za-z]:[\\/]|\\\\)/.test(home);
  if (!windows && !home.startsWith('/')) return null;
  const segments = home.split(windows ? /[\\/]+/ : /\/+/).filter((segment) => segment !== '' && segment !== '.');
  const drive = /^[A-Za-z]:/.test(home) ? segments.shift() : undefined;
  if (segments.length < 2) return null;
  // Backslashes before a `/` are JSON's optional `\/`; a Windows `\` is doubled each time it is put inside JSON.
  const separator = windows ? '(?:\\\\{0,8}/|\\\\{1,8})' : '\\\\{0,8}/';
  // Between segments `//` and `/./` are the same place. Not in front: the `//` of `file:///Users` is not the home's.
  const inner = windows ? separator : `${separator}(?:\\.?${separator}){0,4}`;
  return (drive === undefined ? '' : escapeRegExp(drive)) + separator + segments.map(segmentSource).join(inner);
}

/**
 * What may not follow the home, or the match is another directory (`/Users/jack` in `/Users/jackdaw`, `jack-old`,
 * `jack.bak`). Anything else ends it, so `pwd` output inside JSON (`/Users/jack\n`) and prose are covered. The cost:
 * a sibling named `jack (work)` is written `~ (work)`.
 */
const NOT_CONTINUED = '(?!\\.*[\\p{L}\\p{M}\\p{N}_-])';

/**
 * The process's home directory as given, with its links resolved, and without macOS's `/private` in front. None when
 * there is no telling: `homedir()` throws for a user id with no passwd entry and no HOME, and that must not end a run.
 */
export function operatorHomes(readHome: () => string = homedir): string[] {
  const homes: string[] = [];
  try {
    homes.push(readHome());
    homes.push(realpathSync(homes[0] ?? ''));
  } catch {
    // No home, or one that does not exist: no further spelling to look for.
  }
  return [...new Set(homes.flatMap((h) => (h.startsWith('/private/') ? [h, h.slice('/private'.length)] : [h])))];
}

/**
 * Run it after redaction and BEFORE truncation (`cut`): a cut inside the home would leave part of the user's name.
 * Letter case is ignored, as macOS and Windows ignore it; on Linux that also takes a sibling that differs only in case.
 */
export function elideHome(
  text: string,
  homes: readonly string[] = operatorHomes(),
  cut: (text: string) => string = (whole) => whole,
): { text: string; homeElision: HomeElision } {
  const spellings = new Set(homes.flatMap((home) => [home, home.normalize('NFC'), home.normalize('NFD')]));
  const sources = [...spellings].flatMap((home) => homeSource(home) ?? []);
  const out = sources.length === 0 ? text : text.replace(new RegExp(`(?:${sources.join('|')})${NOT_CONTINUED}`, 'giu'), '~');
  const kept = cut(out);
  return { text: kept, homeElision: { applied: kept !== cut(text), transform: HOME_ELISION_ID } };
}
