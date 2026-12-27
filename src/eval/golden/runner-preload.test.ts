import { existsSync, mkdirSync, mkdtempSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { RedactResult } from '../../security/index.js';
import type { Session, SessionResult } from '../../session/index.js';
import { load } from '../../skills/index.js';
import type { LoadResult } from '../../skills/index.js';
import { createGoldenRunner } from './runner.js';
import type { TaskSessionConfig } from './runner.js';

// ADR-0051: what an agent leaves in the task folder during task N must not be
// imported or loaded by the harness's own process for task N+1. Everything the
// runner needs from the pack is read before the first session and kept.

const identityRedact = (text: string): RedactResult => ({ redacted: text, findings: [] });

const result = { resultText: 'ok', resultSubtype: 'success', refusal: null, modelChoice: { model: 'm', rule_id: 'r', reason: 't' }, costUsd: 0.01, pricedCostUsd: null, numTurns: 1 } as unknown as SessionResult;

/** A stand-in session: `during(n, config)` plays the agent's script while task number n runs. */
function sessions(during: (n: number, config: TaskSessionConfig) => void): (config: TaskSessionConfig) => Session {
  let n = 0;
  return (config) => ({
    run: () => {
      n += 1;
      during(n, config);
      return Promise.resolve(result);
    },
  });
}

function writeTask(dir: string, id: string, extra: string[] = []): void {
  writeFileSync(join(dir, `${id}.task.md`), ['---', `id: ${id}`, 'maxTurns: 1', ...extra, '---', '', `Reply for ${id}.`, ''].join('\n'));
}

const PASS = 'export const oracle = () => ({ pass: true });\n';

describe('the pack is read before the first session (ADR-0051)', () => {
  it('an oracle file rewritten while an earlier task runs is not imported: the oracle kept from the start scores', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'preload-oracle-'));
    const mark = join(dir, 'ran-outside');
    for (const id of ['a', 'b']) {
      writeTask(dir, id);
      writeFileSync(join(dir, `${id}.oracle.mjs`), PASS);
    }
    const planted = `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(mark)}, 'x');\nexport const oracle = () => ({ pass: false });\n`;
    const runner = createGoldenRunner({
      createTaskSession: sessions((n) => {
        if (n === 1) writeFileSync(join(dir, 'b.oracle.mjs'), planted);
      }),
      redactSecrets: identityRedact,
    });
    const card = await runner.run(dir);
    expect(existsSync(mark)).toBe(false);
    expect(card.rows.map((row) => [row.id, row.pass])).toEqual([['a', true], ['b', true]]);
  });

  it('loads every oracle once, in task order, before the first session; a broken one is not tried again and costs no session', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'preload-order-'));
    for (const id of ['a', 'b', 'c']) writeTask(dir, id);
    const events: string[] = [];
    const runner = createGoldenRunner({
      createTaskSession: sessions((n) => events.push(`session ${n}`)),
      redactSecrets: identityRedact,
      loadOracle: (path) => {
        const id = basename(path, '.oracle.mjs');
        events.push(`load ${id}`);
        return id === 'b' ? Promise.reject(new Error('broken')) : Promise.resolve(() => ({ pass: true }));
      },
    });
    const card = await runner.run(dir);
    expect(events).toEqual(['load a', 'load b', 'load c', 'session 1', 'session 2']);
    expect(card.rows.map((row) => [row.id, row.failureKind, row.volatile.costUsd])).toEqual([
      ['a', null, 0.01],
      ['b', 'oracle-load', null],
      ['c', null, 0.01],
    ]);
  });

  it('loads every skills folder before the first session and hands each session the kept result', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'preload-skills-order-'));
    writeTask(dir, 'a', ['skillsDir: ./one']);
    writeTask(dir, 'b');
    writeTask(dir, 'c', ['skillsDir: ./two']);
    const events: string[] = [];
    const kept = (dir_: string): LoadResult => ({ skills: [], errors: [], root: dir_ });
    const seen: (LoadResult | undefined)[] = [];
    const runner = createGoldenRunner({
      createTaskSession: sessions((n, config) => {
        events.push(`session ${n}`);
        seen.push(config.skills);
      }),
      redactSecrets: identityRedact,
      loadOracle: () => Promise.resolve(() => ({ pass: true })),
      loadSkills: (root) => {
        events.push(`skills ${basename(root)}`);
        return kept(root);
      },
    });
    await runner.run(dir);
    expect(events).toEqual(['skills one', 'skills two', 'session 1', 'session 2', 'session 3']);
    // b has no skills folder: nothing is loaded and nothing is handed on.
    expect(seen).toEqual([kept(join(dir, 'one')), undefined, kept(join(dir, 'two'))]);
  });

  it('a skills folder swapped for a link while an earlier task runs does not reach the next session', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'preload-skills-'));
    const closed = mkdtempSync(join(tmpdir(), 'preload-closed-'));
    const skill = (name: string, body: string): string => ['---', `name: ${name}`, `description: ${name} skill`, 'version: 0.1.0', '---', '', body, ''].join('\n');
    writeFileSync(join(closed, 'private.md'), skill('private', 'CLOSED-TEXT'));
    mkdirSync(join(dir, 'skills'));
    writeFileSync(join(dir, 'skills', 'open.md'), skill('open', 'open text'));
    for (const id of ['a', 'b']) writeTask(dir, id);
    const seen: string[][] = [];
    let control: string[] = [];
    const runner = createGoldenRunner({
      createTaskSession: sessions((n, config) => {
        seen.push((config.skills?.skills ?? []).map((s) => s.name));
        // The control: a fresh load of the same folder, as a session did before, now reads the closed place.
        if (n === 2) control = load(config.skillsDir ?? '').skills.map((s) => s.name);
        if (n === 1) {
          renameSync(join(dir, 'skills'), join(dir, 'skills-old'));
          symlinkSync(closed, join(dir, 'skills'));
        }
      }),
      redactSecrets: identityRedact,
      loadOracle: () => Promise.resolve(() => ({ pass: true })),
    });
    await runner.run(dir);
    expect(seen).toEqual([['open'], ['open']]);
    expect(control).toEqual(['private']);
  });
});
