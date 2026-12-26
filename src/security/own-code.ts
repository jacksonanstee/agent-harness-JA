import { readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Where this copy of the harness is installed: from the running module, never the working directory. */
const PACKAGE_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const PACKAGE_NAME = 'agent-harness-ja';

interface Manifest {
  readonly name?: unknown;
  readonly dependencies?: Readonly<Record<string, unknown>>;
  readonly optionalDependencies?: Readonly<Record<string, unknown>>;
  readonly peerDependencies?: Readonly<Record<string, unknown>>;
  readonly peerDependenciesMeta?: Readonly<Record<string, { readonly optional?: unknown } | null>>;
}

function manifestOf(dir: string): Manifest | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    return typeof parsed === 'object' && parsed !== null ? parsed : null;
  } catch {
    return null; // not installed there: the caller looks one folder up, as Node does
  }
}

/** Where Node would find `name` for a module in `from`, or null. */
function findPackage(name: string, from: string): string | null {
  for (let dir = from; ; dir = dirname(dir)) {
    const found = join(dir, 'node_modules', name);
    if (basename(dir) !== 'node_modules' && manifestOf(found) !== null) return found;
    if (dirname(dir) === dir) return null;
  }
}

/**
 * The folders that hold the code enforcing the rules (ADR-0042, amended
 * 23/12/2026): `dist` in a checkout, whose source stays editable, or the whole
 * package in an install; and every package it loads, wherever npm put it. The
 * rest of `node_modules` is left out: a test runner keeps its cache there.
 * Null when `root` is not this package, as in a bundle. `missing` names the packages
 * that were not found, but not an optional one: those are often for another platform.
 */
function ownCode(root: string): { dirs: string[]; missing: string[] } | null {
  const top = resolve(root);
  if (manifestOf(top)?.name !== PACKAGE_NAME) return null;
  const own = top.split(sep).includes('node_modules') ? top : join(top, 'dist');
  const found = new Set<string>();
  const missing = new Set<string>();
  const queue = [realpathSync(top)];
  for (let dir = queue.pop(); dir !== undefined; dir = queue.pop()) {
    const manifest = manifestOf(dir);
    for (const name of Object.keys({ ...manifest?.dependencies, ...manifest?.optionalDependencies, ...manifest?.peerDependencies })) {
      const at = findPackage(name, dir);
      const optional = manifest?.optionalDependencies?.[name] !== undefined || manifest?.peerDependenciesMeta?.[name]?.optional === true;
      if (at === null && !optional) missing.add(name);
      if (at === null || found.has(at)) continue;
      found.add(at);
      queue.push(realpathSync(at));
    }
  }
  return { dirs: [own, ...found], missing: [...missing].sort() };
}

export function ownCodeDirs(root: string = PACKAGE_ROOT): string[] {
  return ownCode(root)?.dirs ?? [];
}

/** What to tell the operator when some of that code could not be found, so is not protected: one line, or none. */
export function ownCodeWarnings(root: string = PACKAGE_ROOT): string[] {
  const code = ownCode(root);
  if (code === null) return ["the harness's own installed code is not protected from the agent: its package folder was not found"];
  return code.missing.length === 0 ? [] : [`part of the harness's own installed code is not protected from the agent: not found: ${code.missing.join(', ')}`];
}
