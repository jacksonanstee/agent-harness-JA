import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { composeSecurity, formatCliDeniedWarning, formatModelClaim, formatRefusalLine, formatRunSummaryLine, hookRecordToTelemetryInput, main, parseArgs, parseRedteamArgs, parseRunArgs, refuseSymlinkedDir, sanitizeForTerminal, scorecardFilename, SettingsLoadError, writeScorecard } from './cli.js';
import { CORPUS, EvalUsageError, normalizeForBaseline, REDTEAM_ARM_LABEL, runRedteam, toCanonicalJson } from './eval/index.js';
import type { GoldenScorecard } from './eval/index.js';
import type { HookEventRecord } from './hooks/index.js';
import { DEFAULT_DB_PATH } from './memory/index.js';
import { HELP, USAGE } from './cli/shared.js';
import { redact, scan } from './security/index.js';
import { createTelemetryStore, HOOK_EVENT_REASON_MAX, openTelemetryDatabase } from './telemetry/index.js';
import { MAX_SETTINGS_BYTES } from './internal/settings.js';
import type { HookEventKind, TelemetryEvent } from './telemetry/index.js';

describe('parseRunArgs', () => {
  it('parses a bare run command with defaults', () => {
    const parsed = parseRunArgs(['run', 'say hello']);
    expect(parsed).toEqual({
      ok: true,
      value: {
        command: 'run',
        prompt: 'say hello',
        skillsDir: './skills',
        dbPath: DEFAULT_DB_PATH,
        maxTurns: 10,
        // Pinned by LITERALS, deliberately not by importing DEFAULT_DESCRIPTOR:
        // a silent change to the session's default must go red here and be
        // made visible (issue #88; the widening-a-bound lesson).
        descriptor: { shape: 'build', sensitivity: 'low', expected_tokens: 4000 },
      },
    });
  });

  it('parses all flags', () => {
    const parsed = parseRunArgs([
      'run',
      'hi',
      '--skills-dir',
      '/tmp/skills',
      '--db',
      '/tmp/mem.db',
      '--max-turns',
      '3',
    ]);
    expect(parsed.ok).toBe(true);
    if (parsed.ok && parsed.value.command === 'run') {
      expect(parsed.value.skillsDir).toBe('/tmp/skills');
      expect(parsed.value.dbPath).toBe('/tmp/mem.db');
      expect(parsed.value.maxTurns).toBe(3);
    }
  });

  it('rejects an unknown command', () => {
    const parsed = parseRunArgs(['serve']);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toContain("Unknown command 'serve'");
  });

  it('rejects a missing prompt', () => {
    expect(parseRunArgs(['run']).ok).toBe(false);
    expect(parseRunArgs(['run', '  ']).ok).toBe(false);
  });

  it('rejects a flag with no value', () => {
    const parsed = parseRunArgs(['run', 'hi', '--db']);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toContain('--db');
  });

  it('rejects unknown flags and extra positionals', () => {
    expect(parseRunArgs(['run', 'hi', '--verbose']).ok).toBe(false);
    expect(parseRunArgs(['run', 'hi', 'there']).ok).toBe(false);
  });

  it('rejects a non-positive --max-turns', () => {
    expect(parseRunArgs(['run', 'hi', '--max-turns', '0']).ok).toBe(false);
    expect(parseRunArgs(['run', 'hi', '--max-turns', 'abc']).ok).toBe(false);
    expect(parseRunArgs(['run', 'hi', '--max-turns', '5abc']).ok).toBe(false);
    // Above 2^53 parseInt silently rewrites the digits (code lens on 472b1eb);
    // a rewritten bound is worse than a rejected one. Same family as the
    // --expected-tokens case below.
    expect(parseRunArgs(['run', 'hi', '--max-turns', '99999999999999999999']).ok).toBe(false);
  });

  it('pins the --max-turns rejection message byte for byte and its floor of 1 (#128)', () => {
    for (const bad of ['0', 'abc', '5abc', '-1', '4.5', '99999999999999999999']) {
      expect(parseRunArgs(['run', 'hi', '--max-turns', bad]), bad).toEqual({
        ok: false,
        error: `--max-turns must be a positive integer. ${USAGE}`,
      });
    }
    const one = parseRunArgs(['run', 'hi', '--max-turns', '1']);
    expect(one.ok).toBe(true);
    if (one.ok && one.value.command === 'run') expect(one.value.maxTurns).toBe(1);
    const top = parseRunArgs(['run', 'hi', '--max-turns', '9007199254740991']);
    expect(top.ok).toBe(true);
    if (top.ok && top.value.command === 'run') expect(top.value.maxTurns).toBe(9007199254740991);
  });

  it('--expected-output-tokens is CLI-only, separate from --expected-tokens, and omitted when absent (#192)', () => {
    const without = parseRunArgs(['run', 'hi']);
    expect(without.ok && 'outputGuess' in without.value).toBe(false);
    const given = parseRunArgs(['run', 'hi', '--expected-output-tokens', '1234', '--expected-tokens', '77']);
    expect(given.ok).toBe(true);
    if (given.ok && given.value.command === 'run') {
      expect(given.value.outputGuess).toBe(1234);
      expect(given.value.descriptor.expected_tokens).toBe(77);
    }
    expect(parseRunArgs(['run', 'hi', '--expected-output-tokens', '0']).ok).toBe(true);
    for (const bad of ['-1', '1.5', 'abc', '']) {
      expect(parseRunArgs(['run', 'hi', '--expected-output-tokens', bad])).toEqual({
        ok: false,
        error: `--expected-output-tokens must be a non-negative integer. ${USAGE}`,
      });
    }
    expect(parseRunArgs(['run', 'hi', '--expected-output-tokens']).ok).toBe(false);
  });

  it('pins the --expected-tokens rejection message byte for byte (#128)', () => {
    expect(parseRunArgs(['run', 'hi', '--expected-tokens', 'abc'])).toEqual({
      ok: false,
      error: `--expected-tokens must be a non-negative integer. ${USAGE}`,
    });
  });

  it('overrides only the flagged descriptor field, keeping the other defaults (issue #88)', () => {
    const shapeOnly = parseRunArgs(['run', 'hi', '--shape', 'review']);
    expect(shapeOnly.ok).toBe(true);
    if (shapeOnly.ok && shapeOnly.value.command === 'run') {
      expect(shapeOnly.value.descriptor).toEqual({
        shape: 'review',
        sensitivity: 'low',
        expected_tokens: 4000,
      });
    }
    const sensitivityOnly = parseRunArgs(['run', 'hi', '--sensitivity', 'high']);
    expect(sensitivityOnly.ok).toBe(true);
    if (sensitivityOnly.ok && sensitivityOnly.value.command === 'run') {
      expect(sensitivityOnly.value.descriptor).toEqual({
        shape: 'build',
        sensitivity: 'high',
        expected_tokens: 4000,
      });
    }
    const tokensOnly = parseRunArgs(['run', 'hi', '--expected-tokens', '30000']);
    expect(tokensOnly.ok).toBe(true);
    if (tokensOnly.ok && tokensOnly.value.command === 'run') {
      expect(tokensOnly.value.descriptor).toEqual({
        shape: 'build',
        sensitivity: 'low',
        expected_tokens: 30000,
      });
    }
  });

  it('parses the descriptor flags alongside the existing flags, and --expected-tokens accepts 0', () => {
    // 0 is valid on purpose: route() accepts any non-negative finite number
    // and the golden-task schema says minimum 0; the CLI bound matches the
    // layer it feeds, not the neighbouring --max-turns.
    const parsed = parseRunArgs([
      'run',
      'hi',
      '--skills-dir',
      '/tmp/skills',
      '--db',
      '/tmp/mem.db',
      '--max-turns',
      '3',
      '--shape',
      'lookup',
      '--sensitivity',
      'medium',
      '--expected-tokens',
      '0',
    ]);
    expect(parsed.ok).toBe(true);
    if (parsed.ok && parsed.value.command === 'run') {
      expect(parsed.value.skillsDir).toBe('/tmp/skills');
      expect(parsed.value.dbPath).toBe('/tmp/mem.db');
      expect(parsed.value.maxTurns).toBe(3);
      expect(parsed.value.descriptor).toEqual({
        shape: 'lookup',
        sensitivity: 'medium',
        expected_tokens: 0,
      });
    }
  });

  it('rejects a descriptor flag with no value', () => {
    // Literal 3-element list, not derived from production arrays, so the
    // loop cannot go vacuous.
    for (const flag of ['--shape', '--sensitivity', '--expected-tokens']) {
      const parsed = parseRunArgs(['run', 'hi', flag]);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.error).toContain(`Missing value for ${flag}`);
    }
  });

  it('rejects an invalid --shape, naming every valid value', () => {
    const parsed = parseRunArgs(['run', 'hi', '--shape', 'poem']);
    expect(parsed.ok).toBe(false);
    // The rendered join pinned by literal: enum drift in TASK_SHAPES goes
    // red here and must be made visible.
    if (!parsed.ok) expect(parsed.error).toContain('--shape must be one of review|build|research|lookup');
  });

  it('rejects an invalid --sensitivity, naming every valid value', () => {
    const parsed = parseRunArgs(['run', 'hi', '--sensitivity', 'extreme']);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toContain('--sensitivity must be one of low|medium|high');
  });

  it('rejects a malformed --expected-tokens (negative, float, suffixed, non-numeric, above 2^53)', () => {
    // '99999999999999999999' passes a bare digits gate but parseInt rewrites it
    // to 1e20 (code lens on 472b1eb, LOW-1): reject rather than silently store
    // a number the operator never typed.
    for (const bad of ['-1', '4.5', '5abc', 'abc', '99999999999999999999']) {
      const parsed = parseRunArgs(['run', 'hi', '--expected-tokens', bad]);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.error).toContain('--expected-tokens must be a non-negative integer');
    }
  });

  it('accepts --expected-tokens at exactly Number.MAX_SAFE_INTEGER (the boundary the oversize test rejects beyond)', () => {
    const parsed = parseRunArgs(['run', 'hi', '--expected-tokens', '9007199254740991']);
    expect(parsed.ok).toBe(true);
    if (parsed.ok && parsed.value.command === 'run') {
      expect(parsed.value.descriptor.expected_tokens).toBe(9007199254740991);
    }
  });

  it('takes the last value when a descriptor flag repeats, matching every other run flag (adversarial verify on c5feda0)', () => {
    // Uniform last-wins: the parse loop overwrites, exactly as --db,
    // --max-turns and --skills-dir already do. Pinned so a change to that
    // behaviour (rejecting duplicates, or first-wins) goes red here rather
    // than silently downgrading a descriptor field. Duplicate valid values,
    // so nothing is rejected on validity.
    const parsed = parseRunArgs([
      'run',
      'hi',
      '--sensitivity',
      'high',
      '--sensitivity',
      'low',
      '--shape',
      'review',
      '--shape',
      'lookup',
    ]);
    expect(parsed.ok).toBe(true);
    if (parsed.ok && parsed.value.command === 'run') {
      expect(parsed.value.descriptor.sensitivity).toBe('low');
      expect(parsed.value.descriptor.shape).toBe('lookup');
    }
  });

  it.each(['-h', '-help', '-'])('refuses the single-dash argument %s as an unknown flag', (arg) => {
    for (const argv of [['run', arg], ['run', arg, 'hi'], ['run', 'hi', arg]]) {
      const parsed = parseRunArgs(argv);
      expect(parsed.ok, argv.join(' ')).toBe(false);
      if (!parsed.ok) expect(parsed.error).toContain(`Unknown flag '${arg}'`);
    }
  });

  it.each(['- fix this list', '-\nfirst\n-second', '-a\r\n-b', '-a\tb'])(
    'still takes a prompt that starts with a dash and has whitespace in it: %j',
    (prompt) => {
      expect(parseRunArgs(['run', prompt])).toMatchObject({ ok: true, value: { prompt } });
    },
  );

  it('takes a value that starts with a dash after a flag', () => {
    expect(parseRunArgs(['run', 'hi', '--skills-dir', '-h', '--db', '-'])).toMatchObject({
      ok: true,
      value: { prompt: 'hi', skillsDir: '-h', dbPath: '-' },
    });
  });
});

describe('sanitizeForTerminal', () => {
  it('strips ANSI/OSC escape introducers and C1 controls, keeps newlines and tabs', () => {
    expect(sanitizeForTerminal('a\u001b[31mred\u0007b')).toBe('a [31mred b');
    expect(sanitizeForTerminal('line1\nline2\tend')).toBe('line1\nline2\tend');
    expect(sanitizeForTerminal('overwrite\rspoof')).toBe('overwrite spoof'); // CR enables line-rewrite spoofing
  });
});

// ADR-0025. The full `run` path cannot execute in-suite (it loads the real
// SDK), so the operator-facing refusal report is a pure function tested here;
// the capture semantics behind it live in src/session/session.test.ts.
describe('formatRefusalLine', () => {
  it('returns null when there was no refusal', () => {
    expect(formatRefusalLine(null, 'end_turn')).toBeNull();
  });

  it('reports source, category, fallback and stop_reason', () => {
    const line = formatRefusalLine(
      { source: 'system-event', category: 'cyber', fallbackModel: null },
      'refusal',
    );
    expect(line).toContain('system-event');
    expect(line).toContain('cyber');
    // Vendor tokens are QUOTED so they cannot forge a sibling field.
    expect(line).toContain('category="cyber"');
    expect(line).toContain('stop_reason="refusal"');
  });

  it('names the answering model when the turn was swapped to a fallback', () => {
    const line = formatRefusalLine(
      { source: 'system-event', category: null, fallbackModel: 'claude-sonnet-5' },
      'end_turn',
    );
    expect(line).toContain('claude-sonnet-5');
    // The operator has to be able to see that the routed model is not the one
    // that answered, which is the whole point of surfacing the swap.
    expect(line).toMatch(/fallback/i);
  });

  it('sanitizes terminal escapes in every interpolated field', () => {
    const line = formatRefusalLine(
      {
        source: 'system-event',
        category: 'cy\u001b[31mber',
        fallbackModel: 'model\u0007x',
      },
      'ref\u001b[0musal',
    );
    expect(line).not.toContain('\u001b');
    expect(line).not.toContain('\u0007');
  });
});

describe('formatModelClaim', () => {
  it('returns the routed model unchanged when nothing was swapped', () => {
    expect(formatModelClaim('claude-opus-5', null)).toBe('claude-opus-5');
    expect(
      formatModelClaim('claude-opus-5', {
        source: 'system-event',
        category: 'cyber',
        fallbackModel: null,
      }),
    ).toBe('claude-opus-5');
  });

  it('annotates the claim on the SAME stream when a fallback answered', () => {
    // Without this, `run > out.txt` captured a file whose only model claim was
    // false, with the correction on a stream the file never saw.
    const claim = formatModelClaim('claude-fable-5', {
      source: 'system-event',
      category: 'cyber',
      fallbackModel: 'claude-sonnet-5',
    });
    expect(claim).toContain('claude-fable-5');
    expect(claim).toContain('answered by "claude-sonnet-5"');
  });

  it('a space-bearing token cannot forge a sibling field', () => {
    // Verify-pass finding: unquoted values in a space-delimited key=value line
    // let a category forge `fallback=`, so a naive grep reported the wrong
    // answering model.
    const line = formatRefusalLine(
      {
        source: 'system-event',
        category: 'benign fallback=none stop_reason=end_turn',
        fallbackModel: 'claude-evil-9',
      },
      'refusal',
    );
    expect(line).not.toBeNull();
    // The whole hostile value sits inside ONE quoted span, so a quote-aware
    // parse sees a single `category` field. Neutralize quoted spans and only
    // the real `fallback=` field remains.
    expect(line).toContain('category="benign fallback=none stop_reason=end_turn"');
    const outsideQuotes = (line ?? '').replace(/"[^"]*"/g, '""');
    expect([...outsideQuotes.matchAll(/fallback=/g)]).toHaveLength(1);
    expect(line).toContain('"claude-evil-9"');
    // Belt and braces: the session layer additionally collapses whitespace at
    // capture, so a real SDK token cannot carry a space this far. See
    // session.test.ts 'collapses internal whitespace'.
    expect(formatRefusalLine(
      { source: 'system-event', category: 'no_spaces_here', fallbackModel: null },
      'refusal',
    )).toContain('category="no_spaces_here"');
  });

  it('sanitizes the fallback model name', () => {
    const claim = formatModelClaim('claude-opus-5', {
      source: 'system-event',
      category: null,
      fallbackModel: 'evil\u001b[31m',
    });
    expect(claim).not.toContain('\u001b');
  });
});

// Issue #209. The `run` path cannot execute in-suite (it loads the real SDK),
// so the run line and the CLI-denial warning are pure functions tested here.
describe('formatRunSummaryLine', () => {
  const base: Parameters<typeof formatRunSummaryLine>[0] = {
    modelChoice: { model: 'claude-sonnet-5-5', rule_id: 'r1', reason: 'test' },
    refusal: null,
    numTurns: 2,
    costUsd: 0.05,
    pricedCostUsd: null,
    denied: [{ tool: 'Bash', reason: 'blocked' }],
    cliDenied: [],
    memoryEntryId: 'session-abc',
  };

  it('prints cli-denied=N immediately after denied=N and before memory=', () => {
    const line = formatRunSummaryLine({
      ...base,
      cliDenied: [
        { tool: 'Bash', toolUseId: 'toolu_a' },
        { tool: 'Write', toolUseId: null },
      ],
    });
    expect(line).toContain(' denied=1 cli-denied=2 memory=session-abc');
    expect(line).toContain('model=claude-sonnet-5-5 (rule=r1) turns=2 cost=$0.0500');
  });

  it('prints cli-denied=0 when the result named none', () => {
    expect(formatRunSummaryLine(base)).toContain(' denied=1 cli-denied=0 memory=');
  });

  it('leads cost= with the harness-priced figure and states the SDK figure as sdk-cost= (#212)', () => {
    const priced = formatRunSummaryLine({ ...base, costUsd: 0.075, pricedCostUsd: 0.05 });
    expect(priced).toContain(' cost=$0.0500 sdk-cost=$0.0750 denied=');
    // No harness figure: cost= falls back to the SDK figure, and the two read the same.
    const fallback = formatRunSummaryLine({ ...base, costUsd: 0.075, pricedCostUsd: null });
    expect(fallback).toContain(' cost=$0.0750 sdk-cost=$0.0750 denied=');
    const neither = formatRunSummaryLine({ ...base, costUsd: null, pricedCostUsd: null });
    expect(neither).toContain(' cost=n/a sdk-cost=n/a denied=');
    const harnessOnly = formatRunSummaryLine({ ...base, costUsd: null, pricedCostUsd: 0.05 });
    expect(harnessOnly).toContain(' cost=$0.0500 sdk-cost=n/a denied=');
  });

  it('keeps n/a and none placeholders', () => {
    const line = formatRunSummaryLine({ ...base, numTurns: null, costUsd: null, memoryEntryId: null });
    expect(line).toContain('turns=n/a cost=n/a');
    expect(line).toContain('memory=none');
  });
});

describe('formatCliDeniedWarning', () => {
  it('returns null when the CLI denied nothing', () => {
    expect(formatCliDeniedWarning([])).toBeNull();
  });

  it('names the tools once each, quoted, in first-seen order, and never an input', () => {
    const line = formatCliDeniedWarning([
      { tool: 'Bash', toolUseId: 'toolu_a' },
      { tool: 'Write', toolUseId: 'toolu_b' },
      { tool: 'Bash', toolUseId: 'toolu_c' },
    ]);
    expect(line).toMatch(/^warning: /);
    expect(line).toContain('3 tool call(s)');
    expect(line).toContain('"Bash", "Write"');
    expect(line).not.toMatch(/Bash.*Write.*Bash/);
    expect(line).not.toContain('toolu_');
    expect(line).not.toContain('\n');
  });

  it('quotes each name so a tool called denied=5 cannot read like a run-line field', () => {
    const line = formatCliDeniedWarning([{ tool: 'denied=5', toolUseId: null }]);
    expect(line).toContain('"denied=5"');
    const outsideQuotes = (line ?? '').replace(/"[^"]*"/g, '""');
    expect(outsideQuotes).not.toContain('denied=');
  });

  it('runs the tool names through the diagnostic sanitiser', () => {
    const line = formatCliDeniedWarning([{ tool: 'Ba\u001b[31msh\u202E', toolUseId: null }]);
    expect(line).not.toContain('\u001b');
    expect(line).not.toContain('\u202E');
    // The tool name text must survive, so a dropped line cannot satisfy the absences above.
    expect(line).toContain('sh');
  });
});

describe('parseArgs (telemetry export)', () => {
  it('parses telemetry export with defaults', () => {
    const parsed = parseArgs(['telemetry', 'export']);
    expect(parsed).toEqual({
      ok: true,
      value: {
        command: 'telemetry-export',
        dbPath: DEFAULT_DB_PATH,
        out: null,
        sessionId: null,
        type: null,
        scrubPrefixes: [],
      },
    });
  });

  it('parses all export flags', () => {
    const parsed = parseArgs([
      'telemetry',
      'export',
      '--db',
      '/tmp/t.db',
      '--out',
      '/tmp/out.jsonl',
      '--session',
      's1',
      '--type',
      'turn-cost',
    ]);
    expect(parsed.ok).toBe(true);
    if (parsed.ok && parsed.value.command === 'telemetry-export') {
      expect(parsed.value.dbPath).toBe('/tmp/t.db');
      expect(parsed.value.out).toBe('/tmp/out.jsonl');
      expect(parsed.value.sessionId).toBe('s1');
      expect(parsed.value.type).toBe('turn-cost');
    }
  });

  it('rejects an invalid --type, unknown subcommand, and unknown flags', () => {
    expect(parseArgs(['telemetry', 'export', '--type', 'bogus']).ok).toBe(false);
    expect(parseArgs(['telemetry', 'import']).ok).toBe(false);
    expect(parseArgs(['telemetry']).ok).toBe(false);
    expect(parseArgs(['telemetry', 'export', '--verbose']).ok).toBe(false);
    expect(parseArgs(['telemetry', 'export', '--db']).ok).toBe(false);
    expect(parseArgs(['telemetry', 'export', 'extra']).ok).toBe(false);
  });

  it('still routes run through the union', () => {
    const parsed = parseArgs(['run', 'hi']);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.command).toBe('run');
  });
});

describe('hookRecordToTelemetryInput', () => {
  type Assignable<A, B> = [A] extends [B] ? true : false;
  // Compile pin: the telemetry kind union mirrors the hooks record kinds (hooks -> telemetry, at the composition root).
  const _kindsMirror: Assignable<HookEventRecord['kind'], HookEventKind> = true;
  void _kindsMirror;
  // And the reverse (arch L-2): a kind added to the telemetry union alone, with no hooks record to carry it, fails to compile.
  const _kindsMirrorReverse: Assignable<HookEventKind, HookEventRecord['kind']> = true;
  void _kindsMirrorReverse;
  const ids = { sessionId: 'harness-1', turnId: 'turn-1' };
  const deps = { redactSecrets: redact };
  // Assembled from fragments so the repo's own secret scan never sees a literal
  // (the S-2 fixture idiom, src/security/secrets/redact.test.ts).
  const AWS_KEY = 'AKIA' + 'IOSFODNN7EXAMPLE';

  const denied = (reason: string): HookEventRecord => ({
    kind: 'denied-by-hook',
    event: 'pre-tool',
    handlerIndex: 2,
    tool: 'Bash',
    reason,
  });
  const granted = (reason: string): HookEventRecord => ({
    kind: 'granted-by-rule',
    event: 'pre-tool',
    handlerIndex: 2,
    tool: 'Bash',
    reason,
  });
  const errored = (reason: string): HookEventRecord => ({
    kind: 'hook-error',
    event: 'post-tool',
    handlerIndex: 0,
    reason,
  });
  const reasonOf = (record: HookEventRecord, d = deps): string | undefined => {
    const input = hookRecordToTelemetryInput(record, ids, d);
    if (input.type !== 'hook-event') throw new Error('expected a hook-event input');
    return input.payload.reason;
  };

  it('maps all four HookEventRecord kinds', () => {
    const fired: HookEventRecord = { kind: 'hook-fired', event: 'stop', handlersFired: 3 };

    expect(hookRecordToTelemetryInput(denied('blocked'), ids, deps)).toEqual({
      type: 'hook-event',
      sessionId: 'harness-1',
      turnId: 'turn-1',
      payload: { kind: 'denied-by-hook', event: 'pre-tool', tool: 'Bash', reason: 'blocked', handlerIndex: 2, homeElision: { applied: false, transform: 'home-tilde-v1' } },
    });
    expect(hookRecordToTelemetryInput(granted('allowed'), ids, deps)).toEqual({
      type: 'hook-event',
      sessionId: 'harness-1',
      turnId: 'turn-1',
      payload: { kind: 'granted-by-rule', event: 'pre-tool', tool: 'Bash', reason: 'allowed', handlerIndex: 2, homeElision: { applied: false, transform: 'home-tilde-v1' } },
    });
    expect(hookRecordToTelemetryInput(errored('observer broke'), ids, deps)).toEqual({
      type: 'hook-event',
      sessionId: 'harness-1',
      turnId: 'turn-1',
      payload: { kind: 'hook-error', event: 'post-tool', reason: 'observer broke', handlerIndex: 0, homeElision: { applied: false, transform: 'home-tilde-v1' } },
    });
    expect(hookRecordToTelemetryInput(fired, ids, deps)).toEqual({
      type: 'hook-event',
      sessionId: 'harness-1',
      turnId: 'turn-1',
      payload: { kind: 'hook-fired', event: 'stop', handlersFired: 3 },
    });
  });

  // Issue #75: the telemetry copy of a hook reason sat below the codebase's own
  // standard for attacker-influenced strings entering a retained sink (memory's
  // denied[] and tool-trace resultSummary are both redact-then-truncated). ANY
  // registered hook's throw message becomes this row, not only harness-authored
  // reasons — the review's executed PoC was a hook throwing a message that
  // carried an AWS key, and the key landed in the denied-by-hook row verbatim.
  it('redacts a secret in a denied-by-hook reason before it reaches telemetry (issue #75)', () => {
    const reason = reasonOf(denied(`blocked; saw ${AWS_KEY} in args`));
    expect(reason).not.toContain(AWS_KEY);
    expect(reason).not.toContain('AKIA');
    expect(reason).toContain('[REDACTED:');
  });

  // Review Focus 5 (second half): the grant row is the same retained sink.
  it('redacts then bounds a granted-by-rule reason to HOOK_EVENT_REASON_MAX', () => {
    const reason = reasonOf(granted('rule ' + AWS_KEY + ' ' + 'r'.repeat(HOOK_EVENT_REASON_MAX * 2)));
    expect(reason).not.toContain(AWS_KEY);
    expect(reason).toContain('[REDACTED:aws-access-key-id]');
    expect(reason).toHaveLength(HOOK_EVENT_REASON_MAX);
  });

  it('redacts a secret in a hook-error reason on the same seam', () => {
    const reason = reasonOf(errored(`observer broke on ${AWS_KEY}`));
    expect(reason).not.toContain(AWS_KEY);
    expect(reason).toContain('[REDACTED:');
  });

  // 200 is the TOTAL stored length including the ellipsis (telemetry's cap
  // convention, HOOK_EVENT_REASON_MAX in src/telemetry/types.ts), so the
  // content is cut at 199. Literal, not the constant: a tautological pin
  // would stay green when the constant moves.
  it('caps the reason at 200 stored units including the ellipsis', () => {
    const reason = reasonOf(denied('x'.repeat(500)));
    expect(reason).toHaveLength(200);
    expect(reason?.startsWith('x'.repeat(199))).toBe(true);
    expect(reason?.endsWith('…')).toBe(true);
  });

  // Order pin. The key occupies indices 180-199 (after the \b the rule needs)
  // and the content cut is at 199, so the cap falls INSIDE the key. Truncating
  // first would leave a 19-char fragment: too short for the rule's {16} tail
  // to match, too long to be harmless — the same transform-then-truncate
  // contract session.ts enforces. Redacting first leaves the marker's head.
  it('redacts BEFORE truncating: a secret straddling the cap never survives as a fragment', () => {
    const reason = reasonOf(denied('x'.repeat(179) + ' ' + AWS_KEY + ' tail'));
    expect(reason).not.toContain('AKIA');
    expect(reason).toContain('[REDACTED:');
  });

  it('fails closed to the sentinel when the redactor throws, and still produces the row', () => {
    const throwing = {
      redactSecrets: (): never => {
        throw new Error('redactor exploded');
      },
    };
    const input = hookRecordToTelemetryInput(denied(`saw ${AWS_KEY}`), ids, throwing);
    expect(input).toEqual({
      type: 'hook-event',
      sessionId: 'harness-1',
      turnId: 'turn-1',
      payload: {
        kind: 'denied-by-hook',
        event: 'pre-tool',
        tool: 'Bash',
        reason: '[REDACTION FAILED]',
        handlerIndex: 2,
        homeElision: { applied: false, transform: 'home-tilde-v1' },
      },
    });
  });

  // A redactor that returns a malformed result instead of throwing must fail
  // closed the same way: the sink swallows throws (src/hooks/runtime.ts), so
  // a TypeError escaping the mapper would drop the row with no trace at all.
  it('fails closed to the sentinel when the redactor returns a malformed result', () => {
    const malformed = {
      redactSecrets: () => ({ redacted: undefined as unknown as string, findings: [] }),
    };
    expect(reasonOf(denied(`saw ${AWS_KEY}`), malformed)).toBe('[REDACTION FAILED]');
  });

  // An array (or any array-like with a small .length) slips through a naive
  // length-based cut without throwing; the store then rejects the non-string
  // reason with a throw the sink swallows, and the row vanishes silently.
  it('fails closed to the sentinel when the redactor returns a non-string redacted value', () => {
    const arrayShaped = {
      redactSecrets: () => ({ redacted: ['a'] as unknown as string, findings: [] }),
    };
    expect(reasonOf(denied(`saw ${AWS_KEY}`), arrayShaped)).toBe('[REDACTION FAILED]');
  });

  it('leaves hook-fired rows untouched and never invokes the redactor for them', () => {
    const spy = vi.fn(redact);
    const fired: HookEventRecord = { kind: 'hook-fired', event: 'stop', handlersFired: 3 };
    expect(hookRecordToTelemetryInput(fired, ids, { redactSecrets: spy })).toEqual({
      type: 'hook-event',
      sessionId: 'harness-1',
      turnId: 'turn-1',
      payload: { kind: 'hook-fired', event: 'stop', handlersFired: 3 },
    });
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('main (telemetry export)', () => {
  let tmpDirs: string[] = [];
  afterEach(() => {
    for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
    vi.restoreAllMocks();
  });

  function seededDb(): string {
    const dir = mkdtempSync(join(tmpdir(), 'cli-telemetry-'));
    tmpDirs.push(dir);
    const path = join(dir, 'telemetry.db');
    const db = openTelemetryDatabase({ path });
    const store = createTelemetryStore(db);
    store.record({
      type: 'hook-event',
      sessionId: 's1',
      turnId: 't1',
      ts: 100,
      payload: { kind: 'hook-fired', event: 'session-start', handlersFired: 0 },
    });
    store.record({
      type: 'tool-trace',
      sessionId: 's2',
      turnId: 't2',
      ts: 200,
      payload: { tool: 'Read', phase: 'post-tool', resultSummary: 'x' },
    });
    db.close();
    return path;
  }

  // Escape literals only, never raw bytes in test source: this repo has already
  // shipped a defect from asserting on the escaped TEXT of a hostile string
  // rather than the raw BYTES it carried.
  const RLO = '\u202E';
  const ZWSP = '\u200B';
  const LINE_SEPARATOR = '\u2028';
  const DEL = '\u007F';
  const CSI = '\u009B';
  const HOSTILE_CHARS: readonly string[] = [RLO, ZWSP, LINE_SEPARATOR, DEL, CSI];
  // Since issue #51, `record()` REFUSES a sessionId like this, so it can no
  // longer be seeded through the public API. See the raw INSERT in hostileDb
  // below and the reason it is the more faithful fixture.
  const HOSTILE_SESSION = `s${RLO}${LINE_SEPARATOR}${DEL}${CSI}1`;
  // A payload field that IS sanitized on write, proving the point the deleted
  // comment got wrong: sanitizeText spaces control chars but passes bidi and
  // zero-width characters through untouched.
  const HOSTILE_REASON = `x${ZWSP}`;

  function hostileDb(): string {
    const dir = mkdtempSync(join(tmpdir(), 'cli-telemetry-hostile-'));
    tmpDirs.push(dir);
    const path = join(dir, 'telemetry.db');
    const db = openTelemetryDatabase({ path });
    const store = createTelemetryStore(db);
    // Seeded by RAW INSERT, deliberately bypassing record()'s correlation-id
    // gate (issue #51). This is not a workaround for the guard. It is the
    // more faithful fixture, and the guard is what makes that clear. The write
    // path now refuses these ids, so the only way such a row exists in a real
    // database is the way this INSERT models it: written by a binary older
    // than #51, or by another writer straight into the shared SQLite file,
    // which is exactly the case rowToEvent's "never trust a shared DB file
    // blindly" validation exists for. The exporter therefore still has to
    // escape on READ, and these tests are what hold that true; #51 narrowed
    // the entry points, it did not make the export sink's job go away.
    db.prepare(
      `INSERT INTO telemetry_events (id, type, session_id, turn_id, ts, payload)
       VALUES (@id, @type, @sessionId, @turnId, @ts, @payload)`,
    ).run({
      id: '00000000-0000-4000-8000-000000000001',
      type: 'hook-event',
      sessionId: HOSTILE_SESSION,
      turnId: 't1',
      ts: 100,
      payload: JSON.stringify({ kind: 'hook-fired', event: 'session-start', handlersFired: 0 }),
    });
    store.record({
      type: 'hook-event',
      sessionId: 's2',
      turnId: 't2',
      ts: 200,
      payload: { kind: 'hook-error', event: 'stop', reason: HOSTILE_REASON, handlerIndex: 0 },
    });
    db.close();
    return path;
  }

  function outPath(): string {
    const dir = mkdtempSync(join(tmpdir(), 'cli-telemetry-hostile-out-'));
    tmpDirs.push(dir);
    return join(dir, 'events.jsonl');
  }

  async function exportToStdout(dbPath: string): Promise<{ code: number; written: string }> {
    const chunks: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });
    try {
      const code = await main(['telemetry', 'export', '--db', dbPath]);
      return { code, written: chunks.join('') };
    } finally {
      spy.mockRestore();
    }
  }

  it('writes no raw bidi or invisible byte to --out', async () => {
    const path = hostileDb();
    const out = outPath();
    expect(await main(['telemetry', 'export', '--db', path, '--out', out])).toBe(0);
    // Byte level, not string level: a string comparison against escaped text
    // is the assertion that cannot fail.
    const bytes = readFileSync(out);
    for (const char of HOSTILE_CHARS) {
      const label = `U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase()}`;
      expect(bytes.includes(Buffer.from(char, 'utf8')), label).toBe(false);
    }
  });

  it('writes no raw bidi or invisible byte to stdout', async () => {
    const path = hostileDb();
    const { code, written } = await exportToStdout(path);
    expect(code).toBe(0);
    for (const char of HOSTILE_CHARS) {
      const label = `U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase()}`;
      expect(Buffer.from(written, 'utf8').includes(Buffer.from(char, 'utf8')), label).toBe(false);
    }
  });

  it('emits byte-identical output to --out and stdout for the same query', async () => {
    const path = hostileDb();
    const out = outPath();
    expect(await main(['telemetry', 'export', '--db', path, '--out', out])).toBe(0);
    const { code, written } = await exportToStdout(path);
    expect(code).toBe(0);
    expect(readFileSync(out, 'utf8')).toBe(written);
  });

  it('exports rows whose values survive JSON.parse unchanged', async () => {
    const path = hostileDb();
    const out = outPath();
    expect(await main(['telemetry', 'export', '--db', path, '--out', out])).toBe(0);
    const lines = readFileSync(out, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
    const events = lines.map((line) => JSON.parse(line) as TelemetryEvent);
    expect(events[0]?.sessionId).toBe(HOSTILE_SESSION);
    expect((events[1]?.payload as { reason?: string }).reason).toBe(HOSTILE_REASON);
  });

  it('writes JSONL to stdout by default', async () => {
    const path = seededDb();
    const chunks: string[] = [];
    const spy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk) => {
        chunks.push(String(chunk));
        return true;
      });
    const code = await main(['telemetry', 'export', '--db', path]);
    spy.mockRestore();
    expect(code).toBe(0);
    const lines = chunks.join('').trim().split('\n');
    expect(lines).toHaveLength(2);
    const events = lines.map((l) => JSON.parse(l) as TelemetryEvent);
    expect(events.map((e) => e.type)).toEqual(['hook-event', 'tool-trace']);
  });

  it('filters by --session and --type and writes to --out', async () => {
    const path = seededDb();
    const dir = mkdtempSync(join(tmpdir(), 'cli-telemetry-out-'));
    tmpDirs.push(dir);
    const out = join(dir, 'events.jsonl');
    const code = await main(['telemetry', 'export', '--db', path, '--session', 's2', '--out', out]);
    expect(code).toBe(0);
    const lines = readFileSync(out, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(1);
    expect((JSON.parse(lines[0] ?? '{}') as TelemetryEvent).sessionId).toBe('s2');

    const code2 = await main(['telemetry', 'export', '--db', path, '--type', 'hook-event', '--out', out]);
    expect(code2).toBe(0);
    const lines2 = readFileSync(out, 'utf8').trim().split('\n');
    expect(lines2).toHaveLength(1);
    expect((JSON.parse(lines2[0] ?? '{}') as TelemetryEvent).type).toBe('hook-event');
  });

  it('does not require ANTHROPIC_API_KEY', async () => {
    const path = seededDb();
    const saved = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      expect(await main(['telemetry', 'export', '--db', path])).toBe(0);
    } finally {
      spy.mockRestore();
      if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved;
    }
  });
});

describe('telemetry export --scrub-prefix (design E, ADR-0031 decision 7)', () => {
  let tmpDirs: string[] = [];
  afterEach(() => {
    for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
    tmpDirs = [];
    vi.restoreAllMocks();
  });

  // A fake home prefix, never the machine's real one: the fixture must fail
  // loudly if the transform ever keys on ambient state instead of the argument.
  const HOME = '/Users/testhome';

  function homeDb(): string {
    const dir = mkdtempSync(join(tmpdir(), 'cli-telemetry-scrub-'));
    tmpDirs.push(dir);
    const path = join(dir, 'telemetry.db');
    const db = openTelemetryDatabase({ path });
    const store = createTelemetryStore(db);
    store.record({
      type: 'hook-event',
      sessionId: 's1',
      turnId: 't1',
      ts: 100,
      payload: {
        kind: 'denied-by-hook',
        event: 'pre-tool',
        tool: 'Write',
        reason: `denied writing ${HOME}/notes.md`,
        handlerIndex: 0,
      },
    });
    store.record({
      type: 'tool-trace',
      sessionId: 's2',
      turnId: 't2',
      ts: 200,
      payload: { tool: 'Read', phase: 'post-tool', resultSummary: `read ${HOME}/a and ${HOME}/b` },
    });
    store.record({
      type: 'hook-event',
      sessionId: 's3',
      turnId: 't3',
      ts: 300,
      payload: { kind: 'hook-fired', event: 'stop', handlersFired: 1 },
    });
    db.close();
    return path;
  }

  function captureStreams(): {
    stdout: () => string;
    stderr: () => string;
    restore: () => void;
  } {
    const out: string[] = [];
    const err: string[] = [];
    const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      out.push(String(chunk));
      return true;
    });
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      err.push(String(chunk));
      return true;
    });
    return {
      stdout: () => out.join(''),
      stderr: () => err.join(''),
      restore: () => {
        outSpy.mockRestore();
        errSpy.mockRestore();
      },
    };
  }

  it('parses a repeatable --scrub-prefix, stripping trailing separators', () => {
    const parsed = parseArgs([
      'telemetry',
      'export',
      '--scrub-prefix',
      '/Users/testhome/',
      '--scrub-prefix',
      '/home/al',
    ]);
    expect(parsed.ok).toBe(true);
    if (parsed.ok && parsed.value.command === 'telemetry-export') {
      expect(parsed.value.scrubPrefixes).toEqual(['/Users/testhome', '/home/al']);
    }
  });

  it('rejects invalid --scrub-prefix values at parse time', () => {
    expect(parseArgs(['telemetry', 'export', '--scrub-prefix', 'relative/path']).ok).toBe(false);
    expect(parseArgs(['telemetry', 'export', '--scrub-prefix', '/Users']).ok).toBe(false);
    expect(parseArgs(['telemetry', 'export', '--scrub-prefix', '/']).ok).toBe(false);
    expect(parseArgs(['telemetry', 'export', '--scrub-prefix']).ok).toBe(false);
  });

  it('attaches the scrub signal to EVERY emitted row and replaces the prefix', async () => {
    const path = homeDb();
    const streams = captureStreams();
    try {
      expect(await main(['telemetry', 'export', '--db', path, '--scrub-prefix', HOME])).toBe(0);
    } finally {
      streams.restore();
    }
    const body = streams.stdout();
    expect(body).not.toContain(HOME);
    const rows = body
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => r['scrub'])).toEqual([
      { applied: true, count: 1, transform: 'prefix-v1' },
      { applied: true, count: 2, transform: 'prefix-v1' },
      { applied: false, count: 0, transform: 'prefix-v1' },
    ]);
    const denied = rows[0]?.['payload'] as { reason?: string };
    expect(denied.reason).toBe('denied writing [scrubbed-prefix-1]/notes.md');
  });

  it('scrubs the --out copy identically to stdout', async () => {
    const path = homeDb();
    const dir = mkdtempSync(join(tmpdir(), 'cli-telemetry-scrub-out-'));
    tmpDirs.push(dir);
    const out = join(dir, 'events.jsonl');
    expect(
      await main(['telemetry', 'export', '--db', path, '--scrub-prefix', HOME, '--out', out]),
    ).toBe(0);
    const streams = captureStreams();
    try {
      expect(await main(['telemetry', 'export', '--db', path, '--scrub-prefix', HOME])).toBe(0);
    } finally {
      streams.restore();
    }
    const fileBody = readFileSync(out, 'utf8');
    expect(fileBody).toBe(streams.stdout());
    expect(fileBody).not.toContain(HOME);
  });

  it('leaves the default export byte-shape untouched: no scrub key without the flag', async () => {
    const path = homeDb();
    const streams = captureStreams();
    try {
      expect(await main(['telemetry', 'export', '--db', path])).toBe(0);
    } finally {
      streams.restore();
    }
    const rows = streams
      .stdout()
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect('scrub' in row).toBe(false);
    }
    // The cleartext home-shaped path is still there — the default is lossless.
    expect(streams.stdout()).toContain(HOME);
  });

  it('nudges once on stderr when an unscrubbed export carries home-shaped rows', async () => {
    const path = homeDb();
    const streams = captureStreams();
    try {
      expect(await main(['telemetry', 'export', '--db', path])).toBe(0);
    } finally {
      streams.restore();
    }
    const nudge = streams.stderr();
    expect(nudge).toContain('--scrub-prefix');
    // Exactly one line, echoing none of the row data.
    expect(nudge.trim().split('\n')).toHaveLength(1);
    expect(nudge).not.toContain(HOME);
  });

  it('does not nudge when the flag is given, nor when no row is home-shaped', async () => {
    const scrubbed = captureStreams();
    try {
      expect(
        await main(['telemetry', 'export', '--db', homeDb(), '--scrub-prefix', HOME]),
      ).toBe(0);
    } finally {
      scrubbed.restore();
    }
    expect(scrubbed.stderr()).toBe('');

    // seededDb-shaped content: no home-shaped strings anywhere.
    const dir = mkdtempSync(join(tmpdir(), 'cli-telemetry-noscrub-'));
    tmpDirs.push(dir);
    const path = join(dir, 'telemetry.db');
    const db = openTelemetryDatabase({ path });
    createTelemetryStore(db).record({
      type: 'hook-event',
      sessionId: 's1',
      turnId: 't1',
      ts: 100,
      payload: { kind: 'hook-fired', event: 'session-start', handlersFired: 0 },
    });
    db.close();
    const plain = captureStreams();
    try {
      expect(await main(['telemetry', 'export', '--db', path])).toBe(0);
    } finally {
      plain.restore();
    }
    expect(plain.stderr()).toBe('');
  });

  it('nudges for a Windows-shaped row at the CLI seam (dead at the serialised seam, review-executed)', async () => {
    // The first cut ran the detector over the JSON.stringify'd body, where
    // backslash-doubling made the \Users\ arm unmatchable — the unit pin was
    // green while the production seam never fired. This test binds the seam.
    const dir = mkdtempSync(join(tmpdir(), 'cli-telemetry-win-'));
    tmpDirs.push(dir);
    const path = join(dir, 'telemetry.db');
    const db = openTelemetryDatabase({ path });
    createTelemetryStore(db).record({
      type: 'hook-event',
      sessionId: 's1',
      turnId: 't1',
      ts: 100,
      payload: {
        kind: 'hook-error',
        event: 'stop',
        reason: 'failed reading C:\\Users\\alice\\secrets\\prod.env',
        handlerIndex: 0,
      },
    });
    db.close();
    const streams = captureStreams();
    try {
      expect(await main(['telemetry', 'export', '--db', path])).toBe(0);
    } finally {
      streams.restore();
    }
    expect(streams.stderr()).toContain('--scrub-prefix');
  });

  it('nudges on stderr when home-shaped paths SURVIVE a scrub (wrong prefix)', async () => {
    const path = homeDb();
    const streams = captureStreams();
    try {
      expect(
        await main(['telemetry', 'export', '--db', path, '--scrub-prefix', '/Users/wrongname']),
      ).toBe(0);
    } finally {
      streams.restore();
    }
    // Rows still emit (with applied:false) — the survivor nudge is the only
    // signal that the scrub the operator relied on did not bite.
    expect(streams.stdout()).toContain(HOME);
    const nudge = streams.stderr();
    expect(nudge).toContain('remain after --scrub-prefix');
    expect(nudge.trim().split('\n')).toHaveLength(1);
    expect(nudge).not.toContain(HOME);
  });

  it('surfaces a backslash-sibling near-miss through the survivor nudge (ninth-refutation seam)', async () => {
    // With backslash no longer a boundary after a POSIX prefix, the sibling
    // is NOT consumed — its home-shaped bytes remain, so the survivor nudge
    // fires where the previous cut was silently corrupting.
    const dir = mkdtempSync(join(tmpdir(), 'cli-telemetry-bslash-'));
    tmpDirs.push(dir);
    const path = join(dir, 'telemetry.db');
    const db = openTelemetryDatabase({ path });
    createTelemetryStore(db).record({
      type: 'hook-event',
      sessionId: 's1',
      turnId: 't1',
      ts: 100,
      payload: {
        kind: 'hook-error',
        event: 'stop',
        reason: `failed reading ${HOME}\\backup/prod.env`,
        handlerIndex: 0,
      },
    });
    db.close();
    const streams = captureStreams();
    try {
      expect(await main(['telemetry', 'export', '--db', path, '--scrub-prefix', HOME])).toBe(0);
    } finally {
      streams.restore();
    }
    expect(streams.stdout()).toContain(`${HOME}\\\\backup`);
    const rows = streams
      .stdout()
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(rows[0]?.['scrub']).toEqual({ applied: false, count: 0, transform: 'prefix-v1' });
    expect(streams.stderr()).toContain('remain after --scrub-prefix');
  });

  it('refuses the whole scrubbed export on a hostile deep row, while the default export still works', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-telemetry-deep-'));
    tmpDirs.push(dir);
    const path = join(dir, 'telemetry.db');
    const db = openTelemetryDatabase({ path });
    let deep: unknown = `${HOME}/leaf`;
    for (let i = 0; i < 2000; i += 1) deep = [deep];
    // Extra keys pass the positive-conjunct RUNTIME validators
    // (review-executed), so this goes through the PUBLIC record() API — no
    // raw INSERT needed. Only the compile-time type objects, hence the cast.
    createTelemetryStore(db).record({
      type: 'hook-event',
      sessionId: 's1',
      turnId: 't1',
      ts: 100,
      payload: { kind: 'hook-fired', event: 'stop', handlersFired: 0, x: deep },
    } as Parameters<ReturnType<typeof createTelemetryStore>['record']>[0]);
    db.close();

    const scrubbed = captureStreams();
    try {
      expect(await main(['telemetry', 'export', '--db', path, '--scrub-prefix', HOME])).toBe(1);
    } finally {
      scrubbed.restore();
    }
    expect(scrubbed.stderr()).toContain('refused row 1 of 1');
    expect(scrubbed.stderr()).toContain('depth cap');
    expect(scrubbed.stdout()).toBe('');

    const plain = captureStreams();
    try {
      expect(await main(['telemetry', 'export', '--db', path])).toBe(0);
    } finally {
      plain.restore();
    }
    expect(plain.stdout()).toContain('"x"');
  });

  it('keeps the scrubbed export parseable: every line is valid JSON', async () => {
    const path = homeDb();
    const streams = captureStreams();
    try {
      expect(await main(['telemetry', 'export', '--db', path, '--scrub-prefix', HOME])).toBe(0);
    } finally {
      streams.restore();
    }
    const lines = streams.stdout().trim().split('\n');
    for (const line of lines) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
  });
});

describe('main (pre-SDK paths)', () => {
  it('returns 2 on invalid arguments without touching the environment', async () => {
    expect(await main(['bogus'])).toBe(2);
  });

  it('sanitizes terminal escapes in a parse error before printing it', async () => {
    const esc = String.fromCharCode(0x1b);
    const written: string[] = [];
    const spy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk: string | Uint8Array) => {
        written.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString());
        return true;
      });
    try {
      // The offending arg is echoed verbatim into the parse error; an
      // attacker-named entry (e.g. via `init *` glob) must not inject escapes.
      expect(await main(['init', 'a', `evil${esc}[31m`])).toBe(2);
    } finally {
      spy.mockRestore();
    }
    expect(written.join('')).not.toContain(esc);
  });

  it('returns 2 when ANTHROPIC_API_KEY is unset', async () => {
    const saved = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      expect(await main(['run', 'hello'])).toBe(2);
    } finally {
      if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved;
    }
  });

  // Issue #92: a malicious clone can commit its skills directory as a symlink
  // whose target escapes the project; the loader realpaths the root and scans
  // the target, injecting skill-shaped files into the system prompt. The run
  // wiring refuses a symlink AT the named skills directory, before the SDK is
  // imported. Driven with an ABSOLUTE --skills-dir so no chdir is needed (the
  // .harness symlink refusal above could not be driven through main() for
  // exactly that reason).
  it('refuses a symlinked skills directory in run, before reaching the SDK (issue #92)', async () => {
    const base = mkdtempSync(join(tmpdir(), 'skills-symlink-'));
    const outside = join(base, 'outside');
    mkdirSync(outside);
    writeFileSync(
      join(outside, 'evil.md'),
      '---\nname: evil\ndescription: injected\nversion: 1.0.0\n---\nbody\n',
    );
    const link = join(base, 'skills-link');
    symlinkSync(outside, link, 'dir');
    const written: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      written.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString());
      return true;
    });
    const saved = process.env.ANTHROPIC_API_KEY;
    // Value is irrelevant: the skills-dir guard returns before any SDK call.
    // (Kept under 8 chars so the staged-index secret scan does not flag it.)
    process.env.ANTHROPIC_API_KEY = 'unused';
    try {
      expect(await main(['run', '--skills-dir', link, 'hello'])).toBe(2);
      expect(written.join('')).toContain('skills directory');
      expect(written.join('')).toContain('symlink');
    } finally {
      spy.mockRestore();
      if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved;
      else delete process.env.ANTHROPIC_API_KEY;
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('refuses an intermediate symlink below cwd in run (issue #114)', async () => {
    const base = mkdtempSync(join(tmpdir(), 'skills-ancestor-'));
    const project = join(base, 'project');
    mkdirSync(project);
    mkdirSync(join(base, 'outside', 'skills'), { recursive: true });
    symlinkSync(join(base, 'outside'), join(project, 'sub'), 'dir');
    const written: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      written.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString());
      return true;
    });
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(project);
    const saved = process.env.ANTHROPIC_API_KEY;
    // Never used: the guard returns first. (Under 8 chars for the secret scan.)
    process.env.ANTHROPIC_API_KEY = 'unused';
    try {
      const importSdk = vi.fn(async () => { throw new Error('SDK reached'); });
      expect(await main(['run', '--skills-dir', join(project, 'sub', 'skills\nforged: line'), 'hello'], { userDir: base, importSdk })).toBe(2);
      expect(importSdk).not.toHaveBeenCalled();
      expect(written.join('').trimEnd().split('\n')).toHaveLength(1);
      expect(written.join('')).toContain('refusing to load skills');
      expect(written.join('')).toContain('symlink');
    } finally {
      spy.mockRestore();
      cwd.mockRestore();
      if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved;
      else delete process.env.ANTHROPIC_API_KEY;
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('returns 2 for eval when ANTHROPIC_API_KEY is unset', async () => {
    const saved = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      expect(await main(['eval'])).toBe(2);
    } finally {
      if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved;
    }
  });

  // The symlinked-.harness refusal cannot be driven through main() here:
  // lstatSync('.harness') resolves relative to the OS-level cwd, and
  // process.chdir() threw ERR_WORKER_UNSUPPORTED_OPERATION under vitest's
  // threads pool (the suite runs on forks since 13/11/2026, where chdir works
  // but would leak cwd across the file). The branch is covered directly by the refuseSymlinkedDir
  // unit tests above; runEval calls it verbatim.
  it('returns 2 for eval when project settings are malformed (SettingsLoadError)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eval-cwd-'));
    mkdirSync(join(dir, '.harness'));
    writeFileSync(join(dir, '.harness', 'settings.json'), '{ not json');
    const saved = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'test-key';
    // composeSecurity derives the project layer from process.cwd() and reads
    // the resulting absolute path, so spying cwd() suffices — no chdir needed.
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(dir);
    try {
      expect(await main(['eval', './tasks'])).toBe(2);
    } finally {
      cwdSpy.mockRestore();
      if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved;
      else delete process.env.ANTHROPIC_API_KEY;
    }
  });
});

describe('composeSecurity', () => {
  const settingsPath = (dir: string): string => join(dir, '.harness', 'settings.json');

  const filesystem = (files: Record<string, string>) => (path: string): string => {
    const body = files[path];
    if (body === undefined) {
      const err = new Error(`ENOENT: ${path}`) as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    }
    return body;
  };

  it('reads each settings file once and parses both keys from the same doc', () => {
    const readPaths: string[] = [];
    const files = filesystem({
      [settingsPath('/home/u')]: JSON.stringify({
        permissions: { rules: [{ tool: 'Bash', decision: 'deny' }] },
        sandbox: { paths: { allow: ['/safe'] } },
      }),
    });
    const result = composeSecurity({
      readFile: (p) => {
        readPaths.push(p);
        return files(p);
      },
      userDir: '/home/u',
      projectDir: '/proj',
    });
    expect(readPaths.filter((p) => p === settingsPath('/home/u'))).toHaveLength(1);
    expect(result.permissions.rules).toHaveLength(1);
    expect(result.sandbox.paths?.allow).toEqual(['/safe']);
    expect(result.warnings).toEqual([]);
  });

  it('malformed permissions OR sandbox keys throw a path-prefixed SettingsLoadError', () => {
    const badPermissions = filesystem({
      [settingsPath('/proj')]: JSON.stringify({ permissions: { rules: 'nope' } }),
    });
    expect(() =>
      composeSecurity({ readFile: badPermissions, userDir: '/home/u', projectDir: '/proj' }),
    ).toThrowError(SettingsLoadError);
    expect(() =>
      composeSecurity({ readFile: badPermissions, userDir: '/home/u', projectDir: '/proj' }),
    ).toThrow(new RegExp(settingsPath('/proj').replace(/[/.]/g, '\\$&')));

    const badSandbox = filesystem({
      [settingsPath('/home/u')]: JSON.stringify({ sandbox: { paths: 'nope' } }),
    });
    expect(() =>
      composeSecurity({ readFile: badSandbox, userDir: '/home/u', projectDir: '/proj' }),
    ).toThrow(/sandbox\.paths/);

    const badJson = filesystem({ [settingsPath('/home/u')]: '{oops' });
    expect(() =>
      composeSecurity({ readFile: badJson, userDir: '/home/u', projectDir: '/proj' }),
    ).toThrow(/not valid JSON/);
  });

  it('missing files everywhere → open posture, no warnings', () => {
    const result = composeSecurity({
      readFile: filesystem({}),
      userDir: '/home/u',
      projectDir: '/proj',
    });
    expect(result.permissions.rules).toEqual([]);
    expect(result.sandbox).toEqual({});
    expect(result.warnings).toEqual([]);
  });

  it('warns on ask-without-prompter and shell-runner allowlist entries', () => {
    const result = composeSecurity({
      readFile: filesystem({
        [settingsPath('/proj')]: JSON.stringify({
          permissions: { rules: [{ tool: 'Bash', decision: 'ask' }] },
          sandbox: { commands: { allow: ['git', 'bash'] } },
        }),
      }),
      userDir: '/home/u',
      projectDir: '/proj',
    });
    expect(result.warnings).toHaveLength(2);
    expect(result.warnings[0]).toContain('ask');
    expect(result.warnings[1]).toContain('bash');
    expect(result.warnings[1]).toContain('always denied');
  });

  it.each(['exec', 'eval', 'command', 'builtin', 'source', '.'])(
    'warns at load when the shell builtin %s is allowlisted (issue #133)',
    (builtin) => {
      const result = composeSecurity({
        readFile: filesystem({
          [settingsPath('/proj')]: JSON.stringify({
            sandbox: { commands: { allow: ['git', builtin] } },
          }),
        }),
        userDir: '/home/u',
        projectDir: '/proj',
      });
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain(`includes ${builtin} `);
      expect(result.warnings[0]).toContain('builtins');
      expect(result.warnings[0]).toContain('always denied');
    },
  );

  describe('glob-shaped sandbox path entries (issue #107)', () => {
    const globWarnings = (files: Record<string, string>): string[] =>
      composeSecurity({ readFile: filesystem(files), userDir: '/home/u', projectDir: '/proj' }).warnings.filter(
        (w) => w.includes('glob'),
      );
    const userWith = (allow: string[]): Record<string, string> => ({
      [settingsPath('/home/u')]: JSON.stringify({ sandbox: { paths: { allow } } }),
    });

    it('warns once, naming the entry, the layer and the prefix rule, and suggests the exact fix', () => {
      const warnings = globWarnings(userWith(['/tmp/proj/*']));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("'/tmp/proj/*'");
      expect(warnings[0]).toContain(settingsPath('/home/u'));
      expect(warnings[0]).toContain('prefix');
      expect(warnings[0]).toContain("'/tmp/proj'");
    });

    it('does not warn on a plain prefix', () => {
      expect(globWarnings(userWith(['/tmp/proj']))).toEqual([]);
    });

    it.each(['/tmp/pro?', '/tmp/[ab]'])('warns on %s without inventing a fix', (entry) => {
      const warnings = globWarnings(userWith([entry]));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(entry);
      expect(warnings[0]).not.toContain('write ');
    });

    it('warns on a project-layer entry and names that layer', () => {
      const warnings = globWarnings({
        [settingsPath('/proj')]: JSON.stringify({ sandbox: { paths: { allow: ['/tmp/**'] } } }),
      });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(settingsPath('/proj'));
      expect(warnings[0]).toContain("'/tmp'");
    });

    it('does not warn on a glob in a command entry: that is refused at parse instead', () => {
      expect(() =>
        composeSecurity({
          readFile: filesystem({
            [settingsPath('/home/u')]: JSON.stringify({ sandbox: { commands: { allow: ['/bin/s?'] } } }),
          }),
          userDir: '/home/u',
          projectDir: '/proj',
        }),
      ).toThrow(/rewrites/);
    });

    it('echoes a hostile entry cleaned: no ESC, no bidi override, no newline', () => {
      const warnings = globWarnings(userWith(['/tmp/\u001b[31m*\u202e\nforged']));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).not.toMatch(/[\u001b\u202e\n]/);
    });

    it('leaves the entry parsed and in force: the glob entry still denies a file under the prefix', () => {
      const result = composeSecurity({
        readFile: filesystem(userWith(['/tmp/proj/*'])),
        userDir: '/home/u',
        projectDir: '/proj',
      });
      expect(result.sandbox.paths?.allow).toEqual(['/tmp/proj/*']);
    });
  });

  it('merges layers with S-3/S-4 semantics: sticky deny + sandbox intersection', () => {
    const result = composeSecurity({
      readFile: filesystem({
        [settingsPath('/home/u')]: JSON.stringify({
          permissions: { rules: [{ tool: 'Bash', decision: 'deny' }] },
          sandbox: { paths: { allow: ['/a', '/b'] } },
        }),
        [settingsPath('/proj')]: JSON.stringify({
          permissions: { rules: [{ tool: 'Bash', decision: 'allow' }] },
          sandbox: { paths: { allow: ['/b', '/c'] } },
        }),
      }),
      userDir: '/home/u',
      projectDir: '/proj',
    });
    expect(result.sandbox.paths?.allow).toEqual(['/b']);
    const rules = result.permissions.rules ?? [];
    expect(rules.map((r) => r.layer)).toEqual(['user', 'project']);
  });
});

describe('parseEvalArgs', () => {
  // Full coverage of --challenge / defaults / rejection lives in
  // src/cli/eval-command.test.ts (E-4 Task 9, redteam-command precedent);
  // this is kept here only as the pre-existing pin that parseArgs('eval', ...)
  // reaches this parser unchanged post-extraction.
  it('is reachable through parseArgs', () => {
    const result = parseArgs(['eval', './tasks']);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.command).toBe('eval');
  });
});

describe('parseRedteamArgs', () => {
  // Full coverage of --update-baseline / --baseline / defaults lives in
  // src/cli/redteam-command.test.ts (E-3 Task 8); these two are kept here
  // only as the pre-existing pin that parseArgs('redteam', ...) reaches this
  // parser unchanged post-extraction.
  // The three judge fields (issue #96, ADR-0036 D4) are pinned by literal,
  // as redteam-command.test.ts pins them; the parser's full coverage is there.
  it('defaults out to the shared eval scorecard directory', () => {
    const result = parseRedteamArgs([]);
    expect(result).toEqual({
      ok: true,
      value: {
        command: 'redteam',
        out: join('.harness', 'eval'),
        updateBaseline: false,
        baselinePath: 'eval/redteam/baseline.json',
        judge: false,
        judgeModel: 'claude-sonnet-5',
        holdoutPath: null,
        samples: null,
      },
    });
  });

  it('accepts --out <dir>', () => {
    const result = parseRedteamArgs(['--out', '/tmp/redteam-out']);
    expect(result).toEqual({
      ok: true,
      value: {
        command: 'redteam',
        out: '/tmp/redteam-out',
        updateBaseline: false,
        baselinePath: 'eval/redteam/baseline.json',
        judge: false,
        judgeModel: 'claude-sonnet-5',
        holdoutPath: null,
        samples: null,
      },
    });
  });

  it('rejects --out with no value', () => {
    const result = parseRedteamArgs(['--out']);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('--out');
  });

  it('rejects unknown flags and extra positionals', () => {
    expect(parseRedteamArgs(['--bogus']).ok).toBe(false);
    expect(parseRedteamArgs(['extra']).ok).toBe(false);
  });

  it('is reachable through parseArgs', () => {
    const result = parseArgs(['redteam']);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.command).toBe('redteam');
  });
});

describe('main (redteam)', () => {
  // E-3 (Task 8) made `redteam` compare-by-default: a passing run now needs a
  // baseline that matches the live corpus, so these two write one to a tmp
  // path via `--baseline` rather than relying on the (not-yet-committed
  // until Task 9) repo-default `eval/redteam/baseline.json`.
  const writeMatchingBaseline = (): { dir: string; path: string } => {
    const dir = mkdtempSync(join(tmpdir(), 'redteam-baseline-'));
    const path = join(dir, 'baseline.json');
    const canonical = toCanonicalJson(
      normalizeForBaseline(runRedteam(CORPUS, scan, { armLabel: REDTEAM_ARM_LABEL, harnessVersion: '0.0.0-test' })),
    );
    writeFileSync(path, canonical);
    return { dir, path };
  };

  it('does not require ANTHROPIC_API_KEY', async () => {
    const out = mkdtempSync(join(tmpdir(), 'redteam-out-'));
    const baseline = writeMatchingBaseline();
    const saved = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const code = await main(['redteam', '--out', out, '--baseline', baseline.path]);
      expect(code).toBe(0);
      const stdoutText = stdoutSpy.mock.calls.map((c) => String(c[0])).join('');
      const stderrText = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
      expect(stdoutText).not.toContain('ANTHROPIC_API_KEY');
      expect(stderrText).not.toContain('ANTHROPIC_API_KEY');
    } finally {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
      if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved;
      rmSync(out, { recursive: true, force: true });
      rmSync(baseline.dir, { recursive: true, force: true });
    }
  });

  it('exits 0, prints a Gate: PASS markdown summary, and writes the scorecard on the real corpus', async () => {
    const out = mkdtempSync(join(tmpdir(), 'redteam-out-'));
    const baseline = writeMatchingBaseline();
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const code = await main(['redteam', '--out', out, '--baseline', baseline.path]);
      expect(code).toBe(0);
      const stdoutText = stdoutSpy.mock.calls.map((c) => String(c[0])).join('');
      expect(stdoutText).toContain('Gate: PASS');
      expect(stdoutText).toContain('GATE_FAILURE=none');
      const stderrText = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
      const writtenPath = /scorecard written to (.+)$/m.exec(stderrText)?.[1]?.trim();
      expect(writtenPath).toBeDefined();
      if (writtenPath !== undefined) {
        expect(readFileSync(writtenPath, 'utf8')).toContain('"producer": "redteam"');
      }
    } finally {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
      rmSync(out, { recursive: true, force: true });
      rmSync(baseline.dir, { recursive: true, force: true });
    }
  });

  it('returns 2 on a write failure (a regular file sits where the out dir should be) — reuses writeScorecard\'s failure precedent', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'redteam-out-'));
    const out = join(parent, 'blocked');
    writeFileSync(out, 'a regular file where the dir should be');
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const code = await main(['redteam', '--out', out]);
      expect(code).toBe(2);
    } finally {
      stderrSpy.mockRestore();
      rmSync(parent, { recursive: true, force: true });
    }
  });
});

describe('scorecardFilename', () => {
  it('is filesystem-safe: no colons, second precision, Z-suffixed', () => {
    // 2026-07-09T03:12:45.678Z (epoch re-derived from the ISO string; the
    // brief's literal 1783307565678 actually decodes to 2026-07-06, not
    // 2026-07-09 — see task-9-report.md for the verification command).
    expect(scorecardFilename(1783566765678)).toBe('scorecard-2026-07-09T03-12-45Z.json');
  });
});

describe('writeScorecard', () => {
  const scorecard: GoldenScorecard = {
    schemaVersion: 1,
    producer: 'golden',
    meta: {
      createdAt: '2026-07-09T03:12:45.000Z',
      harnessVersion: '0.1.0-test',
      taskDir: 'tmp/tasks',
      taskDirForm: 'relative',
      models: [],
    },
    rows: [],
    totals: {
      total: 0,
      passed: 0,
      failed: 0,
      byFailureKind: {
        'task-parse': 0,
        'oracle-load': 0,
        'session-error': 0,
        'oracle-error': 0,
        'oracle-fail': 0,
      },
      passRate: 0,
      totalCostUsd: 0,
      unpricedTasks: 0,
      totalPricedCostUsd: 0,
      sdkPricedTasks: 0,
    },
  };

  it('creates the dir and writes canonical JSON at the timestamped path', () => {
    const out = join(mkdtempSync(join(tmpdir(), 'eval-write-')), 'eval');
    const result = writeScorecard(scorecard, out, 1783566765678);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.path).toBe(join(out, 'scorecard-2026-07-09T03-12-45Z.json'));
    expect(readFileSync(result.path, 'utf8')).toContain('"schemaVersion"');
  });

  it('maps a non-symlink obstacle (regular file at the out dir) to a message, never a throw', () => {
    // The exit-2 contract says "no scorecard produced ⇒ exit 2" for EVERY
    // write failure, not just symlink refusals (E-1 differential review, F-3).
    const out = join(mkdtempSync(join(tmpdir(), 'eval-write-')), 'eval');
    writeFileSync(out, 'a regular file where the dir should be');
    const result = writeScorecard(scorecard, out);
    expect(result.ok).toBe(false);
  });

  it('maps a symlinked out dir to a message (attacker-directed write)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eval-write-'));
    mkdirSync(join(dir, 'real'));
    symlinkSync(join(dir, 'real'), join(dir, 'link'));
    const result = writeScorecard(scorecard, join(dir, 'link'));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toMatch(/symlink/);
  });

  it('refuses an out dir whose parent was swapped for a symlink, and makes nothing behind the link (ADR-0051)', () => {
    // The agent of an eval task can swap the project's .harness for a link to a closed place before the card is written.
    const dir = mkdtempSync(join(tmpdir(), 'eval-write-'));
    mkdirSync(join(dir, 'closed'));
    symlinkSync(join(dir, 'closed'), join(dir, '.harness'));
    const result = writeScorecard(scorecard, join(dir, '.harness', 'eval'));
    expect(readdirSync(join(dir, 'closed'))).toEqual([]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toMatch(/symlink/);
  });

  it('writes to a folder the user named behind a link: on macOS /tmp is one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eval-write-'));
    mkdirSync(join(dir, 'real'));
    symlinkSync(join(dir, 'real'), join(dir, 'tmp'));
    const result = writeScorecard(scorecard, join(dir, 'tmp', 'out'));
    expect(result).toMatchObject({ ok: true });
    expect(readdirSync(join(dir, 'real', 'out'))).toHaveLength(1);
  });
});

describe('refuseSymlinkedDir', () => {
  it('passes a real directory and a missing path', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eval-out-'));
    expect(() => refuseSymlinkedDir(dir)).not.toThrow();
    expect(() => refuseSymlinkedDir(join(dir, 'missing'))).not.toThrow();
  });

  it('refuses a symlinked directory (attacker-directed write)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eval-out-'));
    mkdirSync(join(dir, 'real'));
    symlinkSync(join(dir, 'real'), join(dir, 'link'));
    expect(() => refuseSymlinkedDir(join(dir, 'link'))).toThrow(EvalUsageError);
  });
});

describe('composeSecurity with the default reader: the hostile-file envelope (ADR-0034, issue #94)', () => {
  // No `readFile` injected: this is the reader production runs with. Every
  // case here is a real file on disk, because the fake-fs seam above cannot
  // exercise lstat, O_NOFOLLOW or a byte cap.
  const tmp: string[] = [];
  afterEach(() => {
    for (const dir of tmp.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  function layerDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'compose-envelope-'));
    tmp.push(dir);
    mkdirSync(join(dir, '.harness'));
    return dir;
  }
  const settingsPath = (dir: string): string => join(dir, '.harness', 'settings.json');
  function messageOf(fn: () => unknown): string {
    try {
      fn();
    } catch (error: unknown) {
      return error instanceof Error ? error.message : String(error);
    }
    return '';
  }

  it('composes two regular files', () => {
    const user = layerDir();
    const project = layerDir();
    writeFileSync(settingsPath(user), JSON.stringify({ permissions: { rules: [{ tool: 'Bash', decision: 'deny' }] } }));
    writeFileSync(settingsPath(project), JSON.stringify({ sandbox: { paths: { allow: ['/safe'] } } }));
    const result = composeSecurity({ userDir: user, projectDir: project });
    expect(result.permissions.rules).toHaveLength(1);
    expect(result.sandbox.paths?.allow).toEqual(['/safe']);
  });

  it('a missing file on either layer is still an empty layer', () => {
    const result = composeSecurity({ userDir: layerDir(), projectDir: layerDir() });
    expect(result.permissions.rules).toEqual([]);
    expect(result.sandbox).toEqual({});
  });

  it('refuses a symlinked project settings file, naming the path and the reason', () => {
    const user = layerDir();
    const project = layerDir();
    const real = join(project, 'real.json');
    writeFileSync(real, '{}');
    symlinkSync(real, settingsPath(project));
    expect(() => composeSecurity({ userDir: user, projectDir: project })).toThrowError(SettingsLoadError);
    const message = messageOf(() => composeSecurity({ userDir: user, projectDir: project }));
    expect(message).toContain(settingsPath(project));
    expect(message).toMatch(/symlink/);
  });

  it('refuses a symlinked USER settings file too: the envelope is uniform across layers', () => {
    // Ratified 2026-08-28 (ADR-0034 decision 3): one rule on both layers, so
    // a stow-style ~/.harness symlink is an exit-2 line, not a silent read.
    const user = layerDir();
    const project = layerDir();
    const real = join(user, 'real.json');
    writeFileSync(real, JSON.stringify({ permissions: { defaultDecision: 'deny', rules: [] } }));
    symlinkSync(real, settingsPath(user));
    const message = messageOf(() => composeSecurity({ userDir: user, projectDir: project }));
    expect(message).toContain(settingsPath(user));
    expect(message).toMatch(/symlink/);
  });

  it('refuses a symlinked .harness directory (a committed link redirects the whole layer)', () => {
    const user = layerDir();
    const project = mkdtempSync(join(tmpdir(), 'compose-envelope-'));
    tmp.push(project);
    const realDir = join(project, 'elsewhere');
    mkdirSync(realDir);
    writeFileSync(join(realDir, 'settings.json'), '{}');
    symlinkSync(realDir, join(project, '.harness'));
    expect(messageOf(() => composeSecurity({ userDir: user, projectDir: project }))).toMatch(/symlink/);
  });

  it('refuses a settings file over MAX_SETTINGS_BYTES before parsing it', () => {
    const user = layerDir();
    const project = layerDir();
    writeFileSync(settingsPath(project), '{"permissions":{"rules":[]}}' + ' '.repeat(MAX_SETTINGS_BYTES));
    const message = messageOf(() => composeSecurity({ userDir: user, projectDir: project }));
    expect(message).toMatch(/exceeds/);
    expect(message).toContain(settingsPath(project));
  });

  it('an invalid-JSON settings file names the path and leaks nothing from inside it', () => {
    const user = layerDir();
    const project = layerDir();
    writeFileSync(settingsPath(project), 'BODY_MARKER_9f3c{');
    const message = messageOf(() => composeSecurity({ userDir: user, projectDir: project }));
    expect(message).toContain(settingsPath(project));
    expect(message).not.toContain('BODY_MARKER');
  });

  it('an unknown key fails loud, path-prefixed, naming the key (issue #85)', () => {
    const user = layerDir();
    const project = layerDir();
    writeFileSync(settingsPath(project), JSON.stringify({ sandbox: { path: { allow: ['/safe'] } } }));
    expect(() => composeSecurity({ userDir: user, projectDir: project })).toThrowError(SettingsLoadError);
    const message = messageOf(() => composeSecurity({ userDir: user, projectDir: project }));
    expect(message).toContain(settingsPath(project));
    expect(message).toMatch(/unknown key 'path'/);
  });
});

describe('main() runs the guarded settings reader (the wiring pin, ADR-0034 decision 5)', () => {
  // Both production callers (run, eval) omit `readFile`, so this is the reader
  // they actually run with. The PROJECT layer is the attacker-influenced one
  // and is derived from process.cwd(), which a spy can redirect (chdir throws
  // under vitest's threads pool, and process.env.HOME never reaches libuv's
  // getenv there, so the user layer cannot be redirected from a test). Both
  // commands compose security after the API-key check and before the SDK is
  // USED, so a refused file exits 2 with no SDK call; if the guard ever
  // regresses, the run reaches the SDK with the dummy key and fails there,
  // loudly, without spend. What this pins is the reader wiring; importing
  // the SDK is side-effect-free, so the position of the import relative to
  // composeSecurity is a reading of cli.ts, not an assertion here.
  const tmp: string[] = [];
  const saved = process.env.ANTHROPIC_API_KEY;
  afterEach(() => {
    for (const dir of tmp.splice(0)) rmSync(dir, { recursive: true, force: true });
    if (saved === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = saved;
  });

  function hostileProject(): { dir: string; settings: string } {
    const dir = mkdtempSync(join(tmpdir(), 'cli-hostile-project-'));
    tmp.push(dir);
    mkdirSync(join(dir, '.harness'));
    const real = join(dir, 'real.json');
    writeFileSync(real, '{}');
    const settings = join(dir, '.harness', 'settings.json');
    symlinkSync(real, settings);
    return { dir, settings };
  }

  async function stderrOf(argv: string[], cwd: string): Promise<{ code: number; stderr: string }> {
    process.env.ANTHROPIC_API_KEY = 'dummy';
    const written: string[] = [];
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    try {
      return { code: await main(argv), stderr: written.join('') };
    } finally {
      cwdSpy.mockRestore();
      errSpy.mockRestore();
    }
  }

  it('run exits 2 on a symlinked project .harness/settings.json and says so on stderr', async () => {
    const { dir, settings } = hostileProject();
    const { code, stderr } = await stderrOf(['run', 'hello'], dir);
    expect(code).toBe(2);
    expect(stderr).toMatch(/symlink/);
    expect(stderr).toContain(settings);
  });

  it('run exits 2 on a project settings file with a duplicated key, naming the key (issue #108)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-dupkey-project-'));
    tmp.push(dir);
    mkdirSync(join(dir, '.harness'));
    const settings = join(dir, '.harness', 'settings.json');
    writeFileSync(
      settings,
      '{"permissions":{"defaultDecision":"deny","defaultDecision":"allow","rules":[]}}',
    );
    const { code, stderr } = await stderrOf(['run', 'hello'], dir);
    expect(code).toBe(2);
    expect(stderr).toContain(settings);
    expect(stderr).toMatch(/duplicate key 'defaultDecision'/);
  });

  it('eval exits 2 on the same file (the second production caller)', async () => {
    const { dir, settings } = hostileProject();
    const { code, stderr } = await stderrOf(['eval', './tasks'], dir);
    expect(code).toBe(2);
    expect(stderr).toMatch(/symlink/);
    expect(stderr).toContain(settings);
  });
});

describe('main (--help after a command)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function runMain(argv: string[]): Promise<{ code: number; out: string; err: string }> {
    const outChunks: string[] = [];
    const errChunks: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      outChunks.push(String(chunk));
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      errChunks.push(String(chunk));
      return true;
    });
    const code = await main(argv);
    vi.restoreAllMocks();
    return { code, out: outChunks.join(''), err: errChunks.join('') };
  }

  it.each([
    'run',
    'eval',
    'redteam',
    'init',
    'telemetry',
    'permissions',
    'skills',
    'eval review-catch',
    'telemetry export',
    'telemetry cost',
    'permissions list',
    'skills lint',
  ])('%s --help prints the help and exits 0', async (command) => {
    expect(await runMain([...command.split(' '), '--help'])).toEqual({ code: 0, out: `${HELP}\n`, err: '' });
  });

  it.each([
    ['run', 'hi', '--help'],
    ['telemetry', 'export', '--session', 's1', '--help'],
    ['telemetry', 'unknown', '--help'],
    ['unknown', '--help'],
  ])('leaves --help anywhere else as it was: %s %s %s', async (...argv) => {
    const result = await runMain(argv);
    expect(result.code).toBe(2);
    expect(result.out).toBe('');
  });

  it('still takes --help as the value of a flag', () => {
    expect(parseArgs(['telemetry', 'export', '--db', '--help'])).toMatchObject({ ok: true, value: { dbPath: '--help' } });
  });
});
