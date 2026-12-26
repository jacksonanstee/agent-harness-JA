import type { SdkSandbox, SessionConfig } from './types.js';

/**
 * The SDK's `sandbox` option for a session that asks for it (issue #271, ADR-0048). Every key is set because its
 * default, or a settings file, could loosen it. It covers Bash only: Write, Edit, MCP servers and hooks run outside it.
 */
export function buildOsSandbox(config: NonNullable<SessionConfig['osSandbox']>): SdkSandbox {
  return {
    enabled: true,
    failIfUnavailable: true,
    // `true` runs a sandboxed command that no rule granted.
    autoAllowBashIfSandboxed: false,
    // `true` lets the model ask for a command to run outside the sandbox.
    allowUnsandboxedCommands: false,
    filesystem: { disabled: false, denyWrite: [...new Set(config.denyWrite)] },
    network: { strictAllowlist: true },
  };
}
