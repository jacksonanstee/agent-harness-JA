import { describe, expect, it } from 'vitest';

import { spelledOut } from './shell-words.js';

// The readings of a command that spells letters by number (`$'\x2e'`), for `self-protection.ts` (ADR-0051). What each shell makes of
// them was seen in bash 3.2 and zsh 5.9; the readings need only hold it.

describe('spelledOut', () => {
  it.each([
    ['no quote with numbers', `cat 'a\\056b' "$x"`, [`cat 'a\\056b' "$x"`]],
    ['a NUL in the command itself', 'a\0b', ['ab']],
    ['more NULs than bytes in a name', '\0'.repeat(300), ['']],
  ])('leaves %s as written: one reading', (_name, command, readings) => {
    expect(spelledOut(command)).toEqual(readings);
  });

  it.each([
    ['octal', `$'\\056x'`],
    ['hexadecimal', `$'\\x2ex'`],
    ['four digits', `$'\\u002ex'`],
    ['eight digits', `$'\\U0000002ex'`],
    ['digits in braces', `$'\\x{2e}x'`],
    ['octal above a byte', `$'\\456x'`],
  ])('reads a letter written in %s', (_name, command) => {
    expect(spelledOut(command)).toContain(`$'.x'`);
  });

  it.each([
    ['\\0', `a$'\\0zzz'b`],
    ['\\400', `a$'\\400zzz'b`],
    ['\\x00', `a$'\\x00zzz'b`],
    ['\\x{}', `a$'\\x{}zzz'b`],
    ['\\x{100}', `a$'\\x{100}zzz'b`],
    ['\\c@', `a$'\\c@zzz'b`],
    ['\\u0000', `a$'\\u0000zzz'b`],
  ])('drops what stands behind a NUL written %s, as bash does', (_name, command) => {
    expect(spelledOut(command)).toContain(`a$''b`);
  });

  it.each([
    ['\\0', `a$'\\0zzz'b`],
    ['\\x with no digit', `a$'\\xzzz'b`],
    ['\\u with no digit', `a$'\\uzzz'b`],
  ])('ends the word at a NUL written %s, as zsh does', (_name, command) => {
    expect(spelledOut(command)).toContain(`a$'' b`);
  });

  // `\\\\0` is a backslash and a nought in a quote, and a NUL for a shell inside a shell.
  it.each([
    ['of the quote alone, as bash does', `$'x\\\\0'a$'\\0zzz'b`, `$'x\\\\0'a$''b`],
    ['of the quote alone, as zsh does', `$'x\\\\0'a$'\\0zzz'b`, `$'x\\\\0'a$'' b`],
    ['of a shell in a shell, as bash does', `sh -c "a\\$'\\\\0zzz'b"`, `sh -c "a\\$''b"`],
    ['of a shell in a shell, as zsh does', `sh -c "a\\$'\\\\0zzz'b"`, `sh -c "a\\$'' b"`],
  ])('reads a NUL %s', (_name, command, reading) => {
    expect(spelledOut(command)).toContain(reading);
  });

  it('takes a quote behind a backslash for part of the text a NUL drops', () => {
    expect(spelledOut(`a$'\\0z\\'z'b`)).toContain(`a$''b`);
  });

  it.each(['27', '22', '24', '60', '3b', '7c', '2a', '0a'])('keeps a sign that means something to a shell as written: \\x%s', (digits) => {
    for (const reading of spelledOut(`$'a\\x${digits}b'`)) expect(reading).toBe(`$'a\\x${digits}b'`);
  });

  it('reads behind any number of backslashes, for a shell in a shell', () => {
    expect(spelledOut(`sh -c "cat \\$'\\\\x2ex'"`)).toContain(`sh -c "cat \\$'.x'"`);
  });
});
