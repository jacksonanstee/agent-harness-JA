import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, it, expect } from 'vitest';

// SDK types imported in a test only (ADR-0010 decision 2). This file is a
// compile-time parity pin: if the harness's structural hook views drift from
// the installed SDK's declarations, `npm run typecheck` fails here. The single
// runtime assertion exists so vitest counts the file; the real work is the
// type-level constants, which only compile when the relations below hold.
import type {
  ConfigChangeHookInput,
  HookCallbackMatcher,
  HookEvent,
  HookJSONOutput,
  Options,
  PostToolUseFailureHookInput,
  PostToolUseFailureHookSpecificOutput,
  PostToolUseHookInput,
  PostToolUseHookSpecificOutput,
  PreCompactHookInput,
  PreToolUseHookInput,
  PreToolUseHookSpecificOutput,
  SDKAPIRetryMessage,
  SDKCompactBoundaryMessage,
  SDKInformationalMessage,
  SDKMessage,
  SDKPermissionDenial,
  SDKResultError,
  SDKResultMessage,
  SDKResultSuccess,
  SDKUserMessage,
  SettingSource as SettingSource_SDK,
  SpawnedProcess,
  SpawnOptions as SdkSpawnOptionsDeclared,
} from '@anthropic-ai/claude-agent-sdk';
import type { SettingSource } from '../security/index.js';
import type {
  QueryOptions,
  SdkConfigChangeInput,
  SdkConfigChangeOutput,
  SdkPreCompactInput,
  SdkSpawnedProcess,
  SdkSpawnOptions,
  SdkHookCallback,
  SdkHookInput,
  SdkHookMatcher,
  SdkHookOutputFor,
  SdkPermissionDenial,
  SdkResultMessage,
  SdkPostToolFailureAnnotateOutput,
  SdkPostToolRewriteOutput,
  SdkPostToolUseFailureInput,
  SdkPostToolUseInput,
  SdkPreToolAllowOutput,
  SdkPreToolDenyOutput,
  SdkPreToolOutput,
  SdkPreToolUseInput,
  SdkUserMessage,
} from './types.js';

// True only if A is assignable to B.
type Assignable<A, B> = [A] extends [B] ? true : false;
// True only if the view declares no key the SDK type does not.
type NoExtraKeys<View, Sdk> = [Exclude<keyof View, keyof Sdk>] extends [never] ? true : false;

// The real SDK event is assignable to the harness view (the fields the harness
// reads are all present, with compatible types).
const _preAssignable: Assignable<PreToolUseHookInput, SdkPreToolUseInput> = true;
const _postAssignable: Assignable<PostToolUseHookInput, SdkPostToolUseInput> = true;
// The view invents no field the SDK does not send (this is what a `tool_output`
// field would violate, and did).
const _preNoExtra: NoExtraKeys<SdkPreToolUseInput, PreToolUseHookInput> = true;
const _postNoExtra: NoExtraKeys<SdkPostToolUseInput, PostToolUseHookInput> = true;

// Output side: the deny bridge is one of two enforced model-facing controls
// (the other is the post-tool `updatedToolOutput` rewrite adopted in issue #84,
// pinned below), so its shape must be ACCEPTABLE to the SDK (our output
// assignable to the SDK's), and the matcher must invent no key the SDK's
// matcher lacks. Note
// the direction: for inputs the SDK value flows to us (SDK -> view); for outputs
// our value flows to the SDK (view -> SDK).
const _denyOutputAccepted: Assignable<SdkPreToolDenyOutput, HookJSONOutput> = true;
const _matcherNoExtra: NoExtraKeys<SdkHookMatcher, HookCallbackMatcher> = true;
// ADR-0040: the allow bridge is accepted by the SDK. The SDK declares FOUR
// decisions ('allow' | 'deny' | 'ask' | 'defer'); the view declares 'allow' and
// 'deny' and deliberately omits 'ask' and 'defer'.
const _allowOutputAccepted: Assignable<SdkPreToolAllowOutput, HookJSONOutput> = true;
const _allowDecisionIsSdk: Assignable<
  SdkPreToolAllowOutput['hookSpecificOutput']['permissionDecision'],
  NonNullable<PreToolUseHookSpecificOutput['permissionDecision']>
> = true;
const _viewOmitsAsk: Assignable<'ask', NonNullable<SdkPreToolOutput['hookSpecificOutput']>['permissionDecision']> = false;
const _viewOmitsDefer: Assignable<'defer', NonNullable<SdkPreToolOutput['hookSpecificOutput']>['permissionDecision']> = false;
// Assignability alone does NOT catch a renamed deny key: the SDK declares
// `permissionDecision?`/`permissionDecisionReason?` optional, so a payload that
// renames one stays assignable to `HookJSONOutput` (the rename is caught only
// by the enforced producers, not by this contract pin). Pin the nested payload
// with NoExtraKeys so a renamed or invented key on our deny output reddens HERE
// too, at the contract boundary rather than only at the call site.
const _denyPayloadNoExtra: NoExtraKeys<
  SdkPreToolDenyOutput['hookSpecificOutput'],
  PreToolUseHookSpecificOutput
> = true;
// Same nested pin for the allow arm: a renamed or invented allow key reddens here.
const _allowPayloadNoExtra: NoExtraKeys<
  SdkPreToolAllowOutput['hookSpecificOutput'],
  PreToolUseHookSpecificOutput
> = true;

// A literal using the old `tool_output` name no longer type-checks.
const _rejectsOldField: SdkPostToolUseInput = {
  hook_event_name: 'PostToolUse',
  tool_name: 'Bash',
  tool_input: {},
  tool_response: { stdout: '' },
  // @ts-expect-error tool_output is not a field the SDK declares on PostToolUse
  tool_output: 'gone',
};

describe('SDK hook-input type parity', () => {
  it('holds at compile time (this file fails typecheck if the views drift)', () => {
    expect([
      _preAssignable,
      _postAssignable,
      _preNoExtra,
      _postNoExtra,
      _denyOutputAccepted,
      _matcherNoExtra,
      _denyPayloadNoExtra,
      _allowOutputAccepted,
      _allowDecisionIsSdk,
      _viewOmitsAsk,
      _viewOmitsDefer,
      _allowPayloadNoExtra,
      _rejectsOldField,
    ]).toBeDefined();
  });
});

// ---- Roadmap pins (issue #101, requirements H-7 and H-8) --------------------
//
// H-7 and H-8 in process/01-requirements.md record what the harness does NOT
// do today: it passes the SDK no cancellation channel, no budget and no
// timeout, and it neither configures nor records the SDK's own API retries.
// Those are claims about code and about the pinned SDK, so they are pinned the
// same way the hook views are, in two directions:
//
//   1. The SDK really declares what the rows say it declares. If a future SDK
//      pin drops `abortController` or `maxBudgetUsd`, or changes the shape of
//      its retry report, the rows' rationale is stale and typecheck reddens here.
//   2. The harness seam (`QueryOptions`) carries exactly the keys pinned below
//      (twenty since ADR-0051 added `managedSettings`). Any further
//      channel (a token or wall-clock ceiling, H-7's remainder; retries, H-8)
//      grows the seam, this reddens, and the row is rewritten in the same change.

// True only if T has exactly the keys K: none missing, none extra.
type ExactKeys<T, K extends PropertyKey> = [Exclude<keyof T, K>] extends [never]
  ? [Exclude<K, keyof T>] extends [never]
    ? true
    : false
  : false;

// SDK side (0.3.312): the channels exist and have the shapes the rows describe.
const _sdkDeclaresAbort: Assignable<'abortController', keyof Options> = true;
const _sdkAbortIsController: Assignable<NonNullable<Options['abortController']>, AbortController> = true;
const _sdkDeclaresBudget: Assignable<'maxBudgetUsd', keyof Options> = true;
const _sdkBudgetIsNumber: Assignable<NonNullable<Options['maxBudgetUsd']>, number> = true;
// `any` satisfies every pin above (the code lens's `abortController?: any`
// survived), so both channel declarations are also pinned as not-any.
type IsAny<T> = 0 extends 1 & T ? true : false;
const _sdkAbortNotAny: IsAny<Options['abortController']> = false;
const _sdkBudgetNotAny: IsAny<Options['maxBudgetUsd']> = false;
// The SDK declares a retry report with the shape H-8 names, and it is a member
// of the `SDKMessage` stream union. Up to 0.3.201 membership could not be
// pinned: the union named two members the package never declared
// (`SDKControlRequestProgressMessage`, `SDKConversationResetMessage`), which
// under `skipLibCheck` are the error type, so the union accepted everything
// and a membership pin compiled for `string` too (code lens, issue #101).
// 0.3.312 declares both (issue #219), so the union is real: the first line
// pins that it no longer accepts anything (if a future SDK regresses to an
// undeclared member, this reddens and the membership pin below is vacuous
// again), the second pins membership.
const _sdkMessageUnionIsReal: Assignable<string, SDKMessage> = false;
const _retryIsStreamMember: Assignable<SDKAPIRetryMessage, SDKMessage> = true;
const _retrySubtype: Assignable<SDKAPIRetryMessage['subtype'], 'api_retry'> = true;
const _retryCountsAttempts: Assignable<SDKAPIRetryMessage['attempt'], number> = true;
// The SDK result declares two duration fields (on both result variants), and
// the harness view reads neither: H-8's "declared but not read" is pinned in
// both directions.
// One pin per key and per direction: a union of keys on the left of
// `Assignable` holds only when EVERY member holds, so a single added or
// dropped key would slip through a two-key pin (a mutation showed it).
const _sdkResultHasDurationMs: Assignable<'duration_ms', keyof SDKResultMessage> = true;
const _sdkResultHasDurationApiMs: Assignable<'duration_api_ms', keyof SDKResultMessage> = true;
const _viewReadsNoDurationMs: Assignable<'duration_ms', keyof SdkResultMessage> = false;
const _viewReadsNoDurationApiMs: Assignable<'duration_api_ms', keyof SdkResultMessage> = false;

// Harness side: the seam is exactly {model, systemPrompt, maxTurns, hooks},
// the judge's five isolation keys (issue #96, ADR-0036, G-1/G-2/G-6), and
// `abortController` (PR-B1 spec D4 for the judge; since #187 the primary
// query too) and `maxBudgetUsd` (#187, ADR-0041, primary query only).
// and `env` (#250, primary query only: the child environment from `buildChildEnv`).
// and `settings` (#250, primary query only: the same table as flag settings, `buildChildSettings`).
// and `spawnClaudeCodeProcess` (#251: the harness starts every child itself, so the session holds the process a missed hook canary kills).
// `verbatimPrompts` (every child: the prompt is sent as written)
// and `sandbox` (#271, primary query only, when the caller asks for it).
// and `cwd` and `effort` (#244, the review-catch reviewer only).
// and `settingsDelivery` (every child: the flag settings go over stdin, ADR-0050).
// and `managedSettings` (ADR-0051, beside `sandbox`).
// Twenty keys. The judge passes all five isolation keys; since ADR-0040 the
// SESSION passes `settingSources`, `strictMcpConfig` and (#105) `tools` from `buildSessionIsolation`.
const _seamExact: ExactKeys<
  QueryOptions,
  | 'model'
  | 'systemPrompt'
  | 'maxTurns'
  | 'hooks'
  | 'settingSources'
  | 'strictMcpConfig'
  | 'tools'
  | 'skills'
  | 'persistSession'
  | 'abortController'
  | 'maxBudgetUsd'
  | 'env'
  | 'settings'
  | 'spawnClaudeCodeProcess'
  | 'verbatimPrompts'
  | 'settingsDelivery'
  | 'sandbox'
  | 'managedSettings'
  | 'cwd'
  | 'effort'
> = true;
// The verbatim-prompt key exists in the SDK, is not `any`, and mirrors its type, harness -> SDK.
const _sdkDeclaresVerbatim: Assignable<'verbatimPrompts', keyof Options> = true;
const _sdkVerbatimNotAny: IsAny<Options['verbatimPrompts']> = false;
const _verbatimMirrorsSdk: Assignable<NonNullable<QueryOptions['verbatimPrompts']>, NonNullable<Options['verbatimPrompts']>> = true;
// ADR-0050: the delivery key exists in the SDK, is not `any`, and the one value the harness passes is one the SDK takes.
const _sdkDeclaresDelivery: Assignable<'settingsDelivery', keyof Options> = true;
const _sdkDeliveryNotAny: IsAny<Options['settingsDelivery']> = false;
const _deliveryMirrorsSdk: Assignable<NonNullable<QueryOptions['settingsDelivery']>, NonNullable<Options['settingsDelivery']>> = true;
// #271: the sandbox option mirrors the SDK's: every key the harness sets is one the SDK declares, with its type.
const _sandboxMirrorsSdk: Assignable<NonNullable<QueryOptions['sandbox']>, NonNullable<Options['sandbox']>> = true;
// The SDK's type also has an index signature, which would accept any key, so it is stripped before the key check.
type DeclaredKeys<T> = { [K in keyof T as string extends K ? never : number extends K ? never : K]: T[K] };
const _sandboxNoExtra: NoExtraKeys<NonNullable<QueryOptions['sandbox']>, DeclaredKeys<NonNullable<Options['sandbox']>>> = true;
const _sandboxKeyCheckBites: NoExtraKeys<{ notAnSdkKey: true }, DeclaredKeys<NonNullable<Options['sandbox']>>> = false;
const _sandboxFsNoExtra: NoExtraKeys<NonNullable<QueryOptions['sandbox']>['filesystem'], NonNullable<NonNullable<Options['sandbox']>['filesystem']>> = true;
const _sandboxNetNoExtra: NoExtraKeys<NonNullable<QueryOptions['sandbox']>['network'], NonNullable<NonNullable<Options['sandbox']>['network']>> = true;
// ADR-0051: the same for the credential list. The CLI ignores a key it does not know, and drops `managedSettings` it cannot read without a word.
type SdkCredentials = NonNullable<NonNullable<Options['sandbox']>['credentials']>;
const _sandboxCredNoExtra: NoExtraKeys<NonNullable<QueryOptions['sandbox']>['credentials'], DeclaredKeys<SdkCredentials>> = true;
const _sandboxCredFileNoExtra: NoExtraKeys<NonNullable<QueryOptions['sandbox']>['credentials']['files'][number], DeclaredKeys<NonNullable<SdkCredentials['files']>[number]>> = true;
type ManagedSandbox = NonNullable<QueryOptions['managedSettings']>['sandbox'];
type SdkManagedSandbox = NonNullable<NonNullable<Options['managedSettings']>['sandbox']>;
const _managedMirrorsSdk: Assignable<NonNullable<QueryOptions['managedSettings']>, NonNullable<Options['managedSettings']>> = true;
const _managedNoExtra: NoExtraKeys<ManagedSandbox, DeclaredKeys<SdkManagedSandbox>> = true;
const _managedFsNoExtra: NoExtraKeys<ManagedSandbox['filesystem'], DeclaredKeys<NonNullable<SdkManagedSandbox['filesystem']>>> = true;
const _managedKeyCheckBites: NoExtraKeys<{ notAnSdkKey: true }, DeclaredKeys<NonNullable<SdkManagedSandbox['filesystem']>>> = false;
const _cwdMirrorsSdk: Assignable<NonNullable<QueryOptions['cwd']>, NonNullable<Options['cwd']>> = true;
const _effortMirrorsSdk: Assignable<NonNullable<QueryOptions['effort']>, NonNullable<Options['effort']>> = true;
// #251: the spawn key mirrors the SDK's, harness -> SDK: a harness spawn function is one the SDK accepts,
// because the SDK's spawn options are a harness `SdkSpawnOptions` and a harness process is an SDK one.
const _spawnMirrorsSdk: Assignable<NonNullable<QueryOptions['spawnClaudeCodeProcess']>, NonNullable<Options['spawnClaudeCodeProcess']>> = true;
const _spawnOptionsFromSdk: Assignable<SdkSpawnOptionsDeclared, SdkSpawnOptions> = true;
const _spawnedProcessToSdk: Assignable<SdkSpawnedProcess, SpawnedProcess> = true;
// PR-B1 (spec D4, pin 12): the abort key mirrors the SDK's type, harness -> SDK.
const _abortMirrorsSdk: Assignable<
  NonNullable<QueryOptions['abortController']>,
  NonNullable<Options['abortController']>
> = true;
// PR-B1 (spec D5, pin 12): the matcher timeout mirrors the SDK's, harness -> SDK.
const _matcherTimeoutMirrorsSdk: Assignable<
  NonNullable<SdkHookMatcher['timeout']>,
  NonNullable<HookCallbackMatcher['timeout']>
> = true;
const _matcherOnFailureMirrorsSdk: Assignable<
  NonNullable<SdkHookMatcher['onFailure']>,
  NonNullable<HookCallbackMatcher['onFailure']>
> = true;
// #250: the seam carries the child environment, mirroring the SDK's type; the SDK declares it and not as `any`.
const _sdkDeclaresEnv: Assignable<'env', keyof Options> = true;
const _sdkEnvNotAny: IsAny<Options['env']> = false;
const _seamCarriesEnv: Assignable<'env', keyof QueryOptions> = true;
const _envMirrorsSdk: Assignable<NonNullable<QueryOptions['env']>, NonNullable<Options['env']>> = true;
const _sdkDeclaresSettings: Assignable<'settings', keyof Options> = true;
const _sdkSettingsNotAny: IsAny<Options['settings']> = false;
const _settingsMirrorsSdk: Assignable<NonNullable<QueryOptions['settings']>, NonNullable<Options['settings']>> = true;
// #187 (ADR-0041): the seam carries the dollar budget, mirroring the SDK's type.
const _seamCarriesBudget: Assignable<'maxBudgetUsd', keyof QueryOptions> = true;
const _budgetMirrorsSdk: Assignable<
  NonNullable<QueryOptions['maxBudgetUsd']>,
  NonNullable<Options['maxBudgetUsd']>
> = true;
// Each new key is a structural mirror of the SDK's field, pinned one per key
// in the harness -> SDK direction (a union on the LEFT of Assignable is an
// AND, so members are written out). The array-typed keys must be MUTABLE as
// the SDK declares them (G-5): a `readonly SettingSource[]` on the harness
// side is NOT assignable to the SDK's `SettingSource[]` and reddens here.
const _settingSourcesMirrorsSdk: Assignable<
  NonNullable<QueryOptions['settingSources']>,
  NonNullable<Options['settingSources']>
> = true;
// ADR-0040: the harness's own SettingSource literal union equals the SDK's, both directions.
const _settingSourceToSdk: Assignable<SettingSource, SettingSource_SDK> = true;
const _settingSourceFromSdk: Assignable<SettingSource_SDK, SettingSource> = true;
const _strictMcpConfigMirrorsSdk: Assignable<
  NonNullable<QueryOptions['strictMcpConfig']>,
  NonNullable<Options['strictMcpConfig']>
> = true;
const _toolsMirrorsSdk: Assignable<NonNullable<QueryOptions['tools']>, NonNullable<Options['tools']>> = true;
const _skillsMirrorsSdk: Assignable<NonNullable<QueryOptions['skills']>, NonNullable<Options['skills']>> = true;
const _persistSessionMirrorsSdk: Assignable<
  NonNullable<QueryOptions['persistSession']>,
  NonNullable<Options['persistSession']>
> = true;
// The judge's literal isolation values type-check against the seam.
const _judgeIsolationLiteral: QueryOptions = {
  model: 'claude-haiku-4-5',
  maxTurns: 1,
  systemPrompt: 'bare',
  settingSources: [],
  strictMcpConfig: true,
  tools: [],
  skills: [],
  persistSession: false,
};
// And the three scalar keys carry the SDK's value types (the hooks key is
// pinned above by `_matcherNoExtra`), so a widening such as
// `maxTurns?: number | string` reddens here rather than surviving keys-only.
const _seamScalarsMatchSdk: Assignable<Omit<QueryOptions, 'hooks'>, Options> = true;

describe('roadmap pins for requirements H-7 and H-8 (issue #101)', () => {
  it('hold at compile time: the SDK declares the channels; the seam carries abortController and the budget', () => {
    expect([
      _sdkDeclaresAbort,
      _sdkAbortIsController,
      _sdkDeclaresBudget,
      _sdkBudgetIsNumber,
      _sdkAbortNotAny,
      _sdkBudgetNotAny,
      _sdkMessageUnionIsReal,
      _retryIsStreamMember,
      _retrySubtype,
      _retryCountsAttempts,
      _sdkResultHasDurationMs,
      _sdkResultHasDurationApiMs,
      _viewReadsNoDurationMs,
      _viewReadsNoDurationApiMs,
      _seamExact,
      _sdkDeclaresVerbatim,
      _sdkVerbatimNotAny,
      _verbatimMirrorsSdk,
      _sdkDeclaresDelivery,
      _sdkDeliveryNotAny,
      _deliveryMirrorsSdk,
      _sandboxMirrorsSdk,
      _sandboxNoExtra,
      _sandboxKeyCheckBites,
      _sandboxFsNoExtra,
      _sandboxNetNoExtra,
      _sandboxCredNoExtra,
      _sandboxCredFileNoExtra,
      _managedMirrorsSdk,
      _managedNoExtra,
      _managedFsNoExtra,
      _managedKeyCheckBites,
      _spawnMirrorsSdk,
      _spawnOptionsFromSdk,
      _spawnedProcessToSdk,
      _seamScalarsMatchSdk,
      _abortMirrorsSdk,
      _matcherTimeoutMirrorsSdk,
      _matcherOnFailureMirrorsSdk,
      _seamCarriesBudget,
      _budgetMirrorsSdk,
      _sdkDeclaresEnv,
      _sdkEnvNotAny,
      _seamCarriesEnv,
      _envMirrorsSdk,
      _sdkDeclaresSettings,
      _sdkSettingsNotAny,
      _settingsMirrorsSdk,
      _settingSourcesMirrorsSdk,
      _settingSourceToSdk,
      _settingSourceFromSdk,
      _strictMcpConfigMirrorsSdk,
      _toolsMirrorsSdk,
      _skillsMirrorsSdk,
      _persistSessionMirrorsSdk,
      _cwdMirrorsSdk,
      _effortMirrorsSdk,
      _judgeIsolationLiteral,
    ]).toBeDefined();
  });
});

// ---- Issue #84 D6 parity pins ------------------------------------------------
//
// These pins freeze the decision recorded in ADR-0035 (D6) and carry its
// revisit-if (an SDK bump re-captures the fixture and re-runs these). The
// rewrite channel (updatedToolOutput) and the failure-hook annotation channel
// (additionalContext on PostToolUseFailure) are typed per event; the pins bind
// the harness views to the installed SDK in both directions, one per key per
// direction (the 09-07 lesson: a union on the LEFT of `Assignable` is an AND,
// so members are written out).

// The rewrite output is ACCEPTABLE to the SDK, and its payload invents no key
// the SDK's PostToolUse output lacks.
const _rewriteAccepted: Assignable<SdkPostToolRewriteOutput, HookJSONOutput> = true;
const _rewritePayloadNoExtra: NoExtraKeys<
  SdkPostToolRewriteOutput['hookSpecificOutput'],
  PostToolUseHookSpecificOutput
> = true;

// updatedToolOutput is declared on PostToolUse and NOT on PostToolUseFailure.
const _updatedOnPostTool: Assignable<'updatedToolOutput', keyof PostToolUseHookSpecificOutput> = true;
const _updatedNotOnFailure: Assignable<'updatedToolOutput', keyof PostToolUseFailureHookSpecificOutput> = false;
// additionalContext is a string on both event outputs.
const _ctxOnPostTool: Assignable<'additionalContext', keyof PostToolUseHookSpecificOutput> = true;
const _ctxIsStringPostTool: Assignable<NonNullable<PostToolUseHookSpecificOutput['additionalContext']>, string> = true;
const _ctxOnFailure: Assignable<'additionalContext', keyof PostToolUseFailureHookSpecificOutput> = true;
const _ctxIsStringFailure: Assignable<NonNullable<PostToolUseFailureHookSpecificOutput['additionalContext']>, string> = true;

// Failure hook input: the SDK value flows to the harness view (SDK -> view),
// and the view invents no key the SDK lacks.
const _failInputAssignable: Assignable<PostToolUseFailureHookInput, SdkPostToolUseFailureInput> = true;
const _failInputNoExtra: NoExtraKeys<SdkPostToolUseFailureInput, PostToolUseFailureHookInput> = true;
// Failure output: ACCEPTABLE to the SDK, additionalContext only.
const _failOutputAccepted: Assignable<SdkPostToolFailureAnnotateOutput, HookJSONOutput> = true;
const _failPayloadNoExtra: NoExtraKeys<
  SdkPostToolFailureAnnotateOutput['hookSpecificOutput'],
  PostToolUseFailureHookSpecificOutput
> = true;

// A failure output carrying updatedToolOutput does not type-check (the failure
// hook has no rewrite channel, S-1).
const _rejectsFailureRewrite: SdkPostToolFailureAnnotateOutput = {
  hookSpecificOutput: {
    hookEventName: 'PostToolUseFailure',
    additionalContext: 'note',
    // @ts-expect-error PostToolUseFailure output declares no updatedToolOutput
    updatedToolOutput: 'gone',
  },
};

// User-message view: SDK value flows to the view; the view invents no key.
const _userAssignable: Assignable<SDKUserMessage, SdkUserMessage> = true;
const _userNoExtra: NoExtraKeys<SdkUserMessage, SDKUserMessage> = true;

// Bare-callback narrowing (U-8): a value typed by the BARE SdkHookCallback
// still narrows `hookSpecificOutput?.permissionDecision`, because
// SdkHookOutputFor<SdkHookInput> keeps the deny member.
type BareOutput = Awaited<ReturnType<SdkHookCallback>>;
const _bareIsWidest: Assignable<SdkHookOutputFor<SdkHookInput>, BareOutput> = true;
const _bareNarrows: (o: BareOutput) => 'deny' | 'other' = (o) =>
  o.hookSpecificOutput?.permissionDecision === 'deny' ? 'deny' : 'other';

// A post-tool callback returning a PRE-tool deny is a type error (the mismatch
// is reported at the assignment, where the whole function type is checked).
// @ts-expect-error a PreToolUse deny is not a valid PostToolUse output
const _postCannotDeny: SdkHookCallback<SdkPostToolUseInput> = async () => ({
  hookSpecificOutput: {
    hookEventName: 'PreToolUse' as const,
    permissionDecision: 'deny' as const,
    permissionDecisionReason: 'x',
  },
});

describe('issue #84 D6 rewrite/failure/user-message type parity', () => {
  it('holds at compile time', () => {
    expect([
      _rewriteAccepted,
      _rewritePayloadNoExtra,
      _updatedOnPostTool,
      _updatedNotOnFailure,
      _ctxOnPostTool,
      _ctxIsStringPostTool,
      _ctxOnFailure,
      _ctxIsStringFailure,
      _failInputAssignable,
      _failInputNoExtra,
      _failOutputAccepted,
      _failPayloadNoExtra,
      _rejectsFailureRewrite,
      _userAssignable,
      _userNoExtra,
      _bareIsWidest,
      _bareNarrows,
      _postCannotDeny,
    ]).toBeDefined();
  });
});

// ---- Issue #209 parity pins --------------------------------------------------
//
// The CLI's own denials are read from the result message's `permission_denials`
// (sdk.d.ts SDKPermissionDenial, on BOTH result variants). The view models the
// tool name and id only: `tool_input` is untrusted and may carry secrets, so it
// is absent from the view on purpose and the type forbids reading it. Direction
// is SDK -> view (the SDK value flows to the harness), one pin per key.
const _denialAssignable: Assignable<SDKPermissionDenial, SdkPermissionDenial> = true;
const _denialNoExtra: NoExtraKeys<SdkPermissionDenial, SDKPermissionDenial> = true;
const _denialSdkHasToolName: Assignable<'tool_name', keyof SDKPermissionDenial> = true;
const _denialSdkHasToolUseId: Assignable<'tool_use_id', keyof SDKPermissionDenial> = true;
const _denialSdkHasToolInput: Assignable<'tool_input', keyof SDKPermissionDenial> = true;
const _denialViewOmitsToolInput: Assignable<'tool_input', keyof SdkPermissionDenial> = false;
const _denialNameIsString: Assignable<SDKPermissionDenial['tool_name'], SdkPermissionDenial['tool_name']> = true;
const _denialIdIsString: Assignable<SDKPermissionDenial['tool_use_id'], SdkPermissionDenial['tool_use_id']> = true;
// Both result variants declare the array, and the view's field accepts each.
const _successDenialsToView: Assignable<
  SDKResultSuccess['permission_denials'],
  NonNullable<SdkResultMessage['permission_denials']>
> = true;
const _errorDenialsToView: Assignable<
  SDKResultError['permission_denials'],
  NonNullable<SdkResultMessage['permission_denials']>
> = true;
// The field is NOT optional in the SDK; the view declares it optional so drift
// yields an empty list. Pinned so a future SDK that makes it optional is noticed.
const _sdkDenialsRequiredOnSuccess: Assignable<undefined, SDKResultSuccess['permission_denials']> = false;
const _sdkDenialsRequiredOnError: Assignable<undefined, SDKResultError['permission_denials']> = false;

describe('issue #209 permission_denials type parity', () => {
  it('holds at compile time', () => {
    expect([
      _denialAssignable,
      _denialNoExtra,
      _denialSdkHasToolName,
      _denialSdkHasToolUseId,
      _denialSdkHasToolInput,
      _denialViewOmitsToolInput,
      _denialNameIsString,
      _denialIdIsString,
      _successDenialsToView,
      _errorDenialsToView,
      _sdkDenialsRequiredOnSuccess,
      _sdkDenialsRequiredOnError,
    ]).toBeDefined();
  });
});

// Issue #264: the settings-change stop hangs on the CLI's ConfigChange event. These pins fail `npm run typecheck`
// when the installed SDK drops the event, renames an input field the callback reads, or changes the set of sources.
// What they do NOT catch: a CLI that keeps the declarations and stops calling the hook, or stops waiting for its
// answer before it applies the file. Only the keyless probe (scripts/mock-cli-probe.mjs, the hot-* scenarios) shows that.
type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const _configChangeIsAnEvent: Assignable<'ConfigChange', HookEvent> = true;
const _configChangeIsAHookKey: Assignable<'ConfigChange', keyof NonNullable<Options['hooks']>> = true;
const _configChangeInputToView: Assignable<ConfigChangeHookInput, SdkConfigChangeInput> = true;
// Strict equality: a source the SDK adds must be ruled on (stop the run, or not), so it must redden this line.
const _configChangeSourcesSame: Same<ConfigChangeHookInput['source'], SdkConfigChangeInput['source']> = true;
const _configChangeSourceCount: Same<ConfigChangeHookInput['source'], 'user_settings' | 'project_settings' | 'local_settings' | 'policy_settings' | 'skills'> = true;
const _configChangeHasFilePath: Assignable<'file_path', keyof ConfigChangeHookInput> = true;
const _configChangeFilePathIsString: Same<ConfigChangeHookInput['file_path'], string | undefined> = true;
const _configChangeOutputToSdk: Assignable<SdkConfigChangeOutput, HookJSONOutput> = true;
const _configChangeBlockIsADecision: Assignable<'block', NonNullable<Extract<HookJSONOutput, { decision?: unknown }>['decision']>> = true;

// Issue #258: the names the full-context stop reads (context-stop.ts), pinned the same way and with the same limit.
const _preCompactIsAHookKey: Assignable<'PreCompact', keyof NonNullable<Options['hooks']>> = true;
const _preCompactInputToView: Assignable<PreCompactHookInput, SdkPreCompactInput> = true;
const _contextFullReasonsKnown: Assignable<'blocking_limit' | 'prompt_too_long', NonNullable<SDKResultMessage['terminal_reason']>> = true;
const _boundarySubtypeKnown: Same<SDKCompactBoundaryMessage['subtype'], 'compact_boundary'> = true;

describe('issue #258 full-context type parity', () => {
  it('holds at compile time', () => {
    expect([_preCompactIsAHookKey, _preCompactInputToView, _contextFullReasonsKnown, _boundarySubtypeKnown]).toBeDefined();
  });
});

// ADR-0051: the fields the dropped-settings stop reads (settings-dropped.ts). The SDK declares the tag but none of its values, so
// the value is checked against the installed CLI, in settings-types.sdk-parity.test.ts.
const _informationalIsStreamMember: Assignable<SDKInformationalMessage, SDKMessage> = true;
const _informationalIsSystem: Same<SDKInformationalMessage['type'], 'system'> = true;
const _informationalTag: Same<SDKInformationalMessage['tag'], string | undefined> = true;
const _informationalContent: Same<SDKInformationalMessage['content'], string> = true;

describe('dropped-settings message type parity', () => {
  it('holds at compile time', () => {
    expect([_informationalIsStreamMember, _informationalIsSystem, _informationalTag, _informationalContent]).toBeDefined();
  });
});

describe('issue #264 ConfigChange type parity', () => {
  it('holds at compile time', () => {
    expect([
      _configChangeIsAnEvent,
      _configChangeIsAHookKey,
      _configChangeInputToView,
      _configChangeSourcesSame,
      _configChangeSourceCount,
      _configChangeHasFilePath,
      _configChangeFilePathIsString,
      _configChangeOutputToSdk,
      _configChangeBlockIsADecision,
    ]).toBeDefined();
  });

  it("the SDK's HOOK_EVENTS list holds ConfigChange (read from its declarations, since the unit suite never loads the SDK)", () => {
    const declarations = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'sdk.d.ts'), 'utf8');
    const list = /export declare const HOOK_EVENTS: readonly \[([^\]]*)\]/u.exec(declarations)?.[1] ?? '';
    expect(list.split(',').map((name) => name.trim())).toContain("'ConfigChange'");
  });
});
