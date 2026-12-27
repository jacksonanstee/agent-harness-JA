import { type ClaudeFiles, claudeFilesDenyRules, pathNames } from '../security/index.js';
import type { QueryOptions, SessionConfig } from './types.js';

/**
 * The user's Claude files (ADR-0051) as sandbox paths: the folders by each of their names, and the names beside them taken
 * from the CLI's own deny rules, so the two lists cannot differ. A relative path here would protect nothing, without a word.
 */
function closedPaths(files: ClaudeFiles): string[] {
  const beside = claudeFilesDenyRules(files).filter((rule) => rule.startsWith('Read(/') && !rule.endsWith('/**)'));
  return [...new Set([...[...files.folders, files.own].flatMap(pathNames), ...beside.map((rule) => rule.slice('Read(/'.length, -1))])];
}

/**
 * The SDK's `sandbox` option for a session that asks for it (issue #271, ADR-0048), and the lock that goes with it. Every key
 * is set because its default, or a settings file, could loosen it. It covers Bash only: Write, Edit, MCP servers and hooks run
 * outside it.
 */
export function buildOsSandbox(config: NonNullable<SessionConfig['osSandbox']>, files: ClaudeFiles): Pick<QueryOptions, 'sandbox' | 'managedSettings'> {
  const closed = closedPaths(files);
  return {
    sandbox: {
      enabled: true,
      // Also what ends the run when the CLI rejects this object; with `false` it would drop the object and carry on.
      failIfUnavailable: true,
      // `true` runs a sandboxed command that no rule granted.
      autoAllowBashIfSandboxed: false,
      // `true` lets the model ask for a command to run outside the sandbox.
      allowUnsandboxedCommands: false,
      // `true` lets a command start an app, which runs outside the sandbox.
      allowAppleEvents: false,
      // Both lists: `deny` stops writes too, but a user's settings file can reopen it; `credentials.files` it cannot reopen.
      filesystem: { disabled: false, denyWrite: [...new Set(config.denyWrite)], deny: closed },
      credentials: { preset: 'standard', files: closed.map((path) => ({ path, mode: 'deny' })) },
      network: { strictAllowlist: true },
    },
    // A second lock on the user's settings file. The first is `osSandboxRefusedKeys`, and it must stay: the CLI ignores this
    // one on a Mac that has an administrator's settings.
    managedSettings: { sandbox: { allowManagedExcludedCommandsOnly: true, filesystem: { allowManagedReadPathsOnly: true } } },
  };
}
