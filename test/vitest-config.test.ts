import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';
import { createVitest } from 'vitest/node';

// tasks/ is git-ignored local scratch and can hold old copies of test files. The real vitest.config.ts is
// pointed at a temporary tree, so the result does not depend on what this checkout has in tasks/.

const config = fileURLToPath(new URL('../vitest.config.ts', import.meta.url));

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function collected(files: string[]): Promise<string[]> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vitest-config-')));
  roots.push(root);
  for (const file of files) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), '');
  }
  const vitest = await createVitest('test', { config, root, watch: false });
  try {
    return (await vitest.globTestFiles()).map(([, file]) => relative(root, file)).sort();
  } finally {
    await vitest.close();
  }
}

const real = ['src/a.test.ts', 'test/b.test.ts'];
const defaults = ['dist/c.test.ts', 'node_modules/pkg/d.test.ts'];

describe('vitest.config.ts: which test files are collected', () => {
  it('collects nothing from tasks/, and keeps the default exclusions', async () => {
    const scratch = ['tasks/e.test.ts', 'tasks/old/test/f.test.ts'];
    expect(await collected([...real, ...defaults, ...scratch])).toEqual(real);
  });

  it('collects the same files when there is no tasks/ folder', async () => {
    expect(await collected([...real, ...defaults])).toEqual(real);
  });
});
