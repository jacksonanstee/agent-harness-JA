import { describe, expect, it } from 'vitest';
import {
  ALLOWED_TOOL_NAMES,
  canonicalizePath,
  CODE_EXECUTING_TOOLS,
  exposedTools,
  NOT_OFFERED_TOOLS,
  OFFERED_TOOLS,
  TOOL_TARGET_FIELDS,
} from './tool-targets.js';

describe('TOOL_TARGET_FIELDS', () => {
  it('covers every path/command-taking SDK tool the gates must not silently pass', () => {
    // Review finding: Glob/Grep/NotebookEdit/MultiEdit bypassed both gates when
    // the two modules kept private four-tool tables (MultiEdit later found
    // undeclared by the SDK, dropped in #86). This test pins the shared table's
    // surface so a change to it is a visible act in the diff; it cannot say the
    // surface is COMPLETE (issue #86: five tools were missing for seven weeks
    // under this test), which is tool-targets.sdk-parity.test.ts's job.
    // MultiEdit left the list in #86: the pinned SDK never declared it.
    // Artifact left the table in #219: it is refused by name (DENIED_TOOLS), and a refused tool has no entry.
    // Monitor left it in #248 for the same reason (`denied` in CODE_EXECUTING_TOOLS).
    expect(Object.keys(TOOL_TARGET_FIELDS).sort()).toEqual([
      'Bash',
      'Edit',
      'EnterWorktree',
      'Glob',
      'Grep',
      'NotebookEdit',
      'Projects',
      'Read',
      'Workflow',
      'Write',
    ]);
  });

  it('marks Glob/Grep as missing-means-cwd per the SDK contract', () => {
    expect(TOOL_TARGET_FIELDS['Glob']?.missingMeansCwd).toBe(true);
    expect(TOOL_TARGET_FIELDS['Grep']?.missingMeansCwd).toBe(true);
    expect(TOOL_TARGET_FIELDS['Write']?.missingMeansCwd).toBeUndefined();
  });
});

describe('exposedTools: the list the primary session hands the SDK (#105)', () => {
  it('never offers Skill: with it, the CLI hands a subagent every skill and command description, unscanned (ADR-0047)', () => {
    expect(exposedTools(true)).not.toContain('Skill');
    expect(exposedTools(false)).not.toContain('Skill');
  });

  it('every allowed name is offered or has a written reason not to be, never both, never neither', () => {
    // Naming a tool in the SDK's `tools` can switch it ON, so allowing a tool must not offer it by itself.
    const notOffered = Object.keys(NOT_OFFERED_TOOLS);
    expect(OFFERED_TOOLS.filter((tool) => notOffered.includes(tool))).toEqual([]);
    expect([...OFFERED_TOOLS, ...notOffered].sort()).toEqual([...ALLOWED_TOOL_NAMES].sort());
    for (const [tool, reason] of Object.entries(NOT_OFFERED_TOOLS)) expect(reason.trim(), tool).not.toBe('');
  });

  it('is a subset of what the CLI offers when it is given no list', () => {
    // The default set of CLI 2.1.312 (SDK 0.3.312), as its init message and requests named it in keyless runs on 23/12/2026.
    const cliDefault = [
      'Agent', 'Bash', 'Edit', 'EnterWorktree', 'ExitWorktree', 'ListAgents', 'Monitor', 'NotebookEdit', 'Read', 'ReportFindings',
      'ScheduleWakeup', 'SendMessage', 'Skill', 'TaskStop', 'ToolSearch', 'WebFetch', 'WebSearch', 'Workflow', 'Write',
    ];
    expect(exposedTools(true).filter((tool) => !cliDefault.includes(tool))).toEqual([]);
  });

  it('isolated, it differs from the inherited list by the withheld code runners and nothing else', () => {
    const withheld = Object.keys(CODE_EXECUTING_TOOLS).filter((tool) => CODE_EXECUTING_TOOLS[tool] === 'withheld');
    expect(withheld).toEqual(['Workflow']);
    expect([...exposedTools(true)].sort()).toEqual([...OFFERED_TOOLS].sort());
    expect([...exposedTools(false), ...withheld].sort()).toEqual([...OFFERED_TOOLS].sort());
  });

  it('returns a fresh array each time', () => {
    for (const inherits of [true, false]) expect(exposedTools(inherits)).not.toBe(exposedTools(inherits));
    expect(exposedTools(true)).not.toBe(OFFERED_TOOLS);
  });
});

describe('canonicalizePath', () => {
  it('resolves traversal and relative paths', () => {
    expect(canonicalizePath('/a/b/../c', false)).toBe('/a/c');
    expect(canonicalizePath('rel/x', false)).toBe(`${process.cwd()}/rel/x`);
  });

  it('folds case only in case-insensitive mode', () => {
    // /SAFE/x and /safe/x are the same file on default APFS/NTFS — lexical
    // comparison without folding let deny rules be dodged by case variation.
    expect(canonicalizePath('/SAFE/X.txt', true)).toBe('/safe/x.txt');
    expect(canonicalizePath('/SAFE/X.txt', false)).toBe('/SAFE/X.txt');
  });

  it('folds the letters such a disk reads as others, and no more', () => {
    for (const [path, same] of [['/x/\u017fettings', '/x/settings'], ['/stra\u00dfe', '/strasse'], ['/\ufb01le', '/file'], ['/\u1e9e', '/ss']] as const) {
      expect(canonicalizePath(path, true)).toBe(same);
      expect(canonicalizePath(path, false)).toBe(path);
    }
    expect(canonicalizePath('/\u0131', true)).toBe('/\u0131'); // a dotless i is another letter there too
    expect(canonicalizePath('/I', true)).toBe('/i');
  });

  it.skipIf(process.platform !== 'darwin')('gives a path by way of the data volume its short name', () => {
    expect(canonicalizePath('/System/Volumes/Data/Users/x', true)).toBe('/users/x');
    expect(canonicalizePath('/System/Volumes/Data', true)).toBe('/');
    expect(canonicalizePath('/System/Volumes/Database', true)).toBe('/system/volumes/database');
    expect(canonicalizePath('/System/Volumes/Data/Users/x', false)).toBe('/System/Volumes/Data/Users/x');
  });

  it('defaults to the platform behaviour', () => {
    const expected = process.platform === 'darwin' || process.platform === 'win32';
    expect(canonicalizePath('/A', undefined) === '/a').toBe(expected);
  });

  it('folds Unicode NFC/NFD forms to one string so a rule can not be dodged by form', () => {
    // A path with an accented char has two byte-distinct encodings: NFC
    // (single codepoint) and NFD (base letter + combining mark). They are the
    // same file but different strings; without normalization a deny rule
    // written in one form is bypassed by a tool call in the other, the same
    // "same file, different string" bug case-folding exists to close. Built
    // from \u escapes so the precondition holds regardless of how this source
    // file's own bytes are normalized on save.
    const nfc = '/Caf\u00e9/secret.txt'; // e-acute as one codepoint (NFC)
    const nfd = '/Cafe\u0301/secret.txt'; // e + combining acute (NFD)
    expect(nfc).not.toBe(nfd); // precondition: genuinely distinct strings
    expect(canonicalizePath(nfc, false)).toBe(canonicalizePath(nfd, false));
    expect(canonicalizePath(nfc, true)).toBe(canonicalizePath(nfd, true));
  });

  // Note: canonicalizePath normalizes AFTER resolve() specifically so a
  // relative input's cwd component is folded too (V10/V11 review HIGH). That
  // path can only be exercised by changing process.cwd() to a non-NFC
  // directory, which vitest's threads pool disallowed (process.chdir throws;
  // the suite runs on forks since 13/11/2026, where a chdir would leak cwd), so
  // it is verified by the reviewer's live repro rather than a unit test here.
});

