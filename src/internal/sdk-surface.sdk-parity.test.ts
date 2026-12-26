import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { beforeAll, describe, expect, it } from 'vitest';

import { OFFERED_TOOLS } from './tool-targets.js';

// Pins four lists of names the installed SDK declares: the top-level input fields of each offered tool, HOOK_EVENTS,
// the keys of Options and the keys of Settings. An SDK bump already fails the version pin in
// tool-targets.sdk-parity.test.ts, but no test named a new plain field, event, option or setting: the field checks
// there look for path, command and code names. A red test here is the prompt to read what the new (or gone) name does,
// then update the pin below.
//
// Reach: names only, at the top level. Not seen: a changed type; a name nested inside another field, or one that does
// not start its own line; a second declaration of the same type; an index signature that comes or goes.
//
// The .d.ts files are read as text, never loaded, and parsed with regexes. A parse that does not recognise what it
// reads, or finds under half of the pinned names, throws "could not check".

const SDK_DIR = join(process.cwd(), 'node_modules', '@anthropic-ai', 'claude-agent-sdk');

// ---- The pins (SDK 0.3.357). null: the SDK declares no input type for that tool. ----

const PINNED_TOOL_FIELDS: Readonly<Record<string, readonly string[] | null>> = {
  Agent: [
    'description', 'effort', 'isolation', 'mode', 'model', 'name', 'prompt', 'run_in_background', 'subagent_type',
    'team_name',
  ],
  Bash: ['allowed_domains', 'command', 'dangerouslyDisableSandbox', 'description', 'run_in_background', 'timeout'],
  Edit: ['file_path', 'new_string', 'old_string', 'replace_all'],
  EnterWorktree: ['name', 'path'],
  NotebookEdit: ['cell_id', 'cell_type', 'edit_mode', 'new_source', 'notebook_path'],
  Read: ['allow_large', 'file_path', 'limit', 'offset', 'pages'],
  ReportFindings: ['findings', 'level'],
  TaskStop: ['shell_id', 'task_id'],
  ToolSearch: null,
  WebFetch: ['offset', 'prompt', 'url'],
  WebSearch: ['allowed_domains', 'blocked_domains', 'query'],
  Workflow: ['args', 'description', 'name', 'resumeFromRunId', 'script', 'scriptPath', 'title'],
  Write: ['content', 'file_path'],
};

const PINNED_HOOK_EVENTS: readonly string[] = [
  'ConfigChange', 'CwdChanged', 'DirectoryAdded', 'Elicitation', 'ElicitationResult', 'FileChanged',
  'InstructionsLoaded', 'Interrupt', 'MessageDisplay', 'Notification', 'PermissionDenied', 'PermissionRequest',
  'PostCompact', 'PostModelSwitch', 'PostToolBatch', 'PostToolUse', 'PostToolUseFailure', 'PreCompact',
  'PreModelSwitch', 'PreSkillShellCommand', 'PreToolUse', 'SessionEnd', 'SessionStart', 'Setup', 'Stop',
  'StopFailure', 'SubagentStart', 'SubagentStop', 'TaskCompleted', 'TaskCreated', 'TeammateIdle',
  'UserPromptExpansion', 'UserPromptSubmit', 'WorktreeCreate', 'WorktreeRemove',
];

const PINNED_OPTIONS_KEYS: readonly string[] = [
  'abortController', 'additionalDirectories', 'agent', 'agentProgressSummaries', 'agents',
  'allowDangerouslySkipPermissions', 'allowedTools', 'askWhenAutoModeCannotCheck', 'betas', 'canUseTool', 'continue',
  'cwd', 'debug', 'debugFile', 'disallowedTools', 'effort', 'enableFileCheckpointing', 'env', 'executable',
  'executableArgs', 'extraArgs', 'fallbackModel', 'forkSession', 'forwardSubagentText', 'hooks', 'includeHookEvents',
  'includePartialMessages', 'loadTimeoutMs', 'managedSettings', 'maxBudgetUsd', 'maxThinkingTokens', 'maxTurns',
  'mcpServers', 'mcpServersDelivery', 'model', 'onElicitation', 'onUserDialog', 'outputFormat',
  'pathToClaudeCodeExecutable', 'perTaskStopAffordance', 'permissionMode', 'permissionPromptToolName',
  'permissionPrompts', 'persistSession', 'planModeInstructions', 'pluginDelivery', 'plugins', 'projectConfigRoot',
  'promptSuggestions', 'resume', 'resumeDropsTurn', 'resumeSessionAt', 'sandbox', 'sessionId', 'sessionStore',
  'sessionStoreFlush', 'settingSources', 'settings', 'settingsDelivery', 'skills', 'spawnClaudeCodeProcess', 'stderr',
  'strictMcpConfig', 'supportedDialogKinds', 'systemPrompt', 'taskBudget', 'thinking', 'title', 'toolAliases',
  'toolConfig', 'tools', 'verbatimPrompts',
];

const PINNED_SETTINGS_KEYS: readonly string[] = [
  '$schema', 'additionalMarketplaces', 'advisorModel', 'agent', 'agentPushNotifEnabled', 'allowAllClaudeAiMcps',
  'allowClaudeInChromeWithManagedMcp', 'allowManagedHooksOnly', 'allowManagedMcpServersOnly',
  'allowManagedPermissionRulesOnly', 'allowNestedModelAccessUnderForceLogin', 'allowedChannelPlugins',
  'allowedHttpHookUrls', 'allowedMarketplaces', 'allowedMcpServers', 'allowedProviders', 'alwaysThinkingEnabled',
  'apiKeyHelper', 'appendPlugins', 'askUserQuestionTimeout', 'attribution', 'attributionProject',
  'attributionProjectPolicy', 'autoCompactEnabled', 'autoCompactWindow', 'autoContinueAtUsageLimit',
  'autoDreamEnabled', 'autoMemoryDirectory', 'autoMemoryEnabled', 'autoMode', 'autoScrollEnabled',
  'autoUpdatesChannel', 'autoUploadSessions', 'availableModels', 'availableModelsMatch', 'awsAuthRefresh',
  'awsCredentialExport', 'bashEditDiffEnabled', 'bashOutputMaxChars', 'blockedMarketplaces', 'channelsEnabled',
  'claudeMd', 'claudeMdExcludes', 'cleanupPeriodDays', 'companyAnnouncements', 'crossSessionInbound',
  'customHeadersHelper', 'daemonColdStart', 'defaultShell', 'defaultView', 'deniedMcpServers', 'deniedModels',
  'desktopMcpServersListScope', 'desktopSessionCleanupPeriodDays', 'dialogExpiry', 'disableAgentView',
  'disableAllHooks', 'disableArtifact', 'disableAutoMode', 'disableBundledSkills', 'disableClaudeAiConnectors',
  'disableCommandPluginSources', 'disableDeepLinkRegistration', 'disableRemoteControl', 'disableReplyCheck',
  'disableSideloadFlags', 'disableSkillShellExecution', 'disableWindowsBashCommandSplit', 'disableWorkflows',
  'disabledMcpjsonServers', 'downloadsMirrorUrl', 'editorMode', 'effortLevel', 'emojiCompletionEnabled',
  'enableAllProjectMcpServers', 'enableArtifact', 'enableWorkflows', 'enabledMcpjsonServers', 'enabledPlugins',
  'enforceAvailableModels', 'env', 'extraKnownMarketplaces', 'fallbackModel', 'fastMode', 'fastModePerSessionOptIn',
  'feedbackDrafts', 'feedbackSurveyRate', 'fileCheckpointingEnabled', 'fileSuggestion', 'footerLinksRegexes',
  'forceLoginGatewayUrl', 'forceLoginMethod', 'forceLoginOrgUUID', 'forceRemoteSettingsRefresh',
  'gatewayInternalNetworks', 'gcpAuthRefresh', 'hooks', 'httpHookAllowedEnvVars', 'idleCompaction',
  'includeCoAuthoredBy', 'includeGitInstructions', 'inferenceIdpOidc', 'inputNeededNotifEnabled',
  'isolatePeerMachines', 'keybindingFlavor', 'language', 'lockedEffortLevel', 'managedMcpServers',
  'managedSourcesBehavior', 'maxEffortLevel', 'maxProseWidth', 'minimumVersion', 'model', 'modelOverrides',
  'modelPicker', 'modelPricing', 'modelSettings', 'otelHeadersHelper', 'outputStyle', 'parentSettingsBehavior',
  'permissions', 'plansDirectory', 'pluginConfigs', 'pluginRedirects', 'pluginSuggestionMarketplaces',
  'pluginTrustMessage', 'policyHelper', 'prUrlTemplate', 'precomputeCompactionEnabled', 'preferredNotifChannel',
  'prefersReducedMotion', 'prependPlugins', 'processWrapper', 'promptCacheTtl', 'promptSuggestionEnabled',
  'proxyAuthHelper', 'remote', 'remoteControlAtStartup', 'requiredMaximumVersion', 'requiredMinimumVersion',
  'respectGitignore', 'respondToBashCommands', 'sandbox', 'showClearContextOnPlanAccept', 'showMessageTimestamps',
  'showThinkingSummaries', 'showTurnDuration', 'skillListingBudgetFraction', 'skillListingMaxDescChars',
  'skillOverrides', 'skipAutoPermissionPrompt', 'skipDangerousModePermissionPrompt', 'skipWebFetchPreflight',
  'spellcheck', 'spinnerTipsEnabled', 'spinnerTipsOverride', 'spinnerVerbs', 'sshConfigs', 'sshHostCommands',
  'statusLine', 'strictKnownMarketplaces', 'strictPluginOnlyCustomization', 'subagentPromptCacheTtl',
  'subagentStatusLine', 'switchModelsOnFlag', 'syncClaudeAiPlugins', 'syncClaudeAiSkills',
  'syntaxHighlightingDisabled', 'taskOutputMaxChars', 'teammateMode', 'terminalProgressBarEnabled',
  'terminalTitleFromRename', 'theme', 'timeFormat', 'timeZone', 'todoFeatureEnabled', 'tui', 'ultracode',
  'useAutoModeDuringPlan', 'verbose', 'viewMode', 'vimInsertModeRemaps', 'voice', 'voiceEnabled',
  'wheelScrollAccelerationEnabled', 'workflowKeywordTriggerEnabled', 'workflowSizeGuideline', 'worktree',
  'wslInheritsWindowsSettings',
];

/** Tools whose input interface is not named `<Tool>Input`. */
const TOOL_INTERFACES: Readonly<Record<string, string>> = {
  Edit: 'FileEditInput',
  Read: 'FileReadInput',
  Write: 'FileWriteInput',
};

const interfaceOf = (tool: string): string => TOOL_INTERFACES[tool] ?? `${tool}Input`;

const couldNotCheck = (why: string): Error => new Error(`could not check: ${why}`);

/** sdk.d.ts ships with CRLF line endings and sdk-tools.d.ts with LF; both are read as LF. */
const readDts = (file: string): string => readFileSync(join(SDK_DIR, file), 'utf8').replace(/\r\n/g, '\n');

/** Drops block comments that start a line, so a commented example is never read as a declaration. */
const stripComments = (source: string): string => source.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, '');

/** A parse that found nothing, or under half of what is pinned, says nothing about the SDK. */
function requireEnough(what: string, found: readonly string[], pinned: readonly string[]): readonly string[] {
  if (found.length === 0 || found.length < pinned.length / 2) {
    throw couldNotCheck(`${what} parsed ${found.length} names, ${pinned.length} are pinned`);
  }
  return found;
}

/**
 * The names at exactly `indent` spaces between the `header` line and the `closing` line. Any other line at that depth
 * or shallower that is not a known shape throws, rather than being skipped with whatever it declares.
 */
function parseKeys(source: string, header: string, indent: number, closing: string): string[] {
  const lines = stripComments(source).split('\n');
  const start = lines.indexOf(header);
  if (start < 0) throw couldNotCheck(`no line "${header}"`);
  const field = new RegExp(`^ {${indent}}(?:readonly )?(?:"([^"]+)"|'([^']+)'|([$\\w]+))\\??:`);
  // An index signature, or the line that closes a nested object type.
  const nameless = new RegExp(`^ {${indent}}(?:\\[\\w+: |\\})`);
  const shallow = new RegExp(`^ {0,${indent}}\\S`);
  const names: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line === closing) return names;
    const match = field.exec(line);
    if (match !== null) names.push(match[1] ?? match[2] ?? match[3] ?? '');
    else if (shallow.test(line) && !nameless.test(line)) {
      throw couldNotCheck(`unrecognised line under "${header}": ${line.slice(0, 120)}`);
    }
  }
  throw couldNotCheck(`"${header}" is never closed by "${closing}"`);
}

function parseHookEvents(source: string): string[] {
  const tuple = /^export declare const HOOK_EVENTS: readonly \[([^\]]*)\];/m.exec(source);
  if (tuple === null) throw couldNotCheck('no HOOK_EVENTS tuple');
  return (tuple[1] ?? '').split(',').map((entry) => {
    const name = /^\s*'(\w+)'\s*$/.exec(entry)?.[1];
    if (name === undefined) throw couldNotCheck(`HOOK_EVENTS member is not a quoted name: ${entry.slice(0, 80)}`);
    return name;
  });
}

interface Difference {
  readonly added: readonly string[];
  readonly removed: readonly string[];
}

const NO_DIFFERENCE: Difference = { added: [], removed: [] };

const difference = (found: readonly string[], pinned: readonly string[]): Difference => ({
  added: found.filter((name) => !pinned.includes(name)).sort(),
  removed: pinned.filter((name) => !found.includes(name)).sort(),
});

const hookEventsDifference = (source: string): Difference =>
  difference(requireEnough('HOOK_EVENTS', parseHookEvents(source), PINNED_HOOK_EVENTS), PINNED_HOOK_EVENTS);

const optionsDifference = (source: string): Difference => {
  const found = parseKeys(source, 'export declare type Options = {', 4, '};');
  return difference(requireEnough('Options', found, PINNED_OPTIONS_KEYS), PINNED_OPTIONS_KEYS);
};

const settingsDifference = (source: string): Difference => {
  const found = parseKeys(source, 'export declare interface Settings {', 4, '}');
  return difference(requireEnough('Settings', found, PINNED_SETTINGS_KEYS), PINNED_SETTINGS_KEYS);
};

/** Differences per offered tool, as `Tool.field`; tools that match are left out. */
function toolFieldsDifference(source: string): Difference {
  const added: string[] = [];
  const removed: string[] = [];
  for (const tool of OFFERED_TOOLS) {
    const pinned = PINNED_TOOL_FIELDS[tool];
    if (pinned === undefined) throw couldNotCheck(`offered tool ${tool} has no pinned field list`);
    const header = `export interface ${interfaceOf(tool)} {`;
    // A tool pinned as undeclared stays so until its interface appears; then every field of it is new.
    if (pinned === null && !source.split('\n').includes(header)) continue;
    const found = requireEnough(interfaceOf(tool), parseKeys(source, header, 2, '}'), pinned ?? []);
    const changed = difference(found, pinned ?? []);
    added.push(...changed.added.map((name) => `${tool}.${name}`));
    removed.push(...changed.removed.map((name) => `${tool}.${name}`));
  }
  return { added, removed };
}

/** `source` with `replacement` for the first `anchor`; an anchor that is gone would make a planted proof vacuous. */
function plant(source: string, anchor: string, replacement: string): string {
  expect(source.includes(anchor), `the planting anchor is gone: ${anchor}`).toBe(true);
  return source.replace(anchor, () => replacement);
}

describe('the SDK surface matches its pins', () => {
  let sdk = '';
  let sdkTools = '';

  beforeAll(() => {
    sdk = readDts('sdk.d.ts');
    sdkTools = readDts('sdk-tools.d.ts');
  });

  it('pins a field list for exactly the offered tools', () => {
    expect(Object.keys(PINNED_TOOL_FIELDS).sort()).toEqual([...OFFERED_TOOLS].sort());
  });

  it('declares the pinned input fields for each offered tool', () => {
    expect(toolFieldsDifference(sdkTools)).toEqual(NO_DIFFERENCE);
  });

  it('declares the pinned hook events', () => {
    expect(hookEventsDifference(sdk)).toEqual(NO_DIFFERENCE);
  });

  it('declares the pinned Options keys', () => {
    expect(optionsDifference(sdk)).toEqual(NO_DIFFERENCE);
  });

  it('declares the pinned Settings keys', () => {
    expect(settingsDifference(sdk)).toEqual(NO_DIFFERENCE);
  });

  it('names a tool field planted in, or renamed in, a copy of the type text', () => {
    const header = 'export interface BashInput {\n';
    expect(toolFieldsDifference(plant(sdkTools, header, `${header}  plantedField?: string;\n`))).toEqual({
      added: ['Bash.plantedField'],
      removed: [],
    });
    expect(toolFieldsDifference(plant(sdkTools, '  subagent_type?:', '  plantedType?:'))).toEqual({
      added: ['Agent.plantedType'],
      removed: ['Agent.subagent_type'],
    });
  });

  it('names the fields of an input type that appears for a tool that had none', () => {
    const declared = `${sdkTools}\nexport interface ToolSearchInput {\n  plantedQuery: string;\n}\n`;
    expect(toolFieldsDifference(declared)).toEqual({ added: ['ToolSearch.plantedQuery'], removed: [] });
  });

  it('names a hook event planted in a copy of the type text', () => {
    const anchor = 'HOOK_EVENTS: readonly [';
    expect(hookEventsDifference(plant(sdk, anchor, `${anchor}'PlantedEvent', `))).toEqual({
      added: ['PlantedEvent'],
      removed: [],
    });
  });

  it('names an Options key planted in a copy of the type text', () => {
    const header = 'export declare type Options = {\n';
    expect(optionsDifference(plant(sdk, header, `${header}    plantedOption?: string;\n`))).toEqual({
      added: ['plantedOption'],
      removed: [],
    });
  });

  it('names a Settings key planted in a copy of the type text', () => {
    const header = 'export declare interface Settings {\n';
    expect(settingsDifference(plant(sdk, header, `${header}    plantedSetting?: string;\n`))).toEqual({
      added: ['plantedSetting'],
      removed: [],
    });
  });

  it('reports "could not check" when a parse finds nothing or too little', () => {
    const checks = [toolFieldsDifference, hookEventsDifference, optionsDifference, settingsDifference];
    for (const check of checks) expect(() => check('')).toThrow(/could not check/);
    expect(() => hookEventsDifference("export declare const HOOK_EVENTS: readonly ['PreToolUse'];")).toThrow(
      /could not check/,
    );
    expect(() => optionsDifference('export declare type Options = {\n    cwd?: string;\n};\n')).toThrow(
      /could not check/,
    );
    expect(() => settingsDifference('export declare interface Settings {\n}\n')).toThrow(/could not check/);
    expect(() => toolFieldsDifference('export interface AgentInput {\n}\n')).toThrow(/could not check/);
  });

  it('reports "could not check" for a shape it does not read, rather than skipping it', () => {
    const header = 'export declare interface Settings {\n';
    expect(() => settingsDifference(plant(sdk, header, `${header}    plantedMethod(): void;\n`))).toThrow(
      /could not check: unrecognised line/,
    );
  });
});
