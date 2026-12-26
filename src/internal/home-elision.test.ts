import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { elideHome, operatorHomes } from './home-elision.js';

const JACK = ['/Users/jack'];
const run = (text: string, homes: string[] = JACK): string => elideHome(text, homes).text;

describe('elideHome', () => {
  it.each([
    ['the issue\'s own line', 'ls: /Users/jack/clients/acme: No such file', 'ls: ~/clients/acme: No such file'],
    ['the bare home', '/Users/jack', '~'],
    ['a trailing slash', '/Users/jack/', '~/'],
    ['quoted', "ENOENT, open '/Users/jack'", "ENOENT, open '~'"],
    ['end of a sentence', 'It is in /Users/jack. Then', 'It is in ~. Then'],
    ['every occurrence', '/Users/jack/a:/Users/jack/b', '~/a:~/b'],
    ['a file URL', 'file:///Users/jack/a', 'file://~/a'],
    ['escaped slashes', '"\\/Users\\/jack\\/a"', '"~\\/a"'],
    ['a doubled slash', '/Users//jack/a', '~/a'],
    ['a dot segment', '/Users/./jack/a and /Users/.//jack/a', '~/a and ~/a'],
    ['another letter case, as macOS and Windows open it', '/users/Jack/a', '~/a'],
    ['a line break after it, in JSON', JSON.stringify({ stdout: '/Users/jack\n' }), '{"stdout":"~\\n"}'],
  ])('writes ~ for %s', (_name, text, expected) => {
    expect(elideHome(text, JACK)).toEqual({ text: expected, homeElision: { applied: true, transform: 'home-tilde-v1' } });
  });

  it.each(['/Users/jackdaw/a', '/Users/jack-old/a', '/Users/jack_2', '/Users/jack.bak/a', '/Users/jacké', '/Users/jack\u0301', '/Users/jack2', '/Users/jac', 'jack'])(
    'leaves %s alone: another directory',
    (text) => {
      expect(elideHome(text, JACK)).toEqual({ text, homeElision: { applied: false, transform: 'home-tilde-v1' } });
    },
  );

  it.each(['', '/', '//', 'C:\\', 'C:\\Users', '/root', '/home/', 'relative/home', '.', '~'])('replaces nothing for the home %j', (home) => {
    const text = '/ /root/a /home/b C:\\Users\\c relative/home/x /srv/relative/home/x ./y ~';
    expect(elideHome(text, [home])).toEqual({ text, homeElision: { applied: false, transform: 'home-tilde-v1' } });
  });

  it('reads a home written with a trailing or doubled slash', () => {
    for (const home of ['/Users/jack/', '/Users//jack', '/Users/./jack']) expect(run('/Users/jack/a', [home])).toBe('~/a');
  });

  it('treats characters of the home literally', () => {
    expect(run('/Users/a.b+c/x /Users/aXb+c/x', ['/Users/a.b+c'])).toBe('~/x /Users/aXb+c/x');
  });

  it('covers Windows spellings: backslashes, forward slashes, and once or twice through JSON', () => {
    const home = 'C:\\Users\\jack';
    const path = `${home}\\a`;
    expect(run(path, [home])).toBe('~\\a');
    expect(run('C:/Users/jack/a', [home])).toBe('~/a');
    expect(run(JSON.stringify(path), [home])).toBe('"~\\\\a"');
    expect(run(JSON.stringify(JSON.stringify(path)), [home])).not.toContain('jack');
    expect(run('C:\\Users\\jackdaw\\a', [home])).toBe('C:\\Users\\jackdaw\\a');
    expect(run('\\\\srv\\homes\\jack\\a', ['\\\\srv\\homes\\jack'])).toBe('~\\a');
  });

  it('covers a home whose name JSON escapes', () => {
    const home = '/Users/ja"ck';
    expect(run(JSON.stringify(`${home}/a`), [home])).toBe('"~/a"');
    expect(run(`${home}/a`, [home])).toBe('~/a');
  });

  it('covers an accented name composed and decomposed, whichever way the home is written', () => {
    const text = `/Users/jos\u00e9/a /Users/jose\u0301/a`;
    for (const home of ['/Users/jos\u00e9', '/Users/jose\u0301']) expect(run(text, [home])).toBe('~/a ~/a');
    const mixed = '/Users/\u00e9e\u0301';
    expect(run(`${mixed}/a`, [mixed])).toBe('~/a');
  });

  it('signals only a replacement that the cut keeps', () => {
    const cut = (text: string): string => text.slice(0, 20);
    const applied = (text: string): boolean => elideHome(text, JACK, cut).homeElision.applied;
    expect(elideHome(`${'x'.repeat(30)}/Users/jack`, JACK, cut)).toEqual({ text: 'x'.repeat(20), homeElision: { applied: false, transform: 'home-tilde-v1' } });
    expect(applied(`${'x'.repeat(19)}/Users/jack`)).toBe(true);
    expect(applied(`/Users/jack ${'x'.repeat(30)}`)).toBe(true);
  });

  it('takes the spelling that starts first, so nothing is left in front of the ~', () => {
    expect(run('/private/var/jack/a /var/jack/a', ['/var/jack', '/private/var/jack'])).toBe('~/a ~/a');
  });

  it('grows linearly on hostile text', () => {
    const time = (n: number): number => {
      const text = '/'.repeat(n / 2) + '/Users' + '/.'.repeat(n / 4) + '\\'.repeat(n / 2) + '/Users'.repeat(n / 12) + '/Users/jack' + '.'.repeat(n);
      let min = Infinity;
      for (let i = 0; i < 5; i += 1) {
        const start = performance.now();
        run(text);
        min = Math.min(min, performance.now() - start);
      }
      return min;
    };
    time(20_000);
    expect(time(400_000) / Math.max(time(100_000), 0.5)).toBeLessThan(9);
  });
});

describe('operatorHomes', () => {
  it('gives a linked home both ways, and without /private', () => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'home-elision-'));
    const real = join(dir, 'real');
    const link = join(dir, 'link');
    mkdirSync(real);
    symlinkSync(real, link);
    const homes = operatorHomes(() => link);
    expect(homes).toEqual(expect.arrayContaining([link, real]));
    expect(elideHome(`${link}/a ${real}/b ${real.replace(/^\/private/, '')}/c`, homes).text).toBe('~/a ~/b ~/c');
  });

  it('keeps a home that does not exist', () => {
    expect(operatorHomes(() => '/nowhere/jack')).toEqual(['/nowhere/jack']);
  });

  it('gives none, without throwing, when the system cannot say', () => {
    const homes = operatorHomes(() => {
      throw new Error('ENOENT: uv_os_homedir');
    });
    expect(homes).toEqual([]);
    expect(elideHome('/Users/jack', homes).homeElision.applied).toBe(false);
  });
});
