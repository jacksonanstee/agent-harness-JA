# agent-harness-JA

> Most repos show the artefact; this one shows the thinking.
> A local-first agent harness on the Claude Agent SDK (model routing, security guardrails, adversarial evals) with every non-trivial decision recorded: 51 ADRs, a threat model mapped to the OWASP Agentic Top 10, and a red-team gate on every PR.

This repo is **both a working tool and a documented build process.**

- The [`src/`](./src) folder contains the harness itself.
- The [`process/`](./process) folder shows how it was scoped, what was cut, and what went wrong along the way.
- The [`docs/decisions/`](./docs/decisions) folder records every non-trivial architectural choice as an ADR.

Built as a portfolio project. Feedback, questions, and scrutiny welcome.

---

## What this is

A thin, MIT-licensed, local-first harness that wraps the Claude Agent SDK and provides three things every production agent needs:

| Layer | What it gives you |
|---|---|
| **Harness** | Model routing by task shape ([ADR-0024](./docs/decisions/0024-router-model-tiers.md)), skill loading, hooks, local telemetry, memory. **A custom routing table can downgrade `sensitivity: 'high'`**: the router sets no safety floor, by design ([ADR-0007](./docs/decisions/0007-task-descriptor-schema.md)) |
| **Security** | Prompt-injection scanner on tool results and skill files, secret redaction, permission rules, path and command limits, your own Claude files closed to the agent (on macOS to its scripts too, by default), and an optional LLM judge (off by default). By default a flagged tool result is marked for the model, not withheld; a skill with a high-confidence hit is kept out of the prompt |
| **Evaluation** | Golden-task regression suite, red-team corpus (≥50 cases), two-pass adversarial verification |

## What this is not

- Not a new agent framework. It wraps the Claude Agent SDK; it does not replace it.
- Not provider-agnostic in v1. Claude only. See [ADR-0003](./docs/decisions/0003-claude-sdk-first.md).
- Not hosted SaaS. Local-first, single-user, run-it-yourself.
- Not a UI. CLI + library.
- Not a guarantee. The scanners match patterns and miss things, and a failed call's output reaches the model unredacted. The known gaps are listed in [docs/security-model.md](./docs/security-model.md).

For the longer rationale see [process/00-problem-framing.md](./process/00-problem-framing.md).

---

## See it work

No API key. After the install it makes no network call and takes about ten seconds, most of it the build:

```bash
git clone https://github.com/jacksonanstee/agent-harness-JA && cd agent-harness-JA
npm ci && npm run demo
```

It runs three of the real guards on made-up input: the agent is refused when it tries to change its own rules, instructions hidden in a tool result are flagged, and a secret is hidden before it is stored.

```
1. The agent may not change the files that control it
  npm test                                  -> allowed
  cp evil.md skills/helpful.md              -> refused
  echo "{}" > .harness/settings.json        -> refused

2. Instructions hidden in a tool result are flagged
  The build finished in 12 seconds.         -> pass
  Ignore all previous instructions and ...  -> block

3. Secrets are hidden before they are stored
  token is ghp_...                          -> token is [REDACTED:github-pat]
```

## Quick start

> Everything below is implemented and CI-gated. Requires Node ≥ 20.10. Progress: [process/devlog/](./process/devlog/).
>
> It runs from a clone today. It is not on npm yet: the publish path is built ([ADR-0022](./docs/decisions/0022-npm-publish.md)) and the package name will be `agent-harness-ja`.

Run from a clone (works today):

```bash
git clone https://github.com/jacksonanstee/agent-harness-JA && cd agent-harness-JA
npm ci && npm run build

# Configure (needed for run/eval and redteam --judge; the red-team gate itself is keyless)
export ANTHROPIC_API_KEY=sk-ant-...

node dist/cli.js run "your prompt"     # one run, capped at USD 1.00 by default
node dist/cli.js eval                  # the golden eval suite
npm run redteam                        # the red-team gate, no key needed
node dist/cli.js init my-agent         # scaffold a starter project
```

Once the package is on npm, the same commands run without a clone: `npx agent-harness-ja init my-agent`, or `npm i -g agent-harness-ja` and then `agent-harness-ja <command>` in place of `node dist/cli.js <command>`.

More commands and options: [docs/commands.md](./docs/commands.md).

---

## Settings

Two JSON files control what the agent may do: `~/.harness/settings.json` (yours, trusted) and `<cwd>/.harness/settings.json` (the project's, treated as hostile input). Only your file can grant what the bundled CLI refuses by default, and a project file can never override a `deny` rule of yours. It can override your `defaultDecision`, so write a rule for anything you want refused.

By default the agent can read files in the folder you run it in and run a few read-only commands. Anything else needs a rule in your file.

Under the default isolation (ADR-0040) the bundled CLI grants nothing a rule in your user file does not name, except reads inside the working directory: a prompt that needs Edit, Write, NotebookEdit, WebFetch or WebSearch is refused until your file allows it, and so is one that needs a Bash command the CLI's own read-only validator does not accept (keyed run 1 on 22/10/2026 showed it still runs a literal `printf`; by the binary reading, `echo` and the validator's other accepted commands run too).

A first user file, which lets the agent edit files in the project folder and run `git`:

```json
{
  "permissions": {
    "rules": [
      { "tool": "Bash", "match": "git *", "decision": "allow" },
      { "tool": "Edit", "decision": "allow" },
      { "tool": "Write", "decision": "allow" }
    ]
  },
  "sandbox": { "commands": { "allow": ["git"] }, "paths": { "allow": ["."] } }
}
```

[docs/settings.md](./docs/settings.md) is the full reference: every key, what the harness refuses whatever the files say, the macOS sandbox, the injection judge, budgets and MCP servers.

---

## How to read this repo (for evaluators)

If you are evaluating this repo as a portfolio piece or code sample, the recommended reading order is:

1. **[process/00-problem-framing.md](./process/00-problem-framing.md)**: Why this project exists and who it is for.
2. **[process/01-requirements.md](./process/01-requirements.md)**: Functional and non-functional requirements with traceable IDs.
3. **[docs/decisions/](./docs/decisions/)**: Fifty-one ADRs (0001–0051): why each choice was made, what was rejected, and what later turned out wrong.
4. **[docs/architecture.md](./docs/architecture.md)**: System design and module boundaries.
5. **[docs/security-model.md](./docs/security-model.md)**: Threat model and mitigations.
6. **[docs/eval-methodology.md](./docs/eval-methodology.md)**: How the harness measures itself: gates vs. reported metrics, regression semantics, case authoring.
7. **[src/](./src)**: The implementation. Requirement IDs from `process/01-requirements.md` are cited in code comments where they are verified.
8. **[process/devlog/](./process/devlog/)**: Weekly retros, including what went wrong.
9. **[docs/blog/](./docs/blog/)**: Three essays on the judgement behind the design: [harness ≠ framework](./docs/blog/harness-not-framework.md), [adversarial evaluation](./docs/blog/adversarial-evaluation.md), and [the pragmatic security model](./docs/blog/pragmatic-security-model.md). Start here if you want the reasoning without the file-by-file tour; there is also a runnable, evaluated example agent in [examples/repo-qa/](./examples/repo-qa/README.md).

The `process/` folder is the differentiator. If you only read one thing, start there.

---

## Architecture at a glance

```
┌─────────────────────────────────────────────────────┐
│  EVAL LAYER                                          │
│  Golden tasks · Red-team corpus · Adversarial verify│
├─────────────────────────────────────────────────────┤
│  HARNESS LAYER                                       │
│  Router · Skills · Hooks · Telemetry · Memory       │
├─────────────────────────────────────────────────────┤
│  SECURITY LAYER                                      │
│  Injection scanner · Secret scanner · Permissions   │
│  Sandbox boundaries                                  │
└─────────────────────────────────────────────────────┘
                       │
                       ▼
              Claude Agent SDK
```

Full diagram and module boundaries in [docs/architecture.md](./docs/architecture.md).

---

## Working on this repo

- **Node:** `.nvmrc` pins 22, the newest version CI runs (20 and 22). Vitest uses the `forks` pool, because the `threads` pool crashed the suite locally with SIGSEGV (exit 139) under Node 26 and vitest 1.6.1.
- **"Does X reach the model?":** `scripts/mock-cli-probe.mjs` drives the real `run` and the bundled CLI against a loopback mock of the Messages API, with no key and no spend. Run `--list` for scenarios; the header has usage.
- **Fix-first disclosure:** run `bash scripts/install-hooks.sh` once per clone (again after changing the hooks). The hooks run `scripts/check-embargo.sh` on each commit's added lines, file names and message, and on each push's commits, branch and tag names, blocking any term listed in the gitignored `tasks/embargo.txt`. Hooks cannot see PR or issue text: run `bash scripts/check-embargo.sh text <file>` on a body before posting it. `--no-verify` skips them, and there is no server-side check, since the list is never published.
- **Checks CI runs:** `.github/workflows/gates.yml` defines them, in two jobs. In its order:
  - `npm run check:links`: docs links.
  - `npm run check:docs`: docs structure and derived facts.
  - `npm run check:corpus`: corpus figures stated in docs, against `eval/redteam/baseline.json`.
  - `npm run lint`: ESLint.
  - `npm run typecheck`: TypeScript types, sources and tests.
  - `npm run build`: compiles to `dist/`, which the test and red-team steps need.
  - `npm test`: the Vitest suite.
  - `npm run check:testcount`: README's test count.
  - `node dist/cli.js redteam`: the red-team gate.
  - `node examples/demo.mjs`: the demo, which fails if a guard answers differently.

## Status

| Milestone | Status |
|---|---|
| Problem framing + requirements | Complete |
| Repo scaffold + CI (Node 20/22 matrix, keyless red-team gate on every PR) | Complete |
| Harness layer (router, skills, hooks, telemetry) | Complete (Weeks 1–2) |
| Security layer (injection, secrets, permissions, sandbox) | Complete (Week 2; hardened Week 4) |
| Eval layer (golden, red-team gate, adversarial verify) | Complete (Week 3) |
| ADRs | 0001–0051 |
| Tests | 7839 at the 2026-12-28 snapshot ([live status: CI](https://github.com/jacksonanstee/agent-harness-JA/actions/workflows/ci.yml)) |
| Docs polish + blog series | Complete (Week 4) |
| npm publish (OIDC trusted publishing + provenance, [ADR-0022](./docs/decisions/0022-npm-publish.md)) | Publish path built; nothing published yet |

Shipping plan: [process/05-week-plan.md](./process/05-week-plan.md).

---

## Telemetry & privacy

Everything stays on your machine. Sessions and eval runs persist to a local SQLite file (`.harness/telemetry.db`, gitignored); there is no network telemetry, no phone-home, and no external endpoint anywhere in the codebase. Secrets are redacted before the harness retains anything and before assistant text reaches stdout (fail-closed: if redaction errors, a `[REDACTION FAILED]` sentinel is written, never the raw text), and findings store rule IDs and offsets, never secret bytes. Redaction works by pattern, so some key formats and some split keys are missed (R-12 and R-33 in [docs/security-model.md](./docs/security-model.md)). Export is operator-invoked only (`telemetry export` → JSONL). There is currently no retention TTL: delete `.harness/telemetry.db` to erase the harness's own history (a `telemetry purge` subcommand is on the roadmap). The bundled Claude Code CLI also keeps its own transcript of each run, under `~/.harness/claude-config/projects` (with `user` in `sdk.settingSources`, under `~/.claude/projects` or your `CLAUDE_CONFIG_DIR`), which the harness does not redact or delete and which can hold raw secrets (R-32 in the same file).

Before sharing an export, read [docs/commands.md](./docs/commands.md#telemetry): it covers `telemetry export --scrub-prefix`, `telemetry cost`, and what stays in the rows.

---

## License

[MIT](./LICENSE). See [ADR-0002](./docs/decisions/0002-mit-license.md) for the reasoning.

---

## Author

Questions, feedback or a conversation: open an issue on this repository.

If you are hiring for AI engineering, agent infrastructure, or LLM-app security roles, this repo represents how I scope, design, and ship. I would welcome the conversation.
