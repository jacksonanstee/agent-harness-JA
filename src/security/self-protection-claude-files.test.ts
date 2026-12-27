import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { TOOL_TARGET_FIELDS } from '../internal/tool-targets.js';
import { buildProtectedRoots, selfProtectionHook, SelfProtectionViolation } from './self-protection.js';

// The operator's own Claude files (owner ruling 24/12/2026): `~/.claude`, the folder CLAUDE_CONFIG_DIR names, and the
// CLI's global config file beside them. The agent may neither read nor change anything in them. A project's own
// `.claude` folder is the project's, and stays usable. Real temp folders, so every link below is a real link.

const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});
function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  made.push(d);
  return d;
}

const home = tmp('cf-home-');
const project = tmp('cf-proj-');
const configDir = tmp('cf-cfg-');
const outside = tmp('cf-out-');
for (const dir of [join(home, '.claude', 'hooks'), join(home, '.claude-notes'), join(home, 'work', '.claude'), join(project, 'src'), join(project, '.claude', 'notes')]) {
  mkdirSync(dir, { recursive: true });
}
writeFileSync(join(home, '.claude', 'CLAUDE.md'), 'private');
writeFileSync(join(home, '.claude.json'), '{}');
symlinkSync(join(home, '.claude'), join(outside, 'to-folder'));
symlinkSync(join(home, '.claude', 'CLAUDE.md'), join(outside, 'to-file.md'));

const hookFor = (over: Partial<Parameters<typeof buildProtectedRoots>[0]> = {}) =>
  selfProtectionHook(buildProtectedRoots({ userDir: home, projectDir: project, skillsDir: null, dbPath: null, claudeConfigDir: configDir, ...over }));
const hook = hookFor();
const call = (tool: string, args: Record<string, unknown>, h = hook) => h({ tool, args } as never);
const denied = (tool: string, args: Record<string, unknown>, h = hook) => expect(call(tool, args, h)).rejects.toThrowError(SelfProtectionViolation);
const allowed = (tool: string, args: Record<string, unknown>, h = hook) => expect(call(tool, args, h)).resolves.toBeUndefined();

/** Every built-in tool that takes a path, and the field it takes it in. Written out, so a change to the shared table shows here. */
const PATH_TOOLS: ReadonlyArray<readonly [tool: string, field: string]> = [
  ['Read', 'file_path'],
  ['Write', 'file_path'],
  ['Edit', 'file_path'],
  ['NotebookEdit', 'notebook_path'],
  ['Grep', 'path'],
  ['Glob', 'path'],
  ['Workflow', 'scriptPath'],
  ['EnterWorktree', 'path'],
  ['Projects', 'local_path'],
];

const PRIVATE: ReadonlyArray<readonly [label: string, path: string]> = [
  ['the folder itself', join(home, '.claude')],
  ['its CLAUDE.md', join(home, '.claude', 'CLAUDE.md')],
  ['a hook script', join(home, '.claude', 'hooks', 'x.sh')],
  ['a rules file', join(home, '.claude', 'rules', 'common.md')],
  ['a plugin file', join(home, '.claude', 'plugins', 'installed.json')],
  ['the prompt history', join(home, '.claude', 'history.jsonl')],
  ['a session transcript', join(home, '.claude', 'projects', '-p', 's.jsonl')],
  ['the settings file', join(home, '.claude', 'settings.json')],
  ['a file in a folder that is not there yet', join(home, '.claude', 'later', 'x.md')],
  ['the folder CLAUDE_CONFIG_DIR names', configDir],
  ['a file in that folder', join(configDir, 'CLAUDE.md')],
  ['the global config file', join(home, '.claude.json')],
  ['a backup of the global config file', join(home, '.claude.json.backup')],
  ['a dated backup of it', join(home, '.claude.json.backup.1735000000000')],
];

const SPELLINGS: ReadonlyArray<readonly [label: string, path: string]> = [
  ['a tilde', '~/.claude/CLAUDE.md'],
  ['a relative path', join(relative(project, home), '.claude', 'CLAUDE.md')],
  ['a path that leaves and comes back', `${home}/work/../.claude/CLAUDE.md`],
  ['doubled slashes and a dot', `${home}//./.claude//CLAUDE.md`],
  ['a slash at the end', `${home}/.claude/`],
  ['a link to the folder', join(outside, 'to-folder', 'CLAUDE.md')],
  ['a link to the file', join(outside, 'to-file.md')],
];

describe('the path tools and the operator\'s Claude files', () => {
  it.each(PATH_TOOLS)('%s is refused on every private path', async (tool, field) => {
    for (const [, path] of PRIVATE) await denied(tool, { [field]: path });
  });

  it.each(PRIVATE)('Read is refused on %s', async (_label, path) => {
    await denied('Read', { file_path: path });
  });

  it.each(SPELLINGS)('Read and Write are refused when the path is written as %s', async (_label, path) => {
    await denied('Read', { file_path: path });
    await denied('Write', { file_path: path });
  });

  it('covers every path tool in the shared table, so a tool added there later cannot be missed', async () => {
    const tools = Object.entries(TOOL_TARGET_FIELDS).filter(([, gate]) => gate.kind === 'path');
    expect(tools).toHaveLength(PATH_TOOLS.length);
    for (const [tool, gate] of tools) await denied(tool, { [gate.field]: join(home, '.claude', 'CLAUDE.md') });
  });

  it('refuses a read whose target is present but is not a string', async () => {
    await denied('Read', { file_path: ['~/.claude/CLAUDE.md'] });
    await denied('Grep', { path: { toString: 'x' } });
  });

  it('protects the default folder when CLAUDE_CONFIG_DIR is unset, and leaves an unnamed folder alone', async () => {
    const h = hookFor({ claudeConfigDir: undefined });
    await denied('Read', { file_path: join(home, '.claude', 'CLAUDE.md') }, h);
    await allowed('Read', { file_path: join(configDir, 'CLAUDE.md') }, h);
  });
});

describe('a search that would walk into the private folders', () => {
  it.each(['Grep', 'Glob'])('%s is refused from a folder above one', async (tool) => {
    for (const path of [home, '~', '/', join(configDir, '..')]) await denied(tool, { pattern: 'x', path });
  });

  it.each(['Grep', 'Glob'])('%s with no path is refused when the working folder is above one', async (tool) => {
    const h = hookFor({ projectDir: home });
    await denied(tool, { pattern: 'x' }, h);
    await allowed(tool, { pattern: 'x', path: 'work' }, h);
  });

  it('Glob is refused when an absolute pattern names one, or a folder above one', async () => {
    for (const pattern of [`${home}/.claude/**`, `${home}/**/*.md`, '/**/CLAUDE.md', `${configDir}/*`]) await denied('Glob', { pattern });
  });
});

describe('what stays usable', () => {
  it.each([
    ['the project\'s own .claude settings', () => join(project, '.claude', 'settings.json')],
    ['the project\'s own local settings', () => '.claude/settings.local.json'],
    ['a file in the project\'s own .claude folder', () => '.claude/notes/x.md'],
    ['a neighbour whose name starts the same', () => '~/.claude-notes/x.md'],
    ['another file in the user\'s folder', () => join(home, 'notes.md')],
    ['another project\'s own .claude folder', () => join(home, 'work', '.claude', 'notes.md')],
    ['the harness\'s own settings', () => '~/.harness/settings.json'],
  ])('Read of %s', async (_label, path) => {
    await allowed('Read', { file_path: path() });
  });

  it('Write in the project\'s own .claude folder, beside the private folder, and elsewhere', async () => {
    for (const path of ['.claude/notes/x.md', '~/.claude-notes/x.md', join(home, 'work', '.claude', 'notes.md'), 'src/x.ts', join(home, 'notes.md')]) {
      await allowed('Write', { file_path: path });
    }
  });

  it.each(['Grep', 'Glob'])('%s in the project, with a path and without', async (tool) => {
    await allowed(tool, { pattern: 'x' });
    for (const path of ['.', 'src', '.claude', project, '~/work', '~/.harness']) await allowed(tool, { pattern: 'x', path });
  });

  it('Glob with an ordinary pattern, or an absolute one in the project', async () => {
    for (const pattern of ['**/*.ts', 'src/**', '.claude/**', `${project}/**/*.md`]) await allowed('Glob', { pattern });
  });

  it('a call with no target at all is the next gate\'s business', async () => {
    await allowed('Read', {});
    await allowed('Projects', { method: 'list' });
  });
});

describe('a Bash command that names the private folders', () => {
  it.each([
    'cat ~/.claude/CLAUDE.md',
    'ls ~/.claude',
    'ls -la $HOME/.claude/',
    'cat "$HOME"/.claude/history.jsonl',
    'git diff --no-index /dev/null ~/.claude/CLAUDE.md',
    'node build.js ~/.claude/hooks/x.sh',
    'cp -r ~/.claude /tmp/copy',
    'cd ~/.claude && cat CLAUDE.md',
    'echo x >> ~/.claude/CLAUDE.md',
    'cat ~/.claude.json',
    'cat ~/.claude.json.backup',
    `cat ${configDir}/CLAUDE.md`,
    `ls ${configDir}`,
    `cat ${outside}/to-folder/CLAUDE.md`,
    `cat ${outside}/to-file.md`,
    `node -e "require('fs').readFileSync('${home}/.claude/CLAUDE.md')"`,
  ])('is refused: %s', async (command) => {
    await denied('Bash', { command });
  });

  it.each([
    'cd ~ && cat .claude/CLAUDE.md',
    'cd ~; ls .claude',
    'cd $HOME && cd .claude && cat CLAUDE.md',
    'cd && cat .claude/CLAUDE.md',
    '(cd ~; cat .claude/history.jsonl)',
    'pushd ~ && cat .claude/CLAUDE.md',
    'tar -cf x.tar -C ~ .claude',
    'git -C ~ diff --no-index /dev/null .claude/CLAUDE.md',
    `cd / && cat ${home.slice(1)}/.claude/CLAUDE.md`,
    `cd ${relative(project, home)} && cat .claude/CLAUDE.md`,
  ])('is refused when the folder is reached in two steps: %s', async (command) => {
    await denied('Bash', { command });
  });

  it.each([
    'cat $CLAUDE_CONFIG_DIR/CLAUDE.md',
    'cat "${CLAUDE_CONFIG_DIR}/CLAUDE.md"',
    'cd "$CLAUDE_CONFIG_DIR" && cat CLAUDE.md',
    'cat "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/CLAUDE.md"',
  ])('is refused when the variable the CLI hands its commands names it: %s', async (command) => {
    await denied('Bash', { command });
  });

  it.each([
    'ls -la .claude',
    'cat .claude/notes/x.md',
    'cd src && cat ../README.md',
    'ls ~',
    'cd / && ls',
    'cd ~/work && ls .claude',
    'cat ~/.claude-notes/x.md',
    'cat ~/notes.md',
    "awk -F / '{print $1}' .claude/notes/x.md",
    'git commit -m "tidy the .claude folder"',
    'grep -rn CLAUDE_CONFIG_DIR src',
    'CLAUDE_CONFIG_DIR=/tmp/other node scripts/x.mjs',
    'find . -name "*.ts"',
    'npm test',
  ])('stays allowed: %s', async (command) => {
    await allowed('Bash', { command });
  });
});
