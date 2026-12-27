import { spawnSync } from 'node:child_process';

// Issue #271, ADR-0048: what the CLI commands, the session and the settings scan share about `--os-sandbox`.

export const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
// It must deny something: inside another sandbox macOS accepts a profile that allows everything and refuses this one (observed).
const START_PROFILE = '(version 1)(allow default)(deny network*)';
const START_TIMEOUT_MS = 10_000;

/**
 * Why the sandbox cannot be used here, or null. Only macOS has been tested. It starts one empty sandbox, because the
 * CLI does not stop a run whose sandbox cannot start on macOS: it refuses each Bash call and goes on (observed, 2.1.312).
 */
export function osSandboxRefusal(platform: NodeJS.Platform, sandboxExec: string = SANDBOX_EXEC): string | null {
  if (platform !== 'darwin') return `--os-sandbox is supported on macOS only (this is ${platform}); run without it, or in a container`;
  const started = spawnSync(sandboxExec, ['-p', START_PROFILE, '/usr/bin/true'], { env: {}, stdio: 'ignore', timeout: START_TIMEOUT_MS });
  if (started.status === 0) return null;
  return '--os-sandbox was asked for, but macOS could not start a sandbox here (the harness may already be running inside one); run it outside that sandbox, or without the flag';
}

/** What `--os-sandbox` prints when a command starts. */
export const OS_SANDBOX_START_LINE =
  '[harness] os sandbox: on for Bash (macOS); writes limited to the working directory and temp, network off';

/** The settings key that configures the CLI's own sandbox. */
export const SANDBOX_SETTINGS_KEY = 'sandbox';

/** Settings keys that refuse a sandboxed run: a user file's `sandbox.excludedCommands` takes commands out of the sandbox (observed). */
export const osSandboxRefusedKeys = (on: boolean): readonly string[] => (on ? [SANDBOX_SETTINGS_KEY] : []);
