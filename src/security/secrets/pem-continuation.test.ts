import { describe, expect, it } from 'vitest';

import { CLOSED_PRIVATE_KEY, continuePrivateKey, OPEN_PRIVATE_KEY, opensUnterminatedPrivateKey, PEM_END_FENCE_SOURCE, PRIVATE_KEY_HEADER_SOURCE, PRIVATE_KEY_IDLE_BLOCKS, PRIVATE_KEY_MARKER } from './pem-continuation.js';
import { redact } from './redact.js';
import { DEFAULT_SECRET_RULES } from './rules.js';

// Issue #111: carrying an open private-key block from one text to the next.
// Test keys are built from pieces so no line of this file reads as a real key.
const BEGIN = '-----BEGIN RSA ' + 'PRIVATE KEY-----';
const END = '-----END RSA ' + 'PRIVATE KEY-----';
const BODY = 'MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn' + '/ygWyF8PbnGy0AHB7MaGzZ4bU0Ij5h';

describe('the shared sources are the rule\'s own (#111)', () => {
  it('private-key-block is built from the header and fence sources, and writes the marker', () => {
    const rule = DEFAULT_SECRET_RULES.find((r) => r.id === 'private-key-block');
    expect(rule?.pattern.source).toBe(`${PRIVATE_KEY_HEADER_SOURCE}[\\s\\S]*?(?:${PEM_END_FENCE_SOURCE}|$)`);
    expect(redact(`${BEGIN}\n${BODY}\n${END}`).redacted).toBe(PRIVATE_KEY_MARKER);
  });
});

describe('opensUnterminatedPrivateKey (#111)', () => {
  it.each([
    ['a header then key body, no fence', `part one:\n${BEGIN}\n${BODY}`, true],
    ['a header that ends the text (the body comes next)', `here it is:\n${BEGIN}\n`, true],
    ['a closed block', `${BEGIN}\n${BODY}\n${END}`, false],
    ['a closed block then a second, open one', `${BEGIN}\n${END}\nnext:\n${BEGIN}\n${BODY}`, true],
    ['a header mentioned inside prose (review: no over-redaction)', `Look for the line \`${BEGIN}\` at the top of the file.`, false],
    ['a header followed by a hex hash, not key body', `${BEGIN}\n${'a'.repeat(20)}${'0'.repeat(20)}`, false],
    ['review: a header then only armour headers and a blank line (ENCRYPTED PEM, PGP)', `${BEGIN}\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0A1B2C3D4E5F60718293A4B5C6D7E8F9\n\n`, true],
    ['review: a header then a partial first body line', `${BEGIN}\nMIIEowIBAAKCAQEA0Z3V`, true],
    ['review: a header then a quoted partial line', `> ${BEGIN}\n> MIIEowIBAAKC`, true],
    ['a header then prose', `${BEGIN}\nis the line a key starts with.`, false],
    ['no header', `${BODY}\n${END}`, false],
    ['a public key header', `-----BEGIN PUBLIC KEY-----\n${BODY}`, false],
    ['nothing', '', false],
  ])('%s', (_label, text, open) => {
    expect(opensUnterminatedPrivateKey(text)).toBe(open);
  });
});

describe('continuePrivateKey (#111)', () => {
  const M = PRIVATE_KEY_MARKER;
  const go = (text: string) => continuePrivateKey(OPEN_PRIVATE_KEY, text);

  it('a closed carry passes the text through', () => {
    expect(continuePrivateKey(CLOSED_PRIVATE_KEY, `${BODY}\n${END}`)).toEqual({ text: `${BODY}\n${END}`, redacted: false, carry: CLOSED_PRIVATE_KEY });
  });

  it('body lines and the END fence become markers; what follows the fence is untouched', () => {
    expect(go(`${BODY}\n${BODY}\n${END}\nThat is the key.`)).toEqual({ text: `${M}\n${M}\n${M}\nThat is the key.`, redacted: true, carry: CLOSED_PRIVATE_KEY });
  });

  it('a prose lead-in is kept and the body after it replaced (the issue\'s "part two:")', () => {
    expect(go(`part two:\n${BODY}\n${END}`).text).toBe(`part two:\n${M}\n${M}`);
  });

  it.each([
    ['a blockquote', `> ${BODY}`, `> ${M}`],
    ['a bullet', `- ${BODY}`, `- ${M}`],
    ['a line number', `12 | ${BODY}`, `12 | ${M}`],
    ['backticks', `\`${BODY}\``, `\`${M}\``],
    ['a trailing comment', `${BODY} # line 2`, `${M} # line 2`],
    ['base64url', `${BODY.replace(/\+/g, '-').replace(/\//g, '_')}`, M],
  ])('review: a decorated body line (%s) has its body replaced, the decoration kept', (_label, line, want) => {
    expect(go(`${line}\n${END}`).text).toBe(`${want}\n${M}`);
  });

  it('review: a JSON-escaped body on one line (literal \\n) is replaced run by run', () => {
    // The `n` of an escaped `\n` joins the next run, so the marker takes it: cosmetic, the key material is what matters.
    const { text } = go(`"${BODY}\\n${BODY}\\n${END}"`);
    expect(text).not.toContain(BODY.slice(0, 20));
    expect(text).not.toContain(BODY.slice(-20));
    expect(text).not.toContain('-----END');
    expect(text.startsWith(`"${M}`)).toBe(true);
  });

  it('CRLF line endings', () => {
    expect(go(`${BODY}\r\n${BODY}\r\n${END}\r\nok`).text).toBe(`${M}\r\n${M}\r\n${M}\r\nok`);
  });

  it('armour headers, blank lines and a short final line are body when more body or the fence follows', () => {
    expect(go(`Proc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,ABC\n\n${BODY}\nAQAB\n${END}`).text).toBe(`${M}\n${M}\n\n${M}\n${M}\n${M}`);
  });

  it('review: a short base64 remnant on its own (a mid-line block boundary) is body when the fence follows', () => {
    expect(go(`AQAB\n${END}`).text).toBe(`${M}\n${M}`);
    expect(go(`AQAB${END} done`).text).toBe(`${M} done`);
  });

  it('a short word with nothing key-like after it is kept', () => {
    expect(go('Done\nThanks').text).toBe('Done\nThanks');
  });

  it('review: hashes, paths, long identifiers and a Version: line are never body (no over-redaction)', () => {
    const text = `${'a1b2c3d4e5'.repeat(4)}\n/usr/local/bin/node\nInternationalizationServiceFactoryProvider\nVersion: 1.4.2`;
    expect(go(text)).toEqual({ text, redacted: false, carry: { open: true, idle: 1 } });
  });

  it('body and no fence: the key stays open with the idle count reset', () => {
    expect(go(`${BODY}\n${BODY}`)).toEqual({ text: `${M}\n${M}`, redacted: true, carry: OPEN_PRIVATE_KEY });
  });

  it('review: a blank text leaves the carry as it was', () => {
    for (const blank of ['', '\n', '  \n\n']) expect(go(blank)).toEqual({ text: blank, redacted: false, carry: OPEN_PRIVATE_KEY });
  });

  it(`review: prose counts towards ${PRIVATE_KEY_IDLE_BLOCKS} idle texts; the key closes only after that many in a row`, () => {
    let carry = OPEN_PRIVATE_KEY;
    for (let i = 1; i < PRIVATE_KEY_IDLE_BLOCKS; i += 1) {
      carry = continuePrivateKey(carry, 'Let me check the file first.').carry;
      expect(carry).toEqual({ open: true, idle: i });
    }
    expect(continuePrivateKey(carry, 'Moving on.').carry).toEqual(CLOSED_PRIVATE_KEY);
    // Body before the limit resets it.
    expect(continuePrivateKey({ open: true, idle: PRIVATE_KEY_IDLE_BLOCKS - 1 }, BODY).carry).toEqual(OPEN_PRIVATE_KEY);
  });

  it('review: a decorated short line is body when the fence follows, its decoration kept', () => {
    expect(go(`> ${BODY}\n> AQAB\n> ${END}`).text).toBe(`> ${M}\n> ${M}\n> ${M}`);
    expect(go(`> AQAB${END}`).text).toBe(`> ${M}`);
  });

  it('a short last line equal to its own line number has the key text replaced, not the number', () => {
    expect(go(`12 | 12\n13 | ${END}`).text).toBe(`12 | ${M}\n13 | ${M}`);
  });

  it('review: a short line right after body is body even with the fence in the next text', () => {
    expect(go(`${BODY}\nAQAB`)).toEqual({ text: `${M}\n${M}`, redacted: true, carry: OPEN_PRIVATE_KEY });
  });

  it('review: paths and URLs with a digit and a capital are not key body (they mix / with - or _)', () => {
    const text = 'Opened https://github.com/example-owner/agent-harness-JA/pull/100\nSee /Users/Charlie/Documents/agent-harness-JA/src/session2/x.ts';
    expect(go(text)).toEqual({ text, redacted: false, carry: { open: true, idle: 1 } });
  });

  it('a base64url key line (no / or +) is still body, with no fence after it to say so', () => {
    expect(go('AbCd012_-'.repeat(6))).toEqual({ text: M, redacted: true, carry: OPEN_PRIVATE_KEY });
  });

  it.each(['-', '_', '--'])('a key line with %j straight before it (a removed diff line) is still body, with no fence', (prefix) => {
    const line = `${prefix}${BODY}`;
    const out = continuePrivateKey(OPEN_PRIVATE_KEY, `${line}\n${line}`);
    expect(out.text).not.toContain(BODY);
    expect(out.carry).toEqual(OPEN_PRIVATE_KEY);
    expect(opensUnterminatedPrivateKey(`-${BEGIN}\n${line}`)).toBe(true);
  });

  const URL_BODY = BODY.replace(/\+/g, '-').replace(/\//g, '_');
  it.each([
    ['grep -n -A', `12-${BODY}`],
    ['grep -A with a file name', `key.pem-${BODY}`],
    ['grep -n -A with a file name', `certs/my-key.pem-12-${BODY}`],
    ['dashes after it', `${BODY}-----`],
    ['a removed word in a word diff', `[-${BODY}-]`],
    ['a coloured removed diff line', `\u001b[31m-${BODY}\u001b[m`],
    ['base64url on an added diff line', `+${URL_BODY}`],
    ['base64url as an added word', `{+${URL_BODY}+}`],
    ['base64url on a coloured added line', `\u001b[32m+${URL_BODY}\u001b[m`],
  ])('a key line glued to what a tool prints beside it (%s) is body, with no fence', (_label, line) => {
    const out = go(`${line}\n${line}`);
    expect(out.text).not.toContain(BODY.slice(0, 20));
    expect(out.text).not.toContain(BODY.slice(-20));
    expect(out.text).not.toContain(URL_BODY.slice(0, 20));
    expect(out.carry).toEqual(OPEN_PRIVATE_KEY);
    expect(opensUnterminatedPrivateKey(`${BEGIN}\n${line}`)).toBe(true);
  });

  it('a part with just enough changes between capital, small letter and digit is body behind a grep prefix (zeros in a key read as a run of A)', () => {
    expect(go(`key-2-${'A'.repeat(14)}B3zQ${'A'.repeat(14)}c2hQAAk9AA+AAAA`).text).toBe(M);
  });

  it('a run in one alphabet needs no more than a capital, a small letter and a digit', () => {
    expect(go(`A1${'a'.repeat(40)}`).text).toBe(M);
  });

  it('paths and URLs with a long part between dashes, a capital and a digit are kept', () => {
    const text = [
      '/Users/Charlie2/Documents/Projects/MyApplication/src/agent-harness/x.ts',
      '+/Users/Charlie2/Documents/Projects/MyApplication/src/agent-harness/x.ts',
      'https://example.com/Docs/Version2/GettingStarted/Installation/Guide/how-to',
      '/opt/homebrew/Cellar/x264/r3222/INSTALL_RECEIPT.json',
      '12-/Library/Frameworks/Python3/Versions/Current/Resources/English/x_y',
      // Close to key text in one way each: camel case, a long part with no digit, a short dense part, and a dense whole with short parts.
      '/Applications/MyApplication2/SomeFrameworkKit/UserViewModel/x-y',
      '/src/UserAccountSettingsPanelHeaderViewModelFactoryBuilder/index-v2',
      '/files/a1B2c3D4e5F6g7H8-/shared-with-the-whole-team',
      '+/Lib/Abc1/Def2/Ghi3/Jkl4-x/Mno5/Pqr6/Stu7/Vwx8/Yza9',
    ].join('\n');
    expect(go(text)).toEqual({ text, redacted: false, carry: { open: true, idle: 1 } });
  });

  it('the shared carries are frozen', () => {
    expect(Object.isFrozen(OPEN_PRIVATE_KEY) && Object.isFrozen(CLOSED_PRIVATE_KEY)).toBe(true);
  });

  it('a short tail alone in a text, with no body or fence beside it, is kept (residual: it cannot be told from a short word)', () => {
    expect(go('AQAB').text).toBe('AQAB');
  });

  it('re-check: a header followed by a bare ``` fence opens, so a key in a new code block is carried', () => {
    expect(opensUnterminatedPrivateKey(`\`\`\`\n${BEGIN}\n\`\`\`\n`)).toBe(true);
  });

  it('re-check (D): a long interior whitespace run stays linear in both helpers', () => {
    const line = `x${' '.repeat(200_000)}y`;
    const t0 = performance.now();
    go(line);
    opensUnterminatedPrivateKey(`${BEGIN}\n${line}`);
    expect(performance.now() - t0).toBeLessThan(500);
  });
});

