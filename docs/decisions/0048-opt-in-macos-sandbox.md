# ADR-0048: an opt-in macOS sandbox for shell commands

- **Status:** Accepted
- **Date:** 2026-12-23
- **Requirements:** issue #271; security-model R-31.

## Context

The harness decides whether a shell command may start. It does not control what the command does next. The bundled CLI can run Bash in an operating-system sandbox, which can.

## Decision

1. `run` and `eval` take `--os-sandbox`. It is off by default. There is no task-file field: a task comes from the repository under test, so it must not choose its own containment.
2. With the flag, a Bash command can write only to the working directory and temp, and has no network. It cannot write to the paths self-protection guards.
3. A sandboxed command still needs a permission grant, and the model cannot ask to run one outside the sandbox.
4. The run is refused, exit 2, when:
   - the platform is not macOS;
   - macOS cannot start a sandbox, for example because the harness is already inside one;
   - a settings file the CLI would load has a `sandbox` key. In a user file, `excludedCommands` took commands out of the sandbox.

## Evidence

Bundled CLI 2.1.312 on macOS against a mock API, 3 runs per case unless stated. The writes were tried by a script.

| Case | With the flag | Without it |
|---|---|---|
| Write inside the working directory | worked | worked |
| Write outside it, to `~/.harness`, or to skill, agent and settings files | refused | worked |
| Command with no grant | did not run | not tested here |
| Command that asks to skip the sandbox | still sandboxed | worked |
| `eval`, one task whose script tries the same writes | refused; the task passed | worked, and the settings watch stopped the eval |
| Harness already inside another sandbox | exit 2, no model call | commands ran |
| Connect to or listen on localhost | refused (1 run) | not tested here |

To repeat rows 1 to 4: the `hot-os-sandbox-*` scenarios in `scripts/mock-cli-probe.mjs`. Run them on each SDK bump.

## Limits

- It covers Bash only. Write, Edit, MCP servers and hooks run outside it.
- It does not limit what a command can read. *Amended 25/12/2026 (ADR-0051): except the user's own Claude files, which are now in `filesystem.deny` and `credentials.files`. `--os-sandbox` stays off by default, and turns off the block around the CLI that `run` and `eval` otherwise use on macOS.*
- `CLAUDE.md` in the working directory stays writable. So does `/tmp/claude-<uid>`, which other Claude Code sessions share.
- `Edit(...)` and `WebFetch(domain:...)` allow rules in inherited settings can open more paths and hosts.
- `git clone`, `git init` and package installs that download fail.
- Git cannot write its config file, on purpose: it can name a program for git to run. Commit, `checkout -b`, fetch, pull and push still work (a push over the network does not, as there is none). *Tested 23/12/2026 with git 2.54.0 and a local remote:*
  - `git config <key> <value>`, `git remote add` and `git branch -u` fail and change nothing. Set these up before the run, or push to an address instead of a remote's name.
  - `git checkout -b X origin/main` and `git switch -c X origin/main` create X but exit 1 **without switching to it**, so a commit made next lands on the old branch. Use `git checkout --no-track -b X origin/main` or `git switch --no-track -c X origin/main`, which work.
  - `git push -u` pushes and exits 0, but tracking is not saved. Use `git push origin X`.
  - `git branch -m` renames the branch but exits 128, and `git branch -D` deletes it with a warning. The config file is not updated in either case.
- When the harness runs from its own checkout, `npm run build` fails: self-protection guards `dist` (ADR-0042, D7). *Added 23/12/2026.*
- If the CLI's sandbox fails after the start check, each Bash command is refused, but the run goes on and can exit 0. No warning says that this happened.
- The vendor says its sandbox is not a security boundary. Use a container for untrusted code.

**Not tested:** a connection to an outside host, Linux, Windows, a case-sensitive disk, a working directory equal to the home directory, and paid runs.

## Revisit if

- Someone runs the scenarios on Linux.
- A task needs network access.
