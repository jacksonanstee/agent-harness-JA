import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { main } from './cli.js';
import { openMemoryDatabase } from './memory/index.js';
import { openTelemetryDatabase } from './telemetry/index.js';

// A script of an earlier run can leave a link where the project's store belongs. This process is outside the block
// round the CLI (ADR-0051), so it would open, and change, what the link points to.
let base = '';
let project = '';
let closed = '';
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'linked-store-'));
  project = join(base, 'project');
  closed = join(base, 'closed');
  mkdirSync(project);
  mkdirSync(closed);
  vi.spyOn(process, 'cwd').mockReturnValue(project);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

const refusal = (path: string): string => `the database ${path} lies behind a link in the project; give its real path (--db)`;

describe.each([
  ['telemetry', openTelemetryDatabase],
  ['memory', openMemoryDatabase],
] as const)('the %s store behind a link', (_name, open) => {
  it('refuses a .harness that is a link, and makes nothing behind it', () => {
    symlinkSync(closed, join(project, '.harness'));
    const path = join(project, '.harness', 'telemetry.db');
    expect(() => open({ path })).toThrow(refusal(path));
    expect(existsSync(join(closed, 'telemetry.db'))).toBe(false);
  });

  it('refuses a store file that is a link, and leaves its target alone', () => {
    const target = join(closed, 'theirs.db');
    writeFileSync(target, '');
    mkdirSync(join(project, '.harness'));
    symlinkSync(target, join(project, '.harness', 'telemetry.db'));
    const path = join(project, '.harness', 'telemetry.db');
    expect(() => open({ path })).toThrow(refusal(path));
    expect(readFileSync(target, 'utf8')).toBe('');
  });

  it('refuses the same for a store the user keeps elsewhere in the project', () => {
    symlinkSync(join(closed, 'theirs.db'), join(project, 'mine.db'));
    expect(() => open({ path: 'mine.db' })).toThrow(refusal('mine.db'));
    expect(existsSync(join(closed, 'theirs.db'))).toBe(false);
  });

  // No code of ours: SQLite itself does not follow a link at the name of one of its helper files.
  it.each(['-wal', '-shm', '-journal'])('does not open, or change, what a link at %s next to the store points to', (suffix) => {
    const target = join(closed, 'theirs.md');
    writeFileSync(target, 'theirs');
    const path = join(project, '.harness', 'telemetry.db');
    open({ path }).close();
    symlinkSync(target, `${path}${suffix}`);
    expect(() => open({ path })).toThrow(/unable to open database file/);
    expect(readFileSync(target, 'utf8')).toBe('theirs');
  });

  it('does not blame a link for a path it could not look at', () => {
    expect(() => open({ path: `${'x'.repeat(300)}.db` })).toThrow(/ENAMETOOLONG/);
  });

  it('opens a store the user keeps behind a link of their own, outside the project', () => {
    symlinkSync(closed, `${project}-link`);
    open({ path: join(`${project}-link`, 'mine.db') }).close();
    expect(existsSync(join(closed, 'mine.db'))).toBe(true);
  });
});

describe('a command whose database lies behind a link in the project', () => {
  it.each([[['run', 'hi']], [['telemetry', 'export']]])('%j: exit 2 with the way out, before anything is opened', async (command) => {
    symlinkSync(closed, join(project, 'data'));
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-not-a-key');
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const importSdk = vi.fn(() => Promise.reject(new Error('the SDK must not be loaded')));
    expect(await main([...command, '--db', join('data', 'x.db')], { userDir: base, importSdk })).toBe(2);
    expect(stderr.mock.calls).toEqual([[`refusing to run: ${refusal(join('data', 'x.db'))}\n`]]);
    expect([importSdk.mock.calls, readdirSync(closed)]).toEqual([[], []]);
  });
});
