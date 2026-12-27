export {
  createInjectionScanner,
  createJudgedScanner,
  hasJudgeKey,
  isAnsweredResult,
  isVerdict,
  JUDGE_WORST_CASE_USD_PER_CALL,
  JudgeSettingsError,
  MAX_JUDGE_CALLS_PER_RUN,
  parseJudgeSettings,
  scan,
  DEFAULT_INJECTION_RULES,
  JUDGE_ERROR_KINDS,
  JUDGE_MODES,
  JUDGE_OVERSIZED_RULE_ID,
  JUDGE_REDACTED_RULE_ID,
  JUDGE_REFUSED_RULE_ID,
  JUDGE_RULE_IDS,
  JUDGE_TIMEOUT_MS,
  MAX_JUDGE_INPUT_BYTES,
  STARTER_CORPUS,
  stricterVerdict,
  toInjectionJudge,
  VERDICTS,
  verdictRank,
} from './injection/index.js';
export type {
  Confidence,
  InjectionJudge,
  InjectionRule,
  InjectionScanner,
  JudgeCall,
  JudgeCallResult,
  JudgedScanner,
  JudgedScannerOptions,
  JudgedScanResult,
  JudgeErrorKind,
  JudgeMode,
  JudgeRunState,
  JudgeSettings,
  RedTeamCase,
  RuleFamily,
  ScannerOptions,
  ScanResult,
  Verdict,
} from './injection/index.js';
export {
  createPermissionEvaluator,
  PermissionDenied,
  loadSettingsFile,
  mergeLayers,
  parsePermissionSettings,
  PermissionSettingsError,
  permissionHook,
} from './permissions/index.js';
export type { PreToolLike } from './pre-tool-like.js';
export { hasSdkKey, parseSdkAllowedMcpServers, parseSdkSettings, SDK_ALLOWED_MCP_SERVERS_MESSAGE, SDK_SETTING_SOURCES_MESSAGE, SdkSettingsError, SETTING_SOURCES } from './sdk-settings.js';
export type { SettingSource } from './sdk-settings.js';
export { claudeFilesDenyRules, operatorClaudeFiles, pathNames, realPath } from './claude-files.js';
export { ownFolderRefusal } from './claude-files-block.js';
export { buildProtectedRoots, SELF_PROTECTION_REASON, selfProtectionHook, SelfProtectionViolation } from './self-protection.js';
export { ownCodeWarnings } from './own-code.js';
export { CODE_EXECUTION_DENY_REASON, CodeExecutionDenied, MONITOR_DENY_REASON } from './code-execution-deny.js';
export { UNGATED_TOOL_DENY_REASON, UngatedToolDenied } from './ungated-tool-deny.js';
export {
  MCP_SERVER_DENY_REASON,
  McpServerDenied,
  UNKNOWN_TOOL_DENY_REASON,
  UnknownToolDenied,
} from './unknown-tool-deny.js';
export { REMOTE_AGENT_DENY_REASON, remoteAgentDenyHook, RemoteAgentDenied } from './remote-agent-deny.js';
export { BACKGROUND_BASH_DENY_REASON, BackgroundBashDenied } from './background-bash-deny.js';
export { argumentDenyHook } from './argument-deny.js';
export {
  REFUSED_SETTINGS_KEYS,
  scanSettingsEnv,
  ALL_SETTING_SOURCES,
  managedDropInDir,
  SETTINGS_ENV_MAX_FILE_BYTES,
  SETTINGS_ENV_REFUSED_REASON,
  SETTINGS_KEY_REFUSED_REASON,
  reportSettingsPath,
  settingsEnvFiles,
  SettingsEnvRefused,
} from './settings-env.js';
// #270: the skills, commands, agents, workflows and .mcp.json the CLI loads, compared during a run as the settings files are.
export { loadedRoots, rootFingerprint, takeRootsSnapshot } from './loaded-roots.js';
export type { LoadedRoot, RootsSnapshot, UnwatchableRoot } from './loaded-roots.js';
// #264: the run-long re-check of the same files, and the marker a stop leaves.
export { GLOBAL_CONFIRM_MS, GLOBAL_REREAD_MIN_MS, settingsFingerprint, takeSettingsSnapshot, UNKNOWN_BASELINE } from './settings-snapshot.js';
export type { SettingsChange, SettingsChangeKind, SettingsSnapshot, SettingsSnapshotIo, SettingsSnapshotOptions } from './settings-snapshot.js';
export {
  mergeMarkerEntries,
  readSettingsChangeMarker,
  SETTINGS_CHANGE_MARKER_MAX_ENTRIES,
  SETTINGS_CHANGE_MARKER_NAME,
  settingsChangeMarkerPath,
  updateSettingsChangeMarker,
  writeSettingsChangeMarker,
} from './settings-change-marker.js';
export type { SettingsChangeMarkerEntry, SettingsChangeMarkerRead } from './settings-change-marker.js';
export type {
  SettingsEnvFile,
  SettingsEnvFilesInput,
  SettingsEnvIo,
  SettingsEnvNamePolicy,
  SettingsEnvRefusal,
  SettingsEnvRefusalReason,
  SettingsEnvScanLimits,
  SettingsEnvSource,
} from './settings-env.js';
export { toolNameDenyHook } from './tool-name-deny.js';
export type { ToolNameDenyOptions } from './tool-name-deny.js';
export { grantPolicyFor } from './grant-policy.js';
export {
  AGENT_SCAN_MAX_DEPTH,
  AGENT_SCAN_MAX_FILES,
  AgentDefinitionRefused,
  agentDefinitionRoots,
  agentFileVerdict,
  BUNDLED_AGENT_NAMES,
  CLI_FRONTMATTER,
  cliFrontmatterBlock,
  managedSettingsDir,
  scanAgentDefinitions,
} from './agent-definitions.js';
export type {
  AgentFileVerdict,
  AgentRefusal,
  AgentRefusalReason,
  AgentRoot,
  AgentRootsInput,
  AgentScanLimits,
  AgentScanResult,
  AgentSource,
} from './agent-definitions.js';
export { agentNameRefusal, UNSCANNED_AGENT_DENY_REASON, UnscannedAgentDenied } from './agent-name-deny.js';
export { checkInit, INIT_CHECK_LIST_MAX, INIT_CHECK_NAME_MAX, INIT_CHECK_NOT_RUN, initCheckWarning, isRuledTool } from './init-check.js';
export type { InitCheck, InitCheckState } from './init-check.js';
export { builtInDenyHooks } from './built-in-denies.js';
export type { ClaudeFiles, ClaudeFilesInput } from './claude-files.js';
export type { ProtectedRoot, ProtectedRoots, ProtectedRootsInput } from './self-protection.js';
export { BUDGET_MAX_USD_MESSAGE, BudgetSettingsError, hasBudgetKey, parseBudgetSettings } from './budget-settings.js';
export type {
  Evaluation,
  EvaluatorOptions,
  GrantPolicy,
  LayeredRule,
  PermissionDecision,
  PermissionEvaluator,
  PermissionRule,
  PermissionSettings,
  Prompter,
  PromptRequest,
  ReadFile,
  SettingsLayer,
} from './permissions/index.js';
export {
  createSandbox,
  EXEC_WRAPPER_BINARIES,
  hasGlobCharacter,
  isBlockedFirstToken,
  loadSandboxSettingsFile,
  mergeSandboxLayers,
  parseSandboxSettings,
  sandboxHook,
  SandboxSettingsError,
  SandboxViolation,
  SHELL_BUILTIN_COMMANDS,
  SHELL_RUNNER_BINARIES,
} from './sandbox/index.js';
export type {
  Sandbox,
  SandboxAllowlist,
  SandboxConfig,
} from './sandbox/index.js';
export {
  createSecretRedactor,
  redact,
  DEFAULT_SECRET_RULES,
  CLOSED_PRIVATE_KEY,
  continuePrivateKey,
  OPEN_PRIVATE_KEY,
  opensUnterminatedPrivateKey,
  redactErrorText,
} from './secrets/index.js';
export type { PrivateKeyCarry } from './secrets/index.js';
// SECRET_CORPUS / SecretCase omitted: test-only fixture, not published (ADR-0022).
export type {
  RedactResult,
  RedactorOptions,
  SecretFinding,
  SecretPrecision,
  SecretRedactor,
  SecretRule,
} from './secrets/index.js';
