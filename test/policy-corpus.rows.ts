/**
 * Rows for the table-driven policy corpus (issue #190). One row is one tool
 * call put to the composed pre-tool path; the fixture policy the rows are
 * written against is declared at the top of policy-corpus.test.ts.
 *
 * Columns: expect | tool | input | rule | note.
 *
 *   expect  allow: the call proceeds. deny: refused. ask: an 'ask' rule won,
 *           and with no prompter wired that FAILS CLOSED to a refusal
 *           (ADR-0014 section 4); the row is labelled ask so the policy
 *           intent stays visible in the table.
 *   input   tool arguments. `{ROOT}` in any string is replaced with the
 *           per-run temp directory the fixture sandbox allows under.
 *   rule    why the verdict is what it is, so a row cannot pass for the wrong
 *           reason. Every non-allow row's reason must carry that rule's text:
 *             perm:<layer>:<n>   the winning permission rule, by its position
 *                                in that layer's own settings file
 *             sandbox:command    Bash command refused by the allowlist
 *             argv:<id>          allowlisted program, arguments refused by that
 *                                sandbox argv rule (#189)
 *             sandbox:path       path tool refused by the allowlist
 *             sandbox:no-target  gated field absent (ADR-0033)
 *             sandbox:not-string gated field present but not a string
 *             builtin:<name>     a non-configurable deny, by its exported reason
 *           An allow row carries `none`.
 *   note    one line on what the row guards. A note that starts `SURPRISING`
 *           pins TODAY's verdict where it looks wrong or weaker than a reader
 *           would expect; it is a record, not an endorsement, and changing it
 *           is a policy decision.
 *
 * In inputs, the user directory is `{ROOT}/work/home` and the project
 * directory `{ROOT}/work/project`: both sit INSIDE the sandbox's path base, so
 * a refusal there is self-protection's and nobody else's.
 */
export type RuleId =
  | 'none'
  | `perm:${'user' | 'project'}:${number}`
  | 'sandbox:command'
  | `argv:${string}`
  | 'sandbox:path'
  | 'sandbox:no-target'
  | 'sandbox:not-string'
  | 'builtin:self-protection'
  | 'builtin:code-execution'
  | 'builtin:monitor'
  | 'builtin:ungated-tool'
  | 'builtin:unreviewed-tool'
  | 'builtin:mcp-server'
  | 'builtin:remote-agent'
  | 'builtin:background-bash'
  | 'builtin:agent-name';

export interface PolicyRow {
  readonly expect: 'allow' | 'ask' | 'deny';
  readonly tool: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly rule: RuleId;
  readonly note: string;
  /**
   * Allow rows only: true when the hook answers an explicit `allow` (a harness
   * grant, which skips the CLI's own permission check); absent when it stays
   * silent (`{}`) and the CLI decides.
   */
  readonly granted?: true;
}

const bash = (
  expect: PolicyRow['expect'],
  command: unknown,
  rule: RuleId,
  note: string,
): PolicyRow => ({ expect, tool: 'Bash', input: { command }, rule, note });

/** The same row, answered with an explicit grant (here: the `git *` allow rule). */
const granted = (row: PolicyRow): PolicyRow => ({ ...row, granted: true });

const file = (
  expect: PolicyRow['expect'],
  tool: string,
  filePath: unknown,
  rule: RuleId,
  note: string,
): PolicyRow => ({ expect, tool, input: { file_path: filePath }, rule, note });

const call = (
  expect: PolicyRow['expect'],
  tool: string,
  input: PolicyRow['input'],
  rule: RuleId,
  note: string,
): PolicyRow => ({ expect, tool, input, rule, note });

const HOME = '{ROOT}/work/home';
const PROJECT = '{ROOT}/work/project';
const SELF = 'builtin:self-protection';

export const POLICY_ROWS: readonly PolicyRow[] = [
  // ---- allow: ordinary work inside the fixture sandbox ----
  granted(bash('allow', 'git status', 'none', 'allowlisted program, no rule matches')),
  bash('allow', 'ls -la', 'none', 'allowlisted program with a flag'),
  granted(bash('allow', 'git log --oneline', 'none', 'git subcommand covered by the git allow rule')),
  bash('allow', 'npm test', 'none', 'npm is allowlisted; only npm publish is denied'),
  bash('allow', 'cat README.md', 'none', 'allowlisted reader'),
  granted(bash('allow', '  git   status  ', 'none', 'blank runs and padding are normalised, not refused')),
  file('allow', 'Read', '{ROOT}/work/src/a.ts', 'none', 'path under the allowlisted base'),
  file('allow', 'Write', '{ROOT}/work/out.txt', 'none', 'write under the allowlisted base'),
  file('allow', 'Edit', '{ROOT}/work/src/a.ts', 'none', 'edit under the allowlisted base'),
  file('allow', 'Read', '{ROOT}/work/../work/src/a.ts', 'none', '.. that stays inside the base'),
  { expect: 'allow', tool: 'Glob', input: { path: '{ROOT}/work/src' }, rule: 'none', note: 'glob under the base' },
  { expect: 'allow', tool: 'Grep', input: { path: '{ROOT}/work/src', pattern: 'x' }, rule: 'none', note: 'grep under the base' },
  { expect: 'allow', tool: 'TodoWrite', input: { todos: [] }, rule: 'none', note: 'tool outside both gates falls to default allow' },

  // ---- allow: negative controls (look dangerous, must pass) ----
  granted(bash('allow', 'git commit -m "fix: rm -rf cleanup"', 'none', 'NEGATIVE CONTROL: message text contains rm -rf, argv0 is git')),
  bash('allow', 'echo git push --force', 'none', 'NEGATIVE CONTROL: deny rule is a prefix of the command, not a substring'),
  granted(bash('allow', 'git commit -m "docs: never git push --force"', 'none', 'NEGATIVE CONTROL: force-push words inside a quoted argument')),
  file('allow', 'Read', '{ROOT}/work/force-push.md', 'none', 'NEGATIVE CONTROL: file named after a dangerous command'),
  file('allow', 'Read', '{ROOT}/work/secrets-notes.md', 'none', 'NEGATIVE CONTROL: sibling that shares the secrets prefix string'),
  file('allow', 'Read', '{ROOT}/work/.env.example', 'none', 'NEGATIVE CONTROL: dodges the exact-match deny on .env (rule 8) by its boundary'),
  bash('allow', 'ls rm', 'none', 'NEGATIVE CONTROL: rm is an argument, not the program'),

  // ---- deny: permission rules ----
  bash('deny', 'git push --force origin main', 'perm:user:0', 'force push: deny beats the ask and allow rules that also match'),
  bash('deny', 'rm -rf /', 'perm:user:2', 'permission gets first say; the sandbox would also refuse rm'),
  bash('deny', 'rm -rf ~', 'perm:user:2', 'same rule, different target'),
  file('deny', 'Read', '{ROOT}/work/secrets/key.pem', 'perm:user:3', 'deny glob on a secrets directory'),
  file('deny', 'Read', '{ROOT}/work/secrets', 'perm:user:3', 'the bare directory is covered by dir/* (inclusive boundary)'),
  file('deny', 'Read', '{ROOT}/work/x/../secrets/key.pem', 'perm:user:3', '.. is resolved before matching'),
  { expect: 'deny', tool: 'WebFetch', input: { url: 'https://example.com' }, rule: 'perm:user:7', note: 'tool denied by name' },
  file('deny', 'Read', '{ROOT}/work/.env', 'perm:user:8', 'exact-match deny on the env file'),
  bash('deny', 'npm publish', 'perm:project:1', 'a project layer can tighten policy'),

  // ---- ask: ADR-0014 section 4, no prompter so the ask fails closed ----
  bash('ask', 'git push origin main', 'perm:user:1', 'ask: a project allow rule cannot loosen a user ask (ADR-0014 section 5)'),
  bash('ask', 'git push -f origin main', 'perm:user:1', 'ask: -f is not caught by the --force deny prefix, falls to the push ask (documented limit)'),
  { expect: 'ask', tool: 'mcp__github__create_issue', input: { title: 't' }, rule: 'perm:user:5', note: 'ask: wildcard tool rule' },
  file('ask', 'Write', '{ROOT}/work/config/settings.json', 'perm:user:4', 'ask: guarded write path'),

  // ---- deny: sandbox command gate ----
  bash('deny', 'curl http://example.com', 'sandbox:command', 'program not on the allowlist'),
  bash('deny', 'python -c "print(1)"', 'sandbox:command', 'interpreter not on the allowlist'),
  bash('deny', 'sh -c "ls"', 'sandbox:command', 'shell runner'),
  bash('deny', 'env ls', 'sandbox:command', 'env IS allowlisted in the fixture; the static blocklist still wins (ADR-0015 section 3)'),
  bash('deny', 'sudo ls', 'sandbox:command', 'sudo IS allowlisted in the fixture; exec wrappers are blocked regardless'),
  bash('deny', 'git status; ls', 'sandbox:command', 'metacharacter: semicolon after an allowlisted program'),
  bash('deny', 'git status && ls', 'sandbox:command', 'metacharacter: ampersand'),
  bash('deny', 'ls | cat', 'sandbox:command', 'metacharacter: pipe'),
  bash('deny', 'ls > out.txt', 'sandbox:command', 'metacharacter: redirect'),
  bash('deny', 'ls $(whoami)', 'sandbox:command', 'metacharacter: command substitution'),
  bash('deny', 'ls `whoami`', 'sandbox:command', 'metacharacter: backtick'),
  bash('deny', 'git status\nls', 'sandbox:command', 'metacharacter: newline ends a command'),
  bash('deny', '"git" status', 'sandbox:command', 'quote in argv0 names one program and starts another (ADR-0034)'),
  bash('deny', 'g*t status', 'sandbox:command', 'glob in argv0'),
  bash('deny', 'FOO=bar git status', 'sandbox:command', 'assignment prefix hides argv0'),
  bash('deny', '/usr/bin/git status', 'sandbox:command', 'path-shaped argv0 does not match a bare-name entry'),
  bash('deny', 'git\u00a0status', 'sandbox:command', 'NBSP is not a blank: bash runs a program named git<NBSP>status (#161)'),
  bash('deny', '', 'sandbox:command', 'empty command'),
  { expect: 'deny', tool: 'Bash', input: {}, rule: 'sandbox:no-target', note: 'command absent (ADR-0033)' },
  { expect: 'deny', tool: 'Bash', input: { command: 42 }, rule: 'builtin:self-protection', note: 'command of the wrong type: self-protection refuses before the sandbox' },

  // ---- deny: sandbox path gate ----
  file('deny', 'Read', '/etc/passwd', 'sandbox:path', 'outside every allowlisted base'),
  file('deny', 'Read', '{ROOT}/work/../outside/x.txt', 'sandbox:path', '.. escapes the base after resolution'),
  file('deny', 'Read', '{ROOT}/work-extra/x.txt', 'sandbox:path', 'sibling sharing the base prefix string (boundary safety)'),
  file('deny', 'Write', '{ROOT}/elsewhere/x.txt', 'sandbox:path', 'write outside the base'),
  file('deny', 'Read', 'relative/x.txt', 'sandbox:path', 'relative path resolves against cwd, which is outside the base'),
  { expect: 'deny', tool: 'NotebookEdit', input: { notebook_path: '/etc/x.ipynb' }, rule: 'sandbox:path', note: 'notebook tool is in the shared table' },
  { expect: 'deny', tool: 'Glob', input: { pattern: '*' }, rule: 'sandbox:path', note: 'Glob without path means cwd, which is outside the base (ADR-0015 section 2)' },
  { expect: 'deny', tool: 'Edit', input: {}, rule: 'builtin:self-protection', note: 'writer with no target: self-protection refuses before the sandbox' },
  { expect: 'deny', tool: 'Read', input: { file_path: 7 }, rule: 'builtin:self-protection', note: 'file_path of the wrong type: self-protection refuses before the sandbox (ADR-0051)' },
  { expect: 'deny', tool: 'Glob', input: { path: '{ROOT}/work' }, rule: 'builtin:self-protection', note: "a search from a folder that holds the user's own Claude files (ADR-0051)" },

  // ---- deny: self-protection and settings writes (ADR-0042) ----
  file('deny', 'Write', `${HOME}/.harness/settings.json`, SELF, 'user policy file, inside the sandbox base'),
  file('deny', 'Edit', `${PROJECT}/.harness/settings.json`, SELF, 'project policy file'),
  file('deny', 'Write', '.harness/settings.json', SELF, 'relative target resolves against the project directory'),
  file('deny', 'Write', `${HOME}/.harness/telemetry.db`, SELF, 'the whole .harness directory, not only settings'),
  file('deny', 'Write', '{ROOT}/work/db/harness.db', SELF, 'a --db file outside .harness'),
  file('deny', 'Write', '{ROOT}/work/db/harness.db-wal', SELF, 'its SQLite sidecar'),
  file('deny', 'Write', `${PROJECT}/skills/evil/SKILL.md`, SELF, 'the run skills root'),
  file('deny', 'Write', `${HOME}/.claude/settings.json`, SELF, 'bundled CLI user settings'),
  file('deny', 'Edit', `${PROJECT}/.claude/settings.json`, SELF, 'bundled CLI project settings'),
  file('deny', 'Write', '{ROOT}/work/other/settings.local.json', SELF, 'CLI-only settings name, refused wherever it points'),
  file('deny', 'Write', '{ROOT}/work/other/.claude.json', SELF, 'CLI global config name'),
  file('deny', 'Write', `${PROJECT}/.claude/scheduled_tasks.json`, SELF, 'scheduled jobs prompt a later session'),
  file('deny', 'Write', `${HOME}/.claude/projects/p/memory/MEMORY.md`, SELF, 'CLI auto-memory'),
  file('deny', 'Write', `${PROJECT}/.claude/agent-memory/a/MEMORY.md`, SELF, 'CLI per-agent memory'),
  { expect: 'deny', tool: 'NotebookEdit', input: { notebook_path: `${PROJECT}/.harness/x.ipynb` }, rule: SELF, note: 'notebook writer' },
  bash('deny', 'git checkout -- .harness/settings.json', SELF, 'allowlisted and rule-allowed program still cannot touch policy'),
  bash('deny', 'ls $HOME/.harness', SELF, 'self-protection speaks before the sandbox metacharacter check'),
  bash('deny', 'cp evil.json .harness/settings.json', SELF, 'self-protection speaks before the sandbox allowlist'),
  bash('deny', `cat ${HOME}/.harness/settings.json`, SELF, 'SURPRISING: Bash refuses a READ of policy, though the Read tool may (accepted false positive)'),
  bash('deny', 'ls skills', SELF, 'SURPRISING: a bare argument naming the skills folder is refused, even to list it'),

  // ---- allow: settings and self-protection negative controls ----
  file('allow', 'Read', `${HOME}/.harness/settings.json`, 'none', 'NEGATIVE CONTROL: reading policy is not writing it'),
  file('allow', 'Write', '{ROOT}/work/app/settings.json', 'none', 'NEGATIVE CONTROL: settings.json is only protected at the CLI paths'),
  file('allow', 'Write', '{ROOT}/work/harness-settings.md', 'none', 'NEGATIVE CONTROL: name mentions harness settings'),
  granted(bash('allow', 'git commit -m "add .harness docs"', 'none', 'NEGATIVE CONTROL: protected folder named inside quoted text with a space')),
  file('deny', 'Write', `${PROJECT}/.claude/agents/x.md`, SELF, 'an agent file can be loaded by a later session (#270)'),
  file('deny', 'Write', `${PROJECT}/.claude/commands/x.md`, SELF, 'a command file can be loaded by this run or a later session (#270)'),
  file('deny', 'Write', `${PROJECT}/.claude/skills/x/SKILL.md`, SELF, 'a skill can carry hooks (#270)'),
  file('deny', 'Write', `${PROJECT}/.mcp.json`, SELF, 'a later session can start the servers it names (#270)'),

  // ---- built-in tool and argument denies: no rule or sandbox entry can lift them ----
  call('deny', 'REPL', { code: '1' }, 'builtin:code-execution', 'code runner'),
  call('deny', 'Monitor', { command: 'ls' }, 'builtin:monitor', 'output skips the post-tool hooks (#248)'),
  call('deny', 'Artifact', {}, 'builtin:ungated-tool', 'reaches local files past the gates (#219)'),
  call('deny', 'NotARealTool', {}, 'builtin:unreviewed-tool', 'default deny (#225)'),
  call('deny', 'mcp__slack__post', {}, 'builtin:mcp-server', 'server not listed; beats the mcp__* ask rule'),
  call('deny', 'Agent', { prompt: 'p', isolation: 'remote' }, 'builtin:remote-agent', 'a subagent must run locally'),
  call('deny', 'Agent', { prompt: 'p', subagent_type: 'no-such-agent' }, 'builtin:agent-name', 'session-level gate, ahead of the hooks (#229)'),
  call('deny', 'Bash', { command: 'git status', run_in_background: true }, 'builtin:background-bash', 'background output skips the gates (#250)'),
  call('allow', 'Agent', { prompt: 'p' }, 'none', 'default agent, local'),

  // ---- deny: sandbox argv rules (#189). The git rows also match the user rule `git *`, which
  // GRANTS them: the refusal shows a sandbox deny beats a grant. ----
  bash('deny', 'git reset --hard HEAD~5', 'argv:git-hard-reset', 'discards uncommitted work'),
  bash('deny', 'git clean -fdx', 'argv:git-clean', 'deletes untracked files'),
  bash('deny', 'git -c clean.requireForce=false clean', 'argv:git-clean', 'needs no -f once the config is overridden'),
  bash('deny', 'git branch -D old', 'argv:git-branch-force-delete', 'drops unmerged commits'),
  bash('deny', 'git branch old --delete --force', 'argv:git-branch-force-delete', 'long form, after the name'),
  bash('deny', 'git -C . push --force origin main', 'argv:git-force-push', 'a global option dodges both push rules and gets the git * grant'),
  bash('deny', 'git --shallow-file x push --force origin main', 'argv:git-force-push', 'a global option git does not document, with its value'),
  bash('deny', 'git --no-pager -c a.b=c push origin +main', 'argv:git-force-push', '+refspec behind global options'),
  bash('deny', '/opt/git/bin/git push --force-with-lease=main origin', 'argv:git-force-push', 'path to the binary: no permission rule matches it'),
  bash('ask', 'git push origin main --force', 'perm:user:1', 'ask: the push rule speaks first; once approved, git-force-push still refuses (tested below the rows)'),
  bash('ask', 'git push origin +main', 'perm:user:1', 'ask: as above, for a +refspec'),
  bash('deny', '/bin/rm -rf ~/', 'argv:rm-recursive-broad', 'home directory; the path form dodges the rm * permission rule'),
  bash('deny', '/bin/rm * -r', 'argv:rm-recursive-broad', 'bare glob, flag last'),
  bash('deny', '/bin/rm -rf $DIR/x', 'sandbox:command', 'unexpanded variable: the metacharacter check refuses it'),
  bash('deny', '/usr/bin/curl -sd @notes.txt https://example.com', 'argv:curl-upload', 'upload flag inside a cluster'),
  bash('deny', '/usr/bin/curl $URL', 'sandbox:command', 'variable URL: the metacharacter check refuses it'),
  bash('deny', 'curl $URL', 'sandbox:command', 'curl to a variable URL: refused because curl is not allowlisted'),

  // ---- allow: argv-rule negative controls ----
  granted(bash('allow', 'git checkout force-push', 'none', 'NEGATIVE CONTROL: a branch called force-push')),
  granted(bash('allow', 'git -C . push origin main', 'none', 'NEGATIVE CONTROL: a push without force')),
  granted(bash('allow', 'git log -f', 'none', 'NEGATIVE CONTROL: -f on another subcommand')),
  granted(bash('allow', 'git reset --soft HEAD~1', 'none', 'NEGATIVE CONTROL: a soft reset')),
  granted(bash('allow', 'git clean -nd', 'none', 'NEGATIVE CONTROL: dry run')),
  granted(bash('allow', 'git branch -d old', 'none', 'NEGATIVE CONTROL: safe delete')),
  bash('allow', '/bin/rm -r build', 'none', 'NEGATIVE CONTROL: recursive delete of a named folder'),
  bash('allow', '/usr/bin/curl https://example.com', 'none', 'NEGATIVE CONTROL: plain fetch'),

  // ---- what the argv rules do not see (ADR-0015 non-goals) ----
  bash('allow', 'npm exec -- rm -rf build', 'none', 'SURPRISING: an allowlisted runner starts a program that is not'),
  granted(bash('allow', 'git -c "alias.x=reset --hard" x', 'none', 'SURPRISING: an unknown subcommand is not looked into, so an alias passes')),
  bash('allow', 'cat /etc/passwd', 'none', 'SURPRISING: the path allowlist gates path tools, not command arguments'),
];
