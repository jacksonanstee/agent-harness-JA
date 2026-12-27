# ADR-0051: keep the agent out of the user's own Claude files

- **Status:** Proposed
- **Date:** 2026-12-25
- **Requirements:** owner ruling 24/12/2026; security-model R-11, R-23, R-31, R-32, R-34.
- **Amends:** ADR-0042 (self-protection now refuses reads too, for these files), ADR-0048 (the same list joins `--os-sandbox`); notes in ADR-0011, 0020, 0037, 0046 and 0050. **Relates to:** ADR-0040 (settings isolation), ADR-0044.

## Context

On 24/12/2026 the owner ruled that the agent must not be able to read or change his Claude files. That means `~/.claude`, `~/.claude.json` and its copies, the folder his `CLAUDE_CONFIG_DIR` names, the macOS Keychain (where the CLI saves its login), and Claude's logs and app data.

The harness did not do that. At commit 83e6fc9 its hooks checked no read of `~/.claude`, and checked a write only for some subfolders and a short list of names (READ and OBSERVED, `tasks/wave-2026-12-23/reviews/claude-files-routes.md`). A granted command such as `node *` or `git diff *` let a script, or git, reach the whole folder. A check on the words of a call cannot see what a program does once it runs. Only the operating system can.

## Decision

The places are `~/.claude`, the folder the user's `CLAUDE_CONFIG_DIR` names, and one list in code (`CLAUDE_ELSEWHERE`, `src/security/self-protection.ts`): `~/Library/Keychains`, `~/Library/Application Support/Claude`, `~/Library/Logs/Claude`, `~/.config/Claude`, `~/.config/anthropic` and the CLI's two log folders (`~/Library/Caches/claude-cli-nodejs`, `~/.cache/claude-cli-nodejs`). `.claude.json` and its copies are covered by name. The hook always closes them; `operatorClaudeFiles` (`src/security/claude-files.ts`) hands the same places to the other three layers, and adds the places that links in these folders lead to (**Links**, below), which the hook gets too.

**D1. The pre-tool hook (`security/self-protection`), every platform.** It now refuses a read, not only a change, of a private folder or file: by Read, Grep, Glob and the other path tools, and by a Bash command whose words name one. A Grep or Glob search from a folder above a private one is refused too. It takes the other folders in a new input, `privateDirs`, so a caller who builds the roots passes them. It follows a `cd` written out in the command, several in a row too, and a link, whether the command makes it (`ln -s ~ h`) or it is there already. It reads `$HOME`, `~`, `$PWD` and `$(pwd)` as the folders they are. It refuses a word whose wildcards or braces can come to one of these places, and the program `security`, which reads the Keychain, but for its verbs `find-key`, `find-identity` and `find-certificate`. It still reads text: a folder worked out as the command runs (any other variable, a loop), a script's own paths, and a Bash command that copies or searches a whole folder above one of these places are not seen (R-23).

**D2. The CLI's own deny rules, every platform.** The session sends `Read(...)` and `Edit(...)` deny rules for the same places in the settings it gives the child (`claudeFilesDenyRules`, `buildChildSettings`). Only the main session gets them, not the judge, the adversary or the reviewer. A child with no setting source also gets `disableAllHooks: true`: no hook command or plug-in found in its config folder runs, the harness's own callbacks do. A project's own `.claude` folder is not listed.

**D3. A block around the CLI (macOS).** `/usr/bin/sandbox-exec` starts the whole CLI, so every program the agent starts inherits the block (`src/security/claude-files-block.ts`). The block:

- refuses reads and writes of `.claude*` directly in the home folder, in any letter case, and of the other places on the list;
- refuses writes to `~/.harness`, except the CLI's own config folder, and every connection to a Unix socket in it, that folder included; refuses writes to the harness's own code when it lies outside the working folder;
- refuses files and Unix sockets of the user's other Claude sessions: everything named `claude…`, `cc-…` or `tmux-…` (any letter case) directly in `/private/tmp`, and in the folders the user's `CLAUDE_CODE_TMPDIR` and `XDG_RUNTIME_DIR` name. A working folder that lies among them stays open; one that holds them, such as `/tmp`, opens none of them. The CLI gets a temporary folder of its own, `/private/tmp/agent-harness-<uid>` (mode 0700);
- refuses `.screen` in the user's temporary folder: a `screen` server, like tmux's, starts programs outside the block;
- refuses moving or cloning a folder above any of those, or a link on the way to one. Where such a folder is missing, nothing can be put in its place: the next run would follow a link left there;
- refuses the ways it knows to have a program started outside it (`job-creation`, `file-mount`, `lsopen`, Apple events), signalling or taking control of a process outside it, and typing into the terminal the harness runs in.

Everything else stays open. It is **on by default for `run` and `eval`** on macOS. It is off with `--no-claude-files-block`, with `--os-sandbox`, and when `sdk.settingSources` holds `user`. A library caller of `createSession` gets it only with `claudeFilesBlock: true`.

A block that cannot hold stops the run with exit 2, before the SDK is loaded: `refusing to run: <refusal>; use --no-claude-files-block to run without the block`. To find that out the harness starts the block for real and asks it for each closed folder and for `~/.claude.json`. The same goes for the block of the judge's or the adversary's CLI, below, when the command starts one. The advice is left out where the flag would not help: when the CLI's config folder cannot be made, and when the block would close that folder, where the refusal names `CLAUDE_CONFIG_DIR` instead. If the block stops holding later, where a session starts, the command ends with exit 2, and `eval` writes no scorecard.

**Links.** At the start the harness looks for links in the closed folders and puts the place each one leads to on the list, links behind links too. It reads names and link targets, never a file. These stay open even when a link leads there:

- the home folder, the working folder and what is in it, and every folder above either;
- system folders and what is in them: `/System`, `/Library`, `/Applications`, `/usr`, `/bin`, `/sbin`, `/lib`, `/lib64`, `/etc`, `/opt`, `/dev`, `/proc`, `/sys`, `/run`;
- the CLI's own config folder and the harness's own code, what is in them and above them;
- `/tmp` and the user's temporary folder themselves, and what is above them.

Links in a Python environment are not followed. In each closed folder the search stops at 200 places, or after about 40,000 folders, fewer when they hold many files or links. What it has not reached by then stays open, and a start line says so.

**A run stops when the CLI drops its settings.** One value of a wrong type makes the CLI leave out the whole settings object it was sent, the deny rules with it; a bad entry in a list is left out alone. The CLI reports both with the same message, and at that message the harness kills it and the run ends with exit 2 (`SettingsNotInEffect`). That holds for every source the run loads, so one bad entry in a project file it was told to load stops it too.

**The harness's own process is not in the block.** So it must not follow what the agent could have swapped. `eval` loads every oracle and every skills folder before the first session. A `.harness` folder, a scorecard folder or a database inside the project that is a link is refused.

**D4. `--os-sandbox`.** The same places go into the CLI sandbox's `filesystem.deny` and `credentials.files` (ADR-0048). This covers shell commands only, not the CLI's own file tools; D1 and D2 cover those. Two more settings go with it. `allowAppleEvents: false`: an app that a command starts would run outside the sandbox. In `managedSettings`, a second lock, so that a user's settings file cannot open a path or a command again; the first is `osSandboxRefusedKeys`, and the CLI ignores the second on a Mac with an administrator's settings.

**The CLI's config folder.** The block cannot close the folder the CLI itself needs, so for `run` and `eval` the child gets `~/.harness/claude-config`, set in `CLAUDE_CONFIG_DIR` for the length of the command and put back afterwards. A `CLAUDE_CONFIG_DIR` the user set is kept only when it lies strictly inside `~/.harness`. Any other one is replaced, its folder joins the closed list, and one line says so: `[harness] CLAUDE_CONFIG_DIR: the agent gets ~/.harness/claude-config; the folder you named is closed to it`. When `sdk.settingSources` holds `user`, the variable stays as it is. A run is refused (exit 2) when its working folder lies in a closed folder, and when `~/.harness/claude-config` is a link that leads out of `~/.harness`. `review-catch` and `redteam` keep the config folder they had. No login is lost: `run` and `eval` already need `ANTHROPIC_API_KEY`.

**The CLI beside the agent's.** The judge in `run` and the adversary in `eval --challenge` are calls to a second CLI, which has the API key. The agent's programs can write `~/.harness/claude-config`, the project and folders on the user's `PATH`, and that CLI would load or start what they left there. So with the block on it starts in a block of its own, with an empty folder of its own, `~/.harness/judge-config-XXXXXX` (mode 0700), as its config, working and temporary folder. The agent's block closes that folder to the agent, and its own block closes `~/.harness/claude-config` to it. Its `PATH` is `/usr/bin:/bin:/usr/sbin:/sbin`. The folder is made only when the command starts such a CLI, and removed when the command ends, by Ctrl-C too. Without the block that CLI keeps the agent's config folder, the project as its working folder and the user's `PATH`, so what the table below shows as "before" still holds (**Limits**). A library caller that wants the block and a judge names that folder itself, in `claudeFiles.judge` and in `claudeFiles.folders`; without it the session is refused.

**What a run says.** Each run prints exactly one of these lines on stderr:

- `[harness] Claude files: closed to the agent's tools and to every program it starts (macOS)`
- `[harness] Claude files: closed to the agent's tools and, by --os-sandbox, to its shell commands`
- `[harness] Claude files: closed to the agent's tools; a script it runs can still reach them (REASON)`, where REASON is `--no-claude-files-block`, `sdk.settingSources holds "user"` or `no block on linux` (the platform's name)

"Every program it starts" has the limits below. Where the search for links stopped early, one more line follows: `[harness] Claude files: too many files or links in them to follow every link; a place that one leads to may be open`.

## What was observed

All on made-up files under a made-up home, keyless, with no paid call. Reports are in `tasks/wave-2026-12-23/reviews/` (gitignored).

| What was run | Result | Where |
|---|---|---|
| Plain `sandbox-exec`, 25/12/2026: direct reads, a node script, `cd` then read, search from above, other letter case, the four macOS spellings, a link, a new hard link, renaming the folder, writing, deleting | Refused | `../claude-files-design.md` |
| The same: a hard link made before the run | Got through | the same |
| The same: renaming, swapping or cloning a parent folder | Got through until the block named the folders above | the same |
| The CLI's deny rules, 200 runs | The Read and Edit pair stopped Read, Edit, Write, NotebookEdit, Grep and Glob into the folder, even when a hook, an allow rule or bypass mode said yes | `claude-files-deny-rules.md` |
| The same rules against Bash | Refused `cat`, `grep` of a file and `git diff --no-index`. `node`, `python`, `sh -c` and `grep -r` of a parent got through | the same |
| `--os-sandbox` with the list in `filesystem.deny` and `credentials.files`, 45 commands | Only the hard link made before the run returned a protected file | `claude-files-sandbox-reads.md` |
| Plain `sandbox-exec` with the temporary-folder lines, made-up folders and sockets, each with a control that succeeded | Listing, reading, writing, moving, cloning and connecting refused. A refusal of the file alone did not stop a connection to a socket | `claude-files-build-tmpdir.md`; cloning: `claude-files-block.mac.test.ts` |
| The real CLI with a temporary folder of its own, the shared one closed | Ran, and put nothing in the shared folder. Without one it exits 1 | the same |
| Node 26.15.0, outside any block: `SIGUSR1` | Opened the inspector; with a listener it did not | `claude-files-design-security.md` |
| Plain programs in the block, 25/12/2026: 77 file routes to the closed places and 11 everyday jobs, each with a control | Refused, and worked. Seven other routes were open; all are closed since | `claude-files-build-profile.md` |
| macOS's `security`, a made-up item in a throwaway keychain, first version of the block | Found outside, not inside: closing the Keychain folder also closes the lookup through macOS's service | the same |
| `ps -Eww`, and the kernel asked directly, about a made-up node program outside the block | Its environment could be read. No line of the profile stops the second. Apple's own programs are hidden | the same |
| The real CLI (mock API), a script the operator allowed, made-up `~/.claude` and `~/.claude.json` | Without the block it read and changed them. With it: `Operation not permitted`, and the run finished normally | `claude-files-build-session.md` |
| The same, one entry of a wrong type in the settings sent | The model read the hidden file. With the stop, no request was sent | the same |
| The harness's own `run` with the block | Exit 0. A stop inside the block: exit 2, nothing left running | the same |
| The real CLI (mock API) in the block as it is now, 151 ordinary jobs against a run without it, 27/12/2026 | 148 the same. The other three are one job, the agent's own `ps`, in three settings | `claude-files-26-block.md` |
| macOS's `screen`, a session outside the block | It listed and obeyed from outside; inside, both were refused | the same |
| The judge's and the adversary's CLI (mock API), before: an `env` block and a plug-in planted in the shared config folder | The request, API key included, went to the planted address, and the plug-in's code ran outside the block | `claude-files-26-judge.md` |
| The same, before: a planted `security` first on `PATH` | Started twice a call, outside the block, with the API key in its environment | the same |
| Both again with the folder, the block and the `PATH` above | The request went to the right address. Nothing planted ran | the same |

The `SIGUSR1` row is why the block refuses signals to outside processes and the `run` and `eval` entry installs a listener: a script that signalled the harness could otherwise have asked its inspector, which is in no block, to read for it (REASONED; not run inside the block).

**Not run:** a list of attempts to reach the folder with the real CLI inside the block (an automatic check refused that run). A debugger (`lldb -p`), `mdimport -t`, `launchctl setenv` and a disk that tells letter case apart. The Keychain's own git helper. Linux and Windows. The tests that start the real block are skipped off macOS, so CI has never run them; a developer's Mac does.

## Not chosen

- **The hook and the deny rules alone.** Both read the words of a call, and a script gets round them (the rows about Bash above).
- **`--os-sandbox` for every run.** It covers shell commands only, not the CLI's own file tools, and a command in it has no network: a bigger change to what a run can do than closing these folders.
- **A container, a virtual machine or a macOS user of its own.** Each would close more, and could cover Linux. The user would have to set it up, and the agent would lose the programs and logins of the user's own account (REASONED, not tried).

## Consequences

- Any Bash text that names `~/.claude` or writes `$CLAUDE_CONFIG_DIR` is refused, harmless commands and commit messages too. The refusal says how to get such text into a file or a commit.
- A Grep or Glob search from a folder above a private one is refused. So are a wildcard that can come to one (`ls ~/Library/*`, `cat ~/.*rc`), the program `security`, more than 100 `cd`s in one command, a `cd` to another user's folder (`~name`) or to `~-`, the project's own `.claude/…` after a `cd` down and up again, a command that takes more than 10 seconds to check, and, near one of these places, a word whose braces stand for more than 256 words with more braces still to write out. Text that only holds a comment, a lone `/` or `~` between words, or a line that starts with the word `security` is not refused for that, though some such text still is: a quoted `'/'` beside a `**` pattern, for one.
- A long output the CLI saved in a private folder, its config folder included, cannot be read again. Run a narrower command, or write the output to a file in the project.
- Run records, transcripts included, land in `~/.harness/claude-config` for `run` and `eval`, not in `~/.claude/projects`. Old ones are not moved.
- With `project` or `local` in `sdk.settingSources` but not `user`, what `~/.claude.json` holds for that project does not count: a server added for it does not start, an approved `CLAUDE.md` import from outside it is not read, and a plug-in in its `.claude/skills` does not load, since the folder counts as not trusted (RUN with the real CLI and a mock API). The servers in its `.mcp.json` still start.
- The harness does not start with its working folder inside a closed folder, nor, with the block, with the user's folder being `/`.
- `ps` and `top` do not work inside the block, nor do `su`, `sudo` and `crontab`: they are set-uid, and macOS starts none from inside a sandbox. `pgrep` works.
- A place a link leads to is closed whole. One link in `~/.claude` to `~/.npm` closes all of `~/.npm`, and the agent cannot start a program such a link names. The harness still loads its own skills from a folder that is linked there too; the agent cannot read them.
- A `.harness` folder, a scorecard folder or a database inside the project that is a link is refused, a link the user made too.
- With `XDG_RUNTIME_DIR` set, the CLI runs without its messaging socket.
- With the block on, the judge's and the adversary's request names their own folder as the working folder, not the project. The judge's rates were measured without the block, so with the old request (ADR-0036); whether a verdict changes was not measured.
- A folder on the way to a closed place cannot be made during a run. A tool that wants to make `~/.cache` or `~/.config` on a Mac that has none fails until the user makes it.
- A start takes longer. Looking for links takes about 0.25 s in a `~/.claude` of 6,600 folders, and at most about 1.3 s for each closed folder. Each time the harness starts the block to try it takes 0.1 to 0.5 s: twice in `run`, four times with a judge; once in `eval`, twice with `--challenge`, and once more for each task.
- Entries of `PATH` inside a closed folder are dropped for the child. A `TMPDIR` among the other sessions' files is replaced by the child's own folder.
- The block does not start with a working folder that is itself one of the other sessions' folders in `/private/tmp`.
- Saved Keychain passwords are out of reach inside the block. A `git push` over https that needs one fails (RUN with a stand-in for git's helper), and so should `gh` with its login in the Keychain (INFERRED). `gh` with its login in its own file works.
- A program that starts its own sandbox fails inside the block, an `agent-harness-ja run` started by the agent included. Swift builds need `--disable-sandbox`; Chromium needs `--no-sandbox`.
- With the block, the agent cannot signal a process outside it.
- With `--os-sandbox` the block is off. The CLI's own programs then run in no sandbox, and only D1 and D2 cover its file tools. Some of the CLI's own shell helpers that live in its config folder stop working (OBSERVED in the sandbox report).

## Limits

- **Linux has D1 and D2 only.** A script the agent runs can read and change these files, and a Bash command over a whole folder above them can read them. So can any run whose line says `a script it runs can still reach them`.
- A program that already runs outside the run (Docker, ssh to this computer, a tmux server whose socket is not in `/private/tmp`) is not in the block.
- Something a script leaves for the user to run later (a shell start file, a LaunchAgent, a git hook, a project's own `.claude` folder, a change to the project's own code) is not in the block when it runs.
- Without the block, a command that starts the user's own `claude` can reach his folder through it.
- Another config folder of the user's, such as `~/.claude-work`, is closed by the block only, by its name. The hook and the deny rules do not know it, and links in it are not followed.
- A word of a command with a blank in it is read as text when its braces stand for too many words: a way out of the folder in it is not seen.
- A hard link made before the run still reads.
- Without the block (Linux, or a Mac where it is off), `WebFetch` of a `file:` address and the arguments of MCP tools are not checked against this list.
- A copy that already exists elsewhere is not closed, a Time Machine disk included. Nor is the target of a link that **Links** leaves open, or of one the user makes during a run.
- Where a link in `~/.claude` goes through a link in the project, or straight into the project, the agent can change what lies there, and the user's own Claude would read it.
- A script can still learn which programs run, their arguments, and the environment of any that is not Apple's own.
- A `screen` other than macOS's, a `SCREENDIR`, and a tmux server under `TMUX_TMPDIR` are not closed.
- Ctrl-C while the judge or the adversary waits for the model can leave that CLI running, in its block, until it gives up (about 3 minutes, timed once). A run that is killed outright (SIGKILL) also leaves its `judge-config-XXXXXX` folder behind.
- The check for a linked `.harness`, scorecard folder or database comes just before the harness writes. A program that swaps the folder in between has the harness write its own files elsewhere (the database, or a scorecard named by the second); nothing is read back.
- A script can read the `judge-config-XXXXXX` folder of another run while that one is going.
- An `eval` oracle runs outside the block. One that runs what the agent wrote, its tests say, gives it a way out.
- A script can read `~/.harness`, so also the hash of a closed file that a settings or skills path of the run links to.
- Other secrets in the home folder, and `~/.local/share/claude`, `~/.local/state/claude` and `~/.cache/claude`, are not on the list.
- A folder can still be seen to exist, and a guessed name still answers.
- A script can read and write the CLI's own config folder, `~/.harness/claude-config`, which holds this harness's run records.
- What the user's other Claude sessions keep in `/private/tmp` is closed by the block only. A run without the block shares `/private/tmp/claude-<uid>` with them.
- All harness runs with the block share one temporary folder and one CLI config folder, so the agent of one run can read what another left there.
- The agent is told about these files only by a refusal; no sentence in its system prompt says so.

## Open for the owner

- The default of the block, and the move of the child's config folder, which changes where run records are kept.

## Revisit if

- Linux needs the block.
- Apple takes `sandbox-exec` away, which its own manual calls deprecated. From that day every run with the block stops at its start, with the refusal above.
- CI gets a Mac: the tests that start the real block belong there.
- A later CLI needs something the block refuses.
