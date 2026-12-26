import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { osSandboxRefusal } from './os-sandbox.js';

// Issue #271. The bundled CLI refuses each Bash call when its sandbox cannot start, but lets the run go on, so the
// harness checks first. A script stands in for sandbox-exec, so the test needs no macOS.

const tmp: string[] = [];
afterEach(() => {
  for (const d of tmp.splice(0)) rmSync(d, { recursive: true, force: true });
});

function fakeSandboxExec(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-exec-'));
  tmp.push(dir);
  const file = join(dir, 'sandbox-exec');
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

const CANNOT_START =
  '--os-sandbox was asked for, but macOS could not start a sandbox here (the harness may already be running inside one); run it outside that sandbox, or without the flag';

describe('osSandboxRefusal (#271)', () => {
  it('is null on macOS when a sandbox starts', () => {
    expect(osSandboxRefusal('darwin', fakeSandboxExec('exit 0'))).toBeNull();
  });

  it('refuses on macOS when starting one fails, or the program is missing', () => {
    expect(osSandboxRefusal('darwin', fakeSandboxExec('exit 71'))).toBe(CANNOT_START);
    expect(osSandboxRefusal('darwin', '/no/such/sandbox-exec')).toBe(CANNOT_START);
  });

  it('tries a profile that denies something: inside another sandbox macOS accepts one that allows everything', () => {
    const nested = fakeSandboxExec('case "$2" in *"(deny "*) exit 71;; *) exit 0;; esac');
    expect(osSandboxRefusal('darwin', nested)).toBe(CANNOT_START);
  });

  it('names the platform anywhere else, without trying', () => {
    expect(osSandboxRefusal('linux', fakeSandboxExec('exit 0'))).toBe('--os-sandbox is supported on macOS only (this is linux); run without it, or in a container');
  });
});
