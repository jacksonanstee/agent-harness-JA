import { runInNewContext } from 'node:vm';

import { describe, expect, it } from 'vitest';

import { createSecretRedactor, redact } from './redact.js';

// Issue #81. Every key is fake and assembled from parts, so no credential-shaped literal is committed.
const BODY36 = 'a1B2c3D4e5f6G7h8i9J0k1L2m3N4o5P6q7R8';
const key = (...parts: string[]): string => parts.join('');

const FAMILIES: Record<string, string> = {
  'aws-access-key-id': key('AK', 'IA', 'IOSFODNN7EXAMPLE'),
  'github-pat': key('gh', 'p_', BODY36),
  'github-oauth': key('gh', 'o_', BODY36),
  'github-app-token': key('gh', 's_', BODY36),
  'github-fine-grained-pat': key('github', '_pat_', 'A1b2C3d4E5'.repeat(8), 'A1'),
  'gitlab-pat': key('gl', 'pat-', 'ABCDEF1234567890abcd'),
  'slack-token': key('xo', 'xb-', '1234567890-abcdefghijklmnop'),
  'stripe-secret-key': key('sk', '_live_', '1234567890abcdefghijklmn'),
  'stripe-test-key': key('sk', '_test_', '1234567890abcdefghijklmn'),
  'google-api-key': key('AI', 'zaSy', 'A1234567890abcdefghijklmnopqrstuv'),
  'openai-api-key': key('sk', '-proj-', 'aB3'.repeat(25), 'T3Blbk', 'FJ', 'cD4'.repeat(25)), // as long as an issued one
  'anthropic-api-key': key('sk', '-ant-api03-', 'A1b2c3D4e5'.repeat(9), 'AA'),
  'npm-access-token': key('np', 'm_', BODY36),
  'pypi-upload-token': key('py', 'pi-', 'AgEIcHlwaS5vcmc', 'Ab1'.repeat(150)),
  'sendgrid-api-key': key('S', 'G.', 'A1b2c3d4e5F6g7h8i9j0k1', '.', 'A1b2c3d4e5F6g7h8i9j0k1L2m3n4o5P6q7r8s9t0u1v'),
  jwt: key('ey', 'J', 'A1b2c3d4e5'.repeat(2), '.ey', 'J', 'Z9y8x7w6v5'.repeat(2), '.', 'Sig4'.repeat(6)),
};
/** Families that keep a boundary on one side or both, with the reason in rules.ts. */
const NO_LETTER_BEFORE = new Set(['stripe-secret-key', 'stripe-test-key']);
const EXACT_ONLY: Record<string, string> = {
  'twilio-api-key': key('S', 'K', '0123456789abcdef0123456789abcdef'),
  'mailgun-api-key': key('ke', 'y-', '0123456789abcdef0123456789abcdef'),
  'openai-legacy-key': key('s', 'k-', 'A1b2c3D4e5'.repeat(4), 'F6g7h8I9'),
};
const families = Object.entries(FAMILIES);

/** No 8-character piece of the key's body survives: catches a partly covered key too. */
function expectGone(output: string, secret: string): void {
  for (let i = 0; i + 8 <= secret.length; i += 1) expect(output).not.toContain(secret.slice(i, i + 8));
}

describe('a key glued to a word character (#81)', () => {
  it.each(families)('%s: glued after', (id, secret) => {
    for (const glue of ['_prod', 'X', '9']) {
      const result = redact(`v=${secret}${glue}`);
      expect(result.findings.map((f) => f.rule_id)).toContain(id);
      expectGone(result.redacted, secret);
    }
  });

  it.each(families)('%s: glued before', (id, secret) => {
    for (const glue of NO_LETTER_BEFORE.has(id) ? ['KEY_', '9'] : ['KEY_', '9', 'x']) {
      const result = redact(`v ${glue}${secret} end`);
      expect(result.findings.map((f) => f.rule_id)).toContain(id);
      expectGone(result.redacted, secret);
    }
  });

  it.each(families)('%s: two and three keys with no separator', (_id, secret) => {
    expectGone(redact(`v=${secret}${secret}`).redacted, secret);
    expectGone(redact(`v=${secret}${secret}${secret}`).redacted, secret);
  });

  it('two keys of different families with no separator, in either order', () => {
    for (const [a, first] of families) {
      for (const [b, second] of families) {
        if (NO_LETTER_BEFORE.has(b) && a !== b && /[A-Za-z]$/.test(first)) continue;
        const out = redact(`v=${first}${second}`).redacted;
        expectGone(out, first);
        expectGone(out, second);
      }
    }
  });

  it('a second key that starts inside the first match is covered to its own end', () => {
    // The Slack body takes hyphens and letters, so it swallows the npm prefix's letters and stops at the underscore.
    const out = redact(`${FAMILIES['slack-token'] ?? ''}${FAMILIES['npm-access-token'] ?? ''}`).redacted;
    expect(out).not.toContain(BODY36.slice(-8));
  });
});

describe('the #81 security review, its own examples', () => {
  it('M1: a stray Google prefix joined to a real key by a hyphen', () => {
    const real = FAMILIES['google-api-key'] ?? '';
    const out = redact(`${key('AI', 'zaSy')}abcdefghij-${real}`).redacted;
    expect(out).toBe('[REDACTED:google-api-key]');
    expectGone(out, real);
  });

  it('L1: a word glued to two token segments and a hyphen, then a real JWT', () => {
    const seg = key('ey', 'J', 'A1b2C3d4E5f6');
    const signature = 'Zz9Yy8Xx7Ww6Vv5Uu4Tt';
    expect(redact(`X${seg}.${seg}-${seg}.${seg}.${signature}`).redacted).not.toContain(signature);
  });

  it('a JWT joined to the one before it by a hyphen, and one with a long header glued to a word', () => {
    const jwt = (header: number): string => `${key('ey', 'J', 'A1b2C3d4E5'.repeat(header / 10))}.${key('ey', 'J', 'F6g7H8i9J0')}.Zz9Yy8Xx7Ww6Vv5`;
    expect(redact(`${jwt(10)}-${jwt(10)}`).redacted).toBe('[REDACTED:jwt]');
    expect(redact(`x${jwt(200)} end`).redacted).toBe('x[REDACTED:jwt] end');
  });

  it('a rescan reads every start, the next character included', () => {
    const redactor = createSecretRedactor({ rules: [{ id: 'x', precision: 'high', description: 'd', pattern: /[AB]BB/, rescanInside: true }] });
    expect(redactor.redact('ABBB').redacted).toBe('[REDACTED:x]');
  });

  it('L3: a fine-grained GitHub key that starts inside the first match', () => {
    const real = FAMILIES['github-fine-grained-pat'] ?? '';
    expect(redact(`${key('github', '_pat_')}AAAA${real} end`).redacted).toBe('[REDACTED:github-fine-grained-pat] end');
  });

  it.each(['github-pat', 'github-oauth', 'github-app-token', 'npm-access-token', 'sendgrid-api-key'])('%s: a cut key glued to a whole one', (id) => {
    const secret = FAMILIES[id] ?? '';
    expectGone(redact(`${secret.slice(0, -2)}${secret} end`).redacted, secret);
  });

  // The search never ended before the fix; `vm` is what can stop a synchronous loop, so a regression is a red test.
  it.each([
    ['rescanInside', { pattern: /\p{Extended_Pictographic}KEY[0-9]{4}/u, rescanInside: true as const }, 'a \u{1F600}KEY1234 b', 'a [REDACTED:x] b'],
    ['an empty match', { pattern: /(?=\p{Extended_Pictographic})/u }, 'a \u{1F600} b', 'a [REDACTED:x]\u{1F600} b'],
  ])('M2: a custom u-flag rule with %s on an astral character ends', (_name, rule, text, expected) => {
    const redactor = createSecretRedactor({ rules: [{ id: 'x', precision: 'high', description: 'd', ...rule }] });
    const search = (): string => redactor.redact(text).redacted;
    expect(runInNewContext('search()', { search }, { timeout: 1000 })).toBe(expected);
  });
});

describe('a false start inside the prefix (#81)', () => {
  it.each(['aws-access-key-id', 'gitlab-pat'])('%s: the key is covered to its last character', (id) => {
    const secret = FAMILIES[id] ?? '';
    const prefix = secret.slice(0, id === 'gitlab-pat' ? 6 : 4);
    expect(redact(`${prefix}${secret} end`).redacted).toBe(`[REDACTED:${id}] end`);
  });
});

describe('a key split by a character nobody sees (#81)', () => {
  const ESC = '\u001b';
  const SPLITTERS: [string, string][] = [
    ['NUL', '\u0000'],
    ['zero-width space', '\u200b'],
    ['soft hyphen', '\u00ad'],
    ['bidi override', '\u202e'],
    ['C1 control', '\u0085'],
    ['colour sequence', `${ESC}[1;31m`],
    ['colour sequence with an invisible inside it', `${ESC}[\u200b31m`],
    ['tag character (astral)', '\u{E0041}'],
    ['JSON-escaped NUL', '\\u0000'],
    ['JSON-escaped colour sequence', '\\u001b[0m'],
    ['JSON-escaped colour sequence, upper-case hex', '\\u001B[0m'],
    ['JSON-escaped DEL, upper-case hex', '\\u007F'],
    ['JSON-escaped backspace', JSON.stringify('\b').slice(1, -1)],
    ['JSON-escaped form feed', JSON.stringify('\f').slice(1, -1)],
    ['JSON-escaped carriage return', JSON.stringify('\r').slice(1, -1)],
    ['colour sequence through JSON twice', JSON.stringify(JSON.stringify('\u001b[0m')).slice(3, -3)],
    ['NUL through JSON twice', JSON.stringify(JSON.stringify('\u0000')).slice(3, -3)],
  ];
  const all = [...families, ...Object.entries(EXACT_ONLY)];

  it.each(SPLITTERS)('%s', (_name, splitter) => {
    for (const [id, secret] of all) {
      for (const at of [2, 5, Math.floor(secret.length / 2), secret.length - 3]) {
        const text = `before\u200b ${secret.slice(0, at)}${splitter}${secret.slice(at)} after\u200b`;
        const result = redact(text);
        expect(result.findings.map((f) => f.rule_id)).toContain(id);
        // Exact: the text around the key, invisible characters included, is untouched.
        expect(result.redacted).toMatch(/^before\u200b \[REDACTED:[a-z-]+\] after\u200b$/);
      }
    }
  });

  it('finds a key that only the text as written shows: a NUL between two values', () => {
    // Taking the NUL out glues the key to a word, and this family keeps its boundary.
    expect(redact(`name\u0000${EXACT_ONLY['mailgun-api-key'] ?? ''}\u0000next`).redacted).toBe('name\u0000[REDACTED:mailgun-api-key]\u0000next');
  });

  it('reports the span in the original text', () => {
    const secret = FAMILIES['aws-access-key-id'] ?? '';
    const split = `${secret.slice(0, 9)}\u200b\u0000${secret.slice(9)}`;
    const finding = redact(`\u200bid ${split} end`).findings[0];
    expect(finding).toMatchObject({ start: 4, end: 4 + split.length, length: split.length });
  });

  it('leaves invisible characters alone when there is no key', () => {
    const text = 'a\u200bb \u001b[31mred\u001b[0m \u0000 \u{E0041} fin';
    expect(redact(text)).toEqual({ redacted: text, findings: [] });
  });

  it('keeps line breaks, tabs and spaces as separators', () => {
    const secret = FAMILIES['aws-access-key-id'] ?? '';
    for (const sep of ['\n', '\t', ' ']) expect(redact(secret.slice(0, 9) + sep + secret.slice(9)).findings).toEqual([]);
  });
});

describe('the new forms stay linear', () => {
  // Growth, not milliseconds, in CPU time and with the two sizes interleaved, so a loaded machine cannot decide it.
  // Linear gives about 4x for 4x the input, quadratic 16x.
  const cpuMs = (input: string): number => {
    const start = process.cpuUsage();
    redact(input);
    const used = process.cpuUsage(start);
    return (used.user + used.system) / 1000;
  };
  const growth = (small: string, large: string): number => {
    let least = Infinity;
    let most = Infinity;
    for (let i = 0; i < 8; i += 1) {
      least = Math.min(least, cpuMs(small));
      most = Math.min(most, cpuMs(large));
    }
    return most / Math.max(least, 1);
  };
  const HOSTILE: [string, string][] = [
    ['jwt prefixes', key('ey', 'J')],
    ['jwt prefixes with dots', `${key('ey', 'J').repeat(200)}.`],
    ['openai prefixes', key('s', 'k-')],
    ['openai infixes', key('s', 'k-', 'a'.repeat(20), 'T3Blbk', 'FJ')],
    ['slack prefixes', key('xo', 'xb-')],
    ['gitlab prefixes', key('gl', 'pat-')],
    ['aws prefixes', key('AK', 'IA')],
    ['joined stripe keys', FAMILIES['stripe-secret-key'] ?? ''],
    ['joined anthropic keys', FAMILIES['anthropic-api-key'] ?? ''],
    ['joined pypi keys', FAMILIES['pypi-upload-token'] ?? ''],
    ['private-key headers', key('-----BEGIN RSA PRIV', 'ATE KEY-----\n')],
    ['invisible characters', '\u200b'],
    ['unfinished colour sequences', '\u001b[1;1'],
    ['one long unfinished colour sequence', '1;'],
    ['backslashes', '\\'],
  ];
  it.each(HOSTILE)('%s', (name, unit) => {
    const lead = name.startsWith('one long') ? '\u001b[' : '';
    const of = (size: number): string => lead + unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
    expect(growth(of(32_000), of(128_000))).toBeLessThan(10);
  });
});
