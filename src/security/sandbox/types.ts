export interface SandboxAllowlist {
  readonly allow: readonly string[];
}

/**
 * Each dimension is independently enabled by presence: `paths` present →
 * path gate enforced for file tools; `commands` present → command gate
 * enforced for Bash. Absent everywhere → sandbox off (ADR-0015 §1). There is
 * deliberately no on/off switch a project settings file could flip.
 */
export interface SandboxConfig {
  readonly paths?: SandboxAllowlist;
  readonly commands?: SandboxAllowlist;
}

export interface Sandbox {
  /** True if `path` is inside an allowlisted base, or the paths dimension is disabled. */
  allowPath(path: string): boolean;
  /** True if the command's first token is allowlisted (and no shell runner / metacharacter) and no argv rule refuses its arguments, or the commands dimension is disabled. */
  allowCommand(cmd: string): boolean;
  /**
   * Optional: why `allowCommand` refuses `cmd`, for the deny reason. `sandboxHook` still asks
   * `allowCommand` when this is absent or returns undefined, and applies the argv rules (#189) itself.
   * Those rules read one plain command: an `allowCommand` that lets shell operators or variables
   * through (`createSandbox` does not) hides what follows them.
   */
  commandDenial?(cmd: string): string | undefined;
  readonly pathsEnabled: boolean;
  readonly commandsEnabled: boolean;
}
