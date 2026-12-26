import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BUNDLED_AGENT_NAMES } from './agent-definitions.js';

// #229 (ADR-0046): BUNDLED_AGENT_NAMES was read from the 0.3.312 binary. This
// checks it still matches the INSTALLED platform binary, as the tool parity
// test does (ADR-0045 D6): a missing binary fails as "could not check", never
// passes. From 0.3.357 the binary holds no readable code (ADR-0050), so the
// frontmatter reader and the agents a session gets are checked by running the
// CLI (cli-init.sdk-parity.test.ts), and what is left here is a tripwire. The
// run-time init check is the stronger signal: an unknown bundled name is
// reported there and refused if called.
const PLATFORM_BINARY = join(
  process.cwd(),
  'node_modules',
  '@anthropic-ai',
  `claude-agent-sdk-${process.platform}-${process.arch}`,
  'claude',
);

/** A bundled agent definition in readable code: 11 at 0.3.312, none at 0.3.357. Seeing one means the count can be made again. */
const DEFINITION_SITE = 'baseDir:"built-in"';
/** Finding a hyphenated name says something; `fork`, `Plan`, `worker` and the like match anywhere. */
const DISTINCTIVE_NAME = /-/;

function binary(): Buffer {
  expect(existsSync(PLATFORM_BINARY), `could not check: no platform binary at ${PLATFORM_BINARY}`).toBe(true);
  return readFileSync(PLATFORM_BINARY);
}

describe('BUNDLED_AGENT_NAMES against the installed binary (#229)', () => {
  it('every distinctive name is in the binary', () => {
    const bytes = binary();
    const names = [...BUNDLED_AGENT_NAMES].filter((name) => DISTINCTIVE_NAME.test(name));
    expect(names).toHaveLength(6);
    expect(names.filter((name) => !bytes.includes(name))).toEqual([]);
    expect(bytes.includes('no-such-agent-#229')).toBe(false);
  });

  it('the binary holds no readable agent definition', () => {
    expect(binary().includes(DEFINITION_SITE), 'agent definitions are readable again: count them, one per bundled name').toBe(false);
  });
});
