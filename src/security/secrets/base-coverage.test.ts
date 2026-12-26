import { describe, expect, it } from 'vitest';

import { createSecretRedactor } from './redact.js';
import { SECRET_CORPUS } from './secret-corpus.js';

/**
 * The rule table as it was at 82723fa, before #81 loosened the word boundaries. FROZEN: do not update it when a rule
 * changes. A redactor may cover more than it used to, never less, and a pattern that covers more can still cover less of
 * one text: a match that starts earlier also ends earlier, inside a real key (the #81 security review, M1 and L1).
 */
const BASE_RULES: readonly (readonly [id: string, pattern: RegExp, entropy?: number])[] = [
  ['aws-access-key-id', /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/],
  ['aws-secret-access-key', /aws_?secret_?(?:access_?)?key['"]?\s{0,20}[:=]\s{0,20}['"]?([A-Za-z0-9/+=]{40})/i, 3.5],
  ['github-pat', /\bghp_[A-Za-z0-9]{36}\b/],
  ['github-fine-grained-pat', /\bgithub_pat_[A-Za-z0-9_]{82}\b/],
  ['github-oauth', /\bgho_[A-Za-z0-9]{36}\b/],
  ['github-app-token', /\bgh[us]_[A-Za-z0-9]{36}\b/],
  ['gitlab-pat', /\bglpat-[A-Za-z0-9_-]{20}\b/],
  ['slack-token', /\bxox[baprs]-[A-Za-z0-9-]{10,72}\b/],
  ['slack-webhook', /https:\/\/hooks\.slack\.com\/services\/T[A-Za-z0-9_]{8,12}\/B[A-Za-z0-9_]{8,12}\/[A-Za-z0-9_]{24}/],
  ['stripe-secret-key', /\b[sr]k_live_[A-Za-z0-9]{20,247}\b/],
  ['stripe-test-key', /\b[sr]k_test_[A-Za-z0-9]{20,247}\b/],
  ['google-api-key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['gcp-service-account', /"private_key_id"\s{0,3}:\s{0,3}"[a-f0-9]{40}"/],
  ['openai-api-key', /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,160}T3BlbkFJ[A-Za-z0-9_-]{20,160}\b/],
  ['openai-legacy-key', /\bsk-[A-Za-z0-9]{48}\b/],
  ['anthropic-api-key', /\bsk-ant-(?:api|admin)[A-Za-z0-9]{2,6}-[A-Za-z0-9_-]{80,120}\b/],
  ['npm-access-token', /\bnpm_[A-Za-z0-9]{36}\b/],
  ['pypi-upload-token', /\bpypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{50,1000}\b/],
  ['sendgrid-api-key', /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\b/],
  ['twilio-api-key', /\bSK[0-9a-fA-F]{32}\b/, 3],
  ['mailgun-api-key', /\bkey-[a-f0-9]{32}\b/],
  ['jwt', /\beyJ[A-Za-z0-9_-]{10,2000}\.eyJ[A-Za-z0-9_-]{10,2000}\.[A-Za-z0-9_-]{10,2000}\b/],
  ['private-key-block', /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]{0,40}-----|$)/],
  ['basic-auth-in-url', /[a-zA-Z][a-zA-Z0-9+.-]{1,20}:\/\/[^/\s:@]{1,64}:[^/\s@]{1,64}@[^\s]{1,256}/],
  ['generic-keyword-secret', /(?:api_?key|secret|token|password|passwd|pwd)['"]?\s{0,20}[:=]\s{0,20}['"]([A-Za-z0-9/+_=-]{16,64})['"]/i, 3.5],
];

const entropyOf = (value: string): number => {
  const counts = new Map<string, number>();
  for (const ch of value) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  return -[...counts.values()].reduce((sum, n) => sum + (n / value.length) * Math.log2(n / value.length), 0);
};
const BASE_GLOBAL = BASE_RULES.map(([id, pattern, entropy]) => ({ id, entropy, pattern: new RegExp(pattern.source, `${pattern.flags}g`) }));
const baseSpans = (text: string): { start: number; end: number }[] =>
  BASE_GLOBAL.flatMap(({ pattern, entropy }) =>
    [...text.matchAll(pattern)]
      .filter((m) => entropy === undefined || entropyOf(m[1] ?? m[0]) >= entropy)
      .map((m) => ({ start: m.index, end: m.index + m[0].length })),
  );

const redactor = createSecretRedactor({ maxFindings: 1_000_000 });
/** The base's spans that the redactor does not cover whole. */
function uncovered(text: string): string[] {
  const spans = baseSpans(text);
  if (spans.length === 0) return [];
  const covered = new Uint8Array(text.length);
  for (const f of redactor.redact(text).findings) covered.fill(1, f.start, f.end);
  return spans.filter((s) => covered.subarray(s.start, s.end).includes(0)).map((s) => text.slice(s.start, s.end));
}

// One key per base rule, cut out of the corpus by the base's own pattern; three rules have no corpus case.
const MORE = [
  'sk-' + 'A1b2c3D4e5'.repeat(4) + 'F6g7h8I9',
  'ghs' + '_' + 'a1B2c3D4e5f6G7h8i9J0k1L2m3N4o5P6q7R8',
  'sk' + '_test_' + '1234567890abcdefghijklmn',
];
const SAMPLES = BASE_RULES.map(([id, pattern]) => {
  const key = [...SECRET_CORPUS.filter((c) => c.expect !== 'benign').map((c) => c.text), ...MORE].map((text) => pattern.exec(text)?.[0]).find((m) => m !== undefined);
  if (key === undefined) throw new Error(`no sample for ${id}`);
  return { id, key };
});

const LEADS = ['', 'x', '9', '_', '-', ' '];
const JOINS = ['', '-', '_', '.', '_-', ' ', '\n', '\u200b', '\u0000'];
const TAILS = ['', 'z', '_', '-', ' end'];

/** Counts first, so the loop makes one assertion and not tens of thousands. */
function expectAllCovered(texts: Iterable<string>): void {
  const lost: string[] = [];
  let checked = 0;
  for (const text of texts) {
    if (baseSpans(text).length === 0) continue;
    checked += 1;
    if (uncovered(text).length > 0) lost.push(text);
  }
  expect(lost.length === 0 ? [] : [`${lost.length} of ${checked}`, ...lost.slice(0, 5)]).toEqual([]);
  expect(checked).toBeGreaterThan(20);
}

describe('everything the rules redacted before #81 is still redacted', () => {
  it.each(SAMPLES)('$id: alone, and glued to words, separators and unseen characters', ({ key }) => {
    expectAllCovered(LEADS.flatMap((lead) => JOINS.flatMap((join) => TAILS.map((tail) => lead + join + key + tail))));
  });

  // A piece of a key, then a whole one: the piece is what makes a match start too early.
  it.each(SAMPLES)('$id: after every length of a piece of the same key', ({ key }) => {
    const texts: string[] = [];
    const most = Math.min(key.length, 260);
    for (let cut = 1; cut <= most; cut += 1) {
      for (const join of JOINS) for (const lead of ['', 'x']) for (const tail of ['', '-', `-${key}`]) texts.push(lead + key.slice(0, cut) + join + key + tail);
    }
    expectAllCovered(texts);
  });

  it.each(SAMPLES)('$id: after a piece of every other key, and before one', ({ key }) => {
    const texts: string[] = [];
    for (const other of SAMPLES) {
      for (const part of [0.15, 0.4, 0.7, 1]) {
        const piece = other.key.slice(0, Math.ceil(other.key.length * part));
        for (const join of JOINS) texts.push(piece + join + key, `x${piece}${join}${key}-`, key + join + piece, `x${key}${join}${piece}`);
      }
    }
    expectAllCovered(texts);
  });

  it('JWT pieces of one, two and three segments before a whole token', () => {
    const seg = (n: number): string => 'ey' + 'J' + 'Ab1Cd2Ef3Gh4Ij5'.slice(0, n);
    const token = `${seg(12)}.${seg(12)}.Zz9Yy8Xx7Ww6Vv5Uu4Tt`;
    const joins = ['-', '.', '', '_'];
    const texts: string[] = [];
    for (const lead of ['X', '', ' ', '-']) {
      for (const n1 of [3, 10, 14]) {
        for (const n2 of [3, 10, 14]) {
          for (const j1 of joins) for (const j2 of joins) for (const j3 of joins) for (const end of ['', '.Qq1Ww2Ee3Rr4', `.${token}`, `-${token}`]) texts.push(lead + seg(n1) + j1 + seg(n2) + j2 + token + j3 + token + end);
        }
      }
    }
    expectAllCovered(texts);
  });

  it('two JWTs joined by a hyphen, the first signature and the second header together past the 2,000 cap', () => {
    const run = (n: number): string => 'Ab1Cd2Ef3Gh4Ij5'.repeat(140).slice(0, n);
    const texts: string[] = [];
    for (const signature of [20, 1000, 1680, 1690, 1990]) {
      for (const header of [20, 300, 305, 310, 600]) texts.push(`tok ${'ey' + 'J'}${run(20)}.${'ey' + 'J'}${run(20)}.${run(signature)}-${'ey' + 'J'}${run(header)}.${'ey' + 'J'}${run(40)}.${run(43)} end`);
    }
    expectAllCovered(texts);
  });
});
