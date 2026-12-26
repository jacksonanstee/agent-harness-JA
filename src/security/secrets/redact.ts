import { INVISIBLES, TERMINAL_UNSAFE } from '../../internal/sanitize.js';
import { DEFAULT_SECRET_RULES } from './rules.js';
import type {
  RedactorOptions,
  RedactResult,
  SecretFinding,
  SecretRedactor,
  SecretRule,
} from './types.js';

const DEFAULT_MAX_FINDINGS = 50;

/**
 * Hard cap on the text `redact()` scans (128 KiB). Beyond this the tail is
 * dropped and replaced with a marker — NEVER emitted raw. Bounds the
 * synchronous cost of the private-key rule's lazy body on attacker-sized tool
 * output (a >256 KB blob of unterminated `-----BEGIN … PRIVATE KEY-----`
 * headers is otherwise O(len · cap); see ADR-0013). 128 KB dwarfs any real
 * secret-bearing snippet. The redacted text now has TWO consumers (issue #84,
 * D1, S-4): the 200-char telemetry summary AND the model-facing tool-output
 * copy rewritten in place. An oversized leaf therefore reaches the model with
 * the `[REDACTED:oversized-input]` marker in place of its unscanned tail —
 * never the raw tail — and the session flags the rewrite `truncated`.
 */
const MAX_INPUT = 131_072;
export const OVERSIZED_MARKER = '[REDACTED:oversized-input]';

/**
 * Shannon entropy in bits/char. Used to gate heuristic rules: a real 40-char
 * vendor credential scores ~4+ bits/char, while a repeated-char placeholder
 * scores low.
 */
function shannonEntropy(value: string): number {
  if (value.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const ch of value) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

interface RawMatch {
  ruleId: string;
  ruleIndex: number;
  start: number;
  end: number;
}

/**
 * The token whose entropy is gated: a rule with a capture group gates on group
 * 1 (the secret inside `key = "<secret>"`); otherwise on the whole match.
 */
function gatedToken(match: RegExpMatchArray): string {
  return match[1] ?? match[0];
}

function collectMatches(rule: SecretRule, ruleIndex: number, text: string, pattern: RegExp = rule.pattern): RawMatch[] {
  const out: RawMatch[] = [];
  try {
    const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
    const global = new RegExp(pattern.source, flags);
    for (let match = global.exec(text); match !== null; match = global.exec(text)) {
      if (rule.rescanInside === true || match[0] === '') {
        // Past the whole character: from inside a surrogate pair a `u` pattern steps back and finds the same match for ever.
        global.lastIndex = match.index + ((text.codePointAt(match.index) ?? 0) > 0xffff ? 2 : 1);
      }
      if (rule.entropy !== undefined && shannonEntropy(gatedToken(match)) < rule.entropy) {
        continue;
      }
      out.push({
        ruleId: rule.id,
        ruleIndex,
        start: match.index,
        end: match.index + match[0].length,
      });
    }
  } catch {
    // One malformed rule must never leave the redactor unable to run.
    return [];
  }
  return pattern === rule.pattern && rule.joined !== undefined ? [...out, ...collectMatches(rule, ruleIndex, text, rule.joined)] : out;
}

/**
 * What can sit inside a key without a reader seeing it (issue #81), in the order it is taken out: invisible characters
 * first, since one can sit inside a colour sequence; then whole colour and cursor sequences; then the control characters
 * left. TAB and LF stay: they separate. The backslash forms are the same characters after JSON.stringify, once or more,
 * which is how a structured tool result reaches the telemetry copy.
 */
const SPLITTERS: readonly RegExp[] = [
  new RegExp(INVISIBLES.source, INVISIBLES.flags),
  /(?:\u001b|\\{1,8}u001[bB])\[[0-?]{0,64}[ -/]{0,8}[@-~]/g,
  new RegExp(`${TERMINAL_UNSAFE.source}|\\\\{1,8}(?:[bfr]|u00(?:0[0-8bcefBCEF]|1[0-9a-fA-F]|7[fF]|[89][0-9a-fA-F]))`, 'g'),
];

interface JoinedView {
  text: string;
  /** For each character of `text`, its index in the original. */
  at: readonly number[];
}

/** `text` with every splitter deleted, or null when it holds none. Only ever SEARCHED: what is emitted is cut from the original. */
function joinedView(text: string): JoinedView | null {
  let view: JoinedView | null = null;
  for (const splitter of SPLITTERS) {
    const source: string = view?.text ?? text;
    const kept: string[] = [];
    const at: number[] = [];
    let cursor = 0;
    const keep = (end: number): void => {
      kept.push(source.slice(cursor, end));
      for (let i = cursor; i < end; i += 1) at.push(view?.at[i] ?? i);
    };
    for (const match of source.matchAll(splitter)) {
      keep(match.index);
      cursor = match.index + match[0].length;
    }
    if (cursor === 0) continue;
    keep(source.length);
    view = { text: kept.join(''), at };
  }
  return view;
}

/** A match in the joined view, as the span it covers in the original, splitters included. */
function toOriginal(match: RawMatch, at: readonly number[]): RawMatch {
  return { ...match, start: at[match.start] ?? match.start, end: (at[match.end - 1] ?? match.end - 1) + 1 };
}

export function createSecretRedactor(opts: RedactorOptions = {}): SecretRedactor {
  const rules = opts.rules ?? DEFAULT_SECRET_RULES;
  const maxFindings = opts.maxFindings ?? DEFAULT_MAX_FINDINGS;

  function redact(text: string): RedactResult {
    if (typeof text !== 'string') {
      throw new TypeError(`redact() expects a string, got ${String(text)}`);
    }

    // Cap the scanned length. The dropped tail is replaced with a marker, not
    // emitted raw, so this can never leak; it bounds the private-key rule's
    // worst-case scan on oversized attacker input.
    const oversized = text.length > MAX_INPUT;
    const scanned = oversized ? text.slice(0, MAX_INPUT) : text;

    // Both views, since either can hold a match the other lacks: deleting a NUL between two values can glue a key to a word.
    const joined = joinedView(scanned);
    const candidates = rules.flatMap((rule, i) => [
      ...collectMatches(rule, i, scanned),
      ...(joined === null ? [] : collectMatches(rule, i, joined.text).map((m) => toOriginal(m, joined.at))),
    ]);

    // Overlap resolution: earliest start wins; at the same start the longer
    // span wins (a private-key block beats a JWT-shaped line inside it); ties
    // break by rule-table order for determinism. A later match that starts inside
    // an accepted one and runs past it extends it: dropping it would leave the
    // rest of a second, joined key in the text (#81).
    candidates.sort(
      (a, b) => a.start - b.start || b.end - b.start - (a.end - a.start) || a.ruleIndex - b.ruleIndex,
    );

    const accepted: RawMatch[] = [];
    for (const m of candidates) {
      const last = accepted.at(-1);
      if (last === undefined || m.start >= last.end) accepted.push(m);
      else if (m.end > last.end) accepted[accepted.length - 1] = { ...last, end: m.end };
    }

    // Single-pass rebuild. Redaction is NEVER capped — every accepted span is
    // replaced even past maxFindings; only the findings array is capped.
    let out = '';
    let cursor = 0;
    const findings: SecretFinding[] = [];
    for (const m of accepted) {
      out += scanned.slice(cursor, m.start) + `[REDACTED:${m.ruleId}]`;
      cursor = m.end;
      if (findings.length < maxFindings) {
        findings.push({ rule_id: m.ruleId, start: m.start, end: m.end, length: m.end - m.start });
      }
    }
    out += scanned.slice(cursor);
    // Dropped tail replaced with a marker — never emitted raw.
    if (oversized) out += ` ${OVERSIZED_MARKER}`;

    return { redacted: out, findings };
  }

  return { redact };
}

const defaultRedactor = createSecretRedactor();

/** Module-level default (mirrors injection `scan()` / router `route()`). */
export function redact(text: string): RedactResult {
  return defaultRedactor.redact(text);
}
