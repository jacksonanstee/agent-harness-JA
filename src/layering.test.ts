import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

// Proves the no-restricted-imports layering rules in eslint.config.js
// actually fire (review finding F1): architecture.md treats a layering
// violation as a build failure, so the guarantee must be tested, not assumed.

async function lintViolations(filePath: string, code: string): Promise<string[]> {
  const { loadESLint } = await import('eslint');
  const ESLint = await loadESLint(); // flat config is the default in ESLint 9
  const eslint = new ESLint({ cwd: process.cwd() });
  const [result] = await eslint.lintText(code, { filePath });
  return (result?.messages ?? [])
    .filter((m) => m.ruleId === 'no-restricted-imports')
    .map((m) => m.message);
}

describe('eslint layering rules', () => {
  it('blocks a leaf module importing the session orchestrator', async () => {
    const violations = await lintViolations(
      'src/telemetry/bad-import.ts',
      "import { createSession } from '../session/index.js';\ncreateSession;\n",
    );
    expect(violations.length).toBeGreaterThan(0);
  });

  it('blocks telemetry importing hooks (peer-leaf rule)', async () => {
    const violations = await lintViolations(
      'src/telemetry/bad-import.ts',
      "import { createHookRuntime } from '../hooks/index.js';\ncreateHookRuntime;\n",
    );
    expect(violations.length).toBeGreaterThan(0);
  });

  it('allows telemetry importing the shared internal leaf', async () => {
    const violations = await lintViolations(
      'src/telemetry/good-import.ts',
      "import { sanitizeControlChars } from '../internal/sanitize.js';\nsanitizeControlChars;\n",
    );
    expect(violations).toEqual([]);
  });

  it('blocks the internal leaf importing ANY sibling domain (zero-dep guarantee)', async () => {
    // internal is the shared leaf both security modules rely on (settings
    // mechanics, tool-target table); an import in the other direction would
    // invert the leaf relationship silently.
    for (const [name, statement] of [
      ['security', "import { scan } from '../security/index.js';\nscan;\n"],
      ['hooks', "import { createHookRuntime } from '../hooks/index.js';\ncreateHookRuntime;\n"],
      ['telemetry', "import { createTelemetryStore } from '../telemetry/index.js';\ncreateTelemetryStore;\n"],
    ] as const) {
      const violations = await lintViolations('src/internal/bad-import.ts', statement);
      expect(violations.length, `internal importing ${name} must be blocked`).toBeGreaterThan(0);
    }
  });

  it('blocks the security layer importing a harness module (router)', async () => {
    const violations = await lintViolations(
      'src/security/injection/bad-import.ts',
      "import { route } from '../../router/index.js';\nroute;\n",
    );
    expect(violations.length).toBeGreaterThan(0);
  });

  it('blocks the security layer importing the session judge builder (the one upward edge the S-5 judge tempts; code-lens C-12)', async () => {
    const violations = await lintViolations(
      'src/security/injection/bad-import.ts',
      "import { buildJudge } from '../../session/judge.js';\nbuildJudge;\n",
    );
    expect(violations.length).toBeGreaterThan(0);
  });

  it('allows the security layer importing the shared internal leaf', async () => {
    const violations = await lintViolations(
      'src/security/injection/good-import.ts',
      "import { sanitizeControlChars } from '../../internal/sanitize.js';\nsanitizeControlChars;\n",
    );
    expect(violations).toEqual([]);
  });

  it('blocks the security layer importing the eval layer (upward violation)', async () => {
    const violations = await lintViolations(
      'src/security/injection/bad-import.ts',
      "import { runCorpus } from '../../eval/index.js';\nrunCorpus;\n",
    );
    expect(violations.length).toBeGreaterThan(0);
  });

  it('blocks a leaf module importing the eval layer via a NESTED path (globstar)', async () => {
    const violations = await lintViolations(
      'src/telemetry/bad-import.ts',
      "import { createGoldenRunner } from '../eval/golden/runner.js';\ncreateGoldenRunner;\n",
    );
    expect(violations.length).toBeGreaterThan(0);
  });

  it('blocks the session orchestrator importing eval', async () => {
    const violations = await lintViolations(
      'src/session/bad-import.ts',
      "import { createGoldenRunner } from '../eval/golden/runner.js';\ncreateGoldenRunner;\n",
    );
    expect(violations.length).toBeGreaterThan(0);
  });

  it('blocks a non-test session file importing the SDK package (ADR-0010 decision 2, issue #102)', async () => {
    const violations = await lintViolations(
      'src/session/bad-sdk-import.ts',
      "import { query } from '@anthropic-ai/claude-agent-sdk';\nquery;\n",
    );
    expect(violations.length).toBeGreaterThan(0);
  });

  it('allows a session TEST file importing the SDK package (the type-parity pins need it)', async () => {
    const violations = await lintViolations(
      'src/session/good-sdk-import.test.ts',
      "import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';\nexport type M = SDKMessage;\n",
    );
    expect(violations).toEqual([]);
  });

  it('still blocks a session test file importing eval or the CLI (the test override must restate the bans; flat-config no-restricted-imports overrides, never merges)', async () => {
    for (const [name, statement] of [
      ['eval', "import { createGoldenRunner } from '../eval/golden/runner.js';\ncreateGoldenRunner;\n"],
      ['cli', "import { main } from '../cli.js';\nmain;\n"],
      ['cli dir', "import { USAGE } from '../cli/shared.js';\nUSAGE;\n"],
    ] as const) {
      const violations = await lintViolations('src/session/bad-import.test.ts', statement);
      expect(violations.length, `a session test importing ${name} must be blocked`).toBeGreaterThan(0);
    }
  });

  it('blocks security importing eval via a nested path', async () => {
    const violations = await lintViolations(
      'src/security/injection/bad-import.ts',
      "import { toCanonicalJson } from '../../eval/scorecard/canonical.js';\ntoCanonicalJson;\n",
    );
    expect(violations.length).toBeGreaterThan(0);
  });

  it('allows eval importing session and security (top of the dependency order)', async () => {
    const violations = await lintViolations(
      'src/eval/golden/good-import.ts',
      "import { createSession } from '../../session/index.js';\nimport { redact } from '../../security/index.js';\ncreateSession;\nredact;\n",
    );
    expect(violations).toEqual([]);
  });

  it('blocks eval importing the CLI composition root', async () => {
    const violations = await lintViolations(
      'src/eval/golden/bad-cli-import.ts',
      "import { main } from '../../cli.js';\nmain;\n",
    );
    expect(violations.length).toBeGreaterThan(0);
  });

  it('blocks eval importing the CLI src/cli/ subdirectory (extraction, E-3 CG8)', async () => {
    const violations = await lintViolations(
      'src/eval/golden/bad-cli-dir-import.ts',
      "import { USAGE } from '../../cli/shared.js';\nUSAGE;\n",
    );
    expect(violations.length).toBeGreaterThan(0);
  });

  it('blocks src/eval/verifier (E-4) importing the CLI composition root — proves the eval-ban glob covers the new subdir', async () => {
    const violations = await lintViolations(
      'src/eval/verifier/bad-cli-import.ts',
      "import { main } from '../../cli.js';\nmain;\n",
    );
    expect(violations.length).toBeGreaterThan(0);
  });

  it('blocks the scorecard core importing a producer (redteam) — intra-eval direction, Week-4', async () => {
    const violations = await lintViolations(
      'src/eval/scorecard/bad-producer-import.ts',
      "import { runRedteam } from '../redteam/index.js';\nrunRedteam;\n",
    );
    expect(violations.length).toBeGreaterThan(0);
  });

  it('blocks the scorecard core importing golden — intra-eval direction covers both producers', async () => {
    const violations = await lintViolations(
      'src/eval/scorecard/bad-golden-import.ts',
      "import { createGoldenRunner } from '../golden/index.js';\ncreateGoldenRunner;\n",
    );
    expect(violations.length).toBeGreaterThan(0);
  });

  it('still blocks the scorecard core importing the CLI — the scorecard block must restate the eval-wide ban (flat-config no-restricted-imports overrides, never merges)', async () => {
    const violations = await lintViolations(
      'src/eval/scorecard/bad-cli-import.ts',
      "import { USAGE } from '../../cli/shared.js';\nUSAGE;\n",
    );
    expect(violations.length).toBeGreaterThan(0);
  });

  it('allows a producer (redteam) importing the scorecard core — the legal direction', async () => {
    const violations = await lintViolations(
      'src/eval/redteam/good-scorecard-import.ts',
      "import { toCanonicalJson } from '../scorecard/index.js';\ntoCanonicalJson;\n",
    );
    expect(violations).toEqual([]);
  });
});

// Issue #96 PR-A, pin 20 (design spec D2; the second half is issue #102's ask):
// no non-test source file outside the CLI root (src/cli.ts, src/cli/**)
// imports the SDK (ADR-0010 decision 1). The lint config does not ban the SDK
// from the library layers (the judge "calls the SDK directly via an injected
// dependency"), so this is a grep-shaped pin that HOLDS the rule rather than
// proving a lint fires. It may pass on the unmodified tree; it exists so
// src/session/judge.ts, src/security/injection/judge.ts and the eval judge arm
// cannot grow the import. It first walked security and session only, which let
// an SDK import in src/eval/redteam/judge-runner.ts pass (architecture lens A-1).

const SDK_PACKAGE = '@anthropic-ai/claude-agent-sdk';

function sourceFilesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      out.push(...sourceFilesUnder(path));
    } else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts') && !entry.endsWith('.d.ts')) {
      out.push(path);
    }
  }
  return out.sort();
}

const SRC = join(process.cwd(), 'src');

/** Every non-test source file except the CLI root, the one place the SDK is imported. */
function libraryFiles(): string[] {
  const cliRoot = join(SRC, 'cli');
  return sourceFilesUnder(SRC).filter((file) => file !== `${cliRoot}.ts` && !file.startsWith(`${cliRoot}/`));
}

/** Drops block comments and `//` line comments (a `//` after `:` is a URL, kept). */
function stripComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

describe('SDK import wall (issue #96 pin 20 / issue #102)', () => {
  it('no non-test .ts file outside the CLI root names the SDK package outside a comment', () => {
    const files = libraryFiles();
    expect(files.length).toBeGreaterThan(0);
    const offenders = files.filter((file) => stripComments(readFileSync(file, 'utf8')).includes(SDK_PACKAGE));
    expect(offenders).toEqual([]);
  });

  it('walks every library layer, the eval judge arm included, and skips only the CLI root (self-check, A-1)', () => {
    const files = libraryFiles().map((file) => file.slice(SRC.length + 1));
    for (const layer of ['eval/redteam/judge-runner.ts', 'security/injection/judge.ts', 'session/judge.ts', 'internal/guarded-read.ts']) {
      expect(files, `the wall must cover src/${layer}`).toContain(layer);
    }
    expect(files).not.toContain('cli.ts');
    expect(files.filter((file) => file.startsWith('cli/'))).toEqual([]);
    expect(files.filter((file) => file.endsWith('.test.ts'))).toEqual([]);
  });

  it('the comment stripper it relies on cannot hide a real import (self-check)', () => {
    expect(stripComments(`// ${SDK_PACKAGE}\nconst x = 1;`)).not.toContain(SDK_PACKAGE);
    expect(stripComments(`/* ${SDK_PACKAGE} */ const x = 1;`)).not.toContain(SDK_PACKAGE);
    expect(stripComments(`import { query } from '${SDK_PACKAGE}';`)).toContain(SDK_PACKAGE);
    expect(stripComments(`const sdk = await import('${SDK_PACKAGE}');`)).toContain(SDK_PACKAGE);
    expect(stripComments(`const u = 'https://x.invalid/${SDK_PACKAGE}';`)).toContain(SDK_PACKAGE);
  });
});

// Issue #96 PR-B1, architecture lens A-1 (ADR-0023 decision 3 applied to the
// CLI): every import from src/cli.ts and src/cli/** into another domain goes
// through that domain's barrel (index.js), with the named exceptions below. The lint
// config exempts the composition root by design, so this pin holds the rule.
// A second deep import must be re-homed on a barrel, or added here with its reason.

const DOMAIN_DEEP_IMPORT = /(?:from|import\()\s*(['"])((?:\.\.?\/)+(?:session|security|eval|telemetry|hooks|router|skills|memory)\/[^'"]+)\1/g;
const ALLOWED_CLI_DEEP_IMPORTS: readonly string[] = [
  // blockedRunRefusal, toollessBlock, toollessCli (ADR-0051): the macOS block's own workings, not API. The session starts its
  // own blocks; `eval` starts the adversary's.
  'cli/claude-files-start.ts -> ../session/blocked-spawn.js',
  // judgeCapWarning: kept off the root barrel on purpose (a warning text, not API).
  'cli/run-judge.ts -> ../session/judged-scan.js',
  // spawnChildProcess (#251): kept off the root barrel by ruling (the session's workings, not API); the eval
  // adversary is a CLI child the command starts itself, so it needs the function the judge gets inside the session.
  'cli/eval-command.ts -> ../session/child-process.js',
  // #244: the review-catch reviewer is a CLI child like the adversary, and reads the result's usage with the session's own parser.
  'cli/review-catch-command.ts -> ../session/child-process.js',
  'cli/review-catch-command.ts -> ../session/context-stop.js',
  'cli/review-catch-command.ts -> ../session/session.js',
];

/** Non-test CLI files: src/cli.ts and every non-test .ts under src/cli/. */
function cliFiles(): string[] {
  return sourceFilesUnder(SRC).filter((file) => file === join(SRC, 'cli.ts') || file.startsWith(`${join(SRC, 'cli')}/`));
}

function cliDeepImports(): string[] {
  const found: string[] = [];
  for (const file of cliFiles()) {
    for (const match of stripComments(readFileSync(file, 'utf8')).matchAll(DOMAIN_DEEP_IMPORT)) {
      const target = match[2] ?? '';
      if (!target.endsWith('/index.js')) found.push(`${file.slice(SRC.length + 1)} -> ${target}`);
    }
  }
  return found.sort();
}

// #128 review follow-up: the run command's default turn count lives in the
// internal leaf, so cli.ts must not reach into the eval layer for it. The CLI
// root is exempt from the lint layering blocks, so this is a source pin.
describe('cli.ts DEFAULT_MAX_TURNS source (#128 review follow-up)', () => {
  const cliSource = () => stripComments(readFileSync(join(SRC, 'cli.ts'), 'utf8'));

  it('imports DEFAULT_MAX_TURNS from the internal leaf', () => {
    expect(cliSource()).toMatch(/import\s*\{\s*DEFAULT_MAX_TURNS\s*\}\s*from\s*'\.\/internal\/limits\.js'/);
  });

  it('does not import DEFAULT_MAX_TURNS from the eval layer', () => {
    const evalImportsOf = (code: string) => [...code.matchAll(/import\s*\{([^}]*)\}\s*from\s*'\.\/eval\/[^']*'/g)];
    const naming = (code: string) => evalImportsOf(code).filter((m) => /\bDEFAULT_MAX_TURNS\b/.test(m[1] ?? ''));
    // Self-check: the matcher flags the old shape, so an empty result below means something.
    expect(naming("import { DEFAULT_MAX_TURNS, x } from './eval/index.js';\n")).toHaveLength(1);
    expect(naming(cliSource())).toEqual([]);
  });
});

describe('CLI barrel rule (issue #96 PR-B1, architecture lens A-1)', () => {
  it('the only non-barrel imports from the CLI into another domain are the pinned ones, each with its reason', () => {
    expect(cliDeepImports().sort()).toEqual([...ALLOWED_CLI_DEEP_IMPORTS].sort());
    expect(ALLOWED_CLI_DEEP_IMPORTS).toHaveLength(6);
  });

  it('the scan sees the CLI root and its subdirectory, and a deep import in either shape (self-check)', () => {
    const files = cliFiles().map((file) => file.slice(SRC.length + 1));
    expect(files).toContain('cli.ts');
    expect(files).toContain('cli/run-judge.ts');
    expect(files.filter((file) => file.endsWith('.test.ts'))).toEqual([]);
    const sample = "import { x } from '../session/judged-scan.js';\nconst y = await import('../security/injection/judge.js');\nimport { z } from '../session/index.js';\nimport { w } from \"../session/judge.js\";\nimport { v } from '../../eval/redteam/run.js';\n";
    expect([...sample.matchAll(DOMAIN_DEEP_IMPORT)].map((m) => m[2])).toEqual(['../session/judged-scan.js', '../security/injection/judge.js', '../session/index.js', '../session/judge.js', '../../eval/redteam/run.js']);
  });
});
