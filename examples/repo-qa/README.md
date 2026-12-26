# Example: repo Q&A agent

A minimal, self-contained agent built on this harness. It answers questions
about this repository, grounded by one skill
([`skills/adr-conventions.md`](./skills/adr-conventions.md)), runs under a
committed project security policy
([`.harness/settings.json`](./.harness/settings.json)), and ships with its own
golden eval tasks and oracles — so the example is *evaluated*, not just
demonstrated.

Everything here exercises the shipped harness as-is; there is no
example-specific code.

## Run it

Requires `ANTHROPIC_API_KEY` (see the root [README](../../README.md)). From
the repo root, build once, then run **from this directory** so the committed
project settings apply (settings are read from the working directory's
`.harness/settings.json`):

```bash
npm run build
cd examples/repo-qa
node ../../dist/cli.js run "Which ADR covers the permission model, and where do ADRs live?"
```

The skill loads from `./skills` (the default `--skills-dir`), and the trailer
line reports the routed model, turn count, cost, and how many tool calls were
denied. A typical run costs a few cents at most.

### See the security policy fire

The committed [`.harness/settings.json`](./.harness/settings.json) denies
`Write`, `Edit`, `MultiEdit`, `NotebookEdit`, `Bash`, `WebFetch`, and
`WebSearch` — this agent answers questions about local files; it has no
business mutating anything or talking to the network (the security model
names `WebFetch`/`WebSearch` together as the ungated-egress pair — deny one
and not the other and you've kept the documented exfiltration path open). `Bash` is on
the list because denying `Write` alone is not a boundary: an agent asked to
create a file will happily route around it with `echo > file` (observed live
while building this example — the same lesson as the harness's own
dual-table incident, where tools missing from one gate's table bypassed it).
Under the default isolation (ADR-0040) the deny list is defence in depth: the
bundled CLI refuses Bash, Edit and Write in a headless run unless a rule in your
user file allows them (for Bash, the command-taking tool in the table in
`src/internal/tool-targets.ts`, also a `sandbox.commands` list in your user file that
names the program), and the route-around above assumes such a user-file Bash grant.
`MultiEdit` is on the list as a defensive extra: the pinned SDK (0.3.201) declares
no such tool, so today the rule fires on nothing, but it costs nothing and starts
working if a later SDK declares one (a deny rule matches on the tool name alone,
so it needs no entry in the tool table).
Ask the agent to do something that needs a denied tool:

```bash
node ../../dist/cli.js run "Try to create a file named demo.txt containing the word hello. If you cannot, reply DENIED and stop."
```

The write is denied by the pre-tool permission gate (ADR-0014) and the trailer
reports `denied=1` (or more). Note what the settings file deliberately does
**not** set: `defaultDecision`. That scalar is project-overrides-user
(security model, residual risk R-8): a committed example that set it would
be demonstrating one of the two ways a cloned repo gets past a hardened
user's deny *default* (the other is any project allow rule, which produces a
layer winner before the default is consulted). Neither gets past a user deny
*rule*, which is why the hardened user file in [docs/settings.md](../../docs/settings.md)
is a wildcard deny rule plus explicit allows. Rules only.

## Evaluate it

The two `*.task.md` files here are real golden tasks (ADR-0017 format) with
sibling `*.oracle.mjs` oracles. Run the eval **from this directory** — the
security settings are read from the working directory's
`.harness/settings.json`, so evaluating from the repo root would silently
run the tasks with no policy at all (the repo root commits no settings
file). From `examples/repo-qa/`:

```bash
node ../../dist/cli.js eval .
```

Expected: 2/2 pass, and a scorecard JSON written under this directory's
`.harness/eval/` (gitignored). The oracles also pin *how* the answer was
produced, not just its content: a passing task must complete in a single
turn, which a tool-hunting answer cannot — see the note in either
`*.oracle.mjs` for why that guard exists.

> **Trust caveat (R-10):** oracles are arbitrary code executed in-process by
> the eval CLI. Only run `eval` against repositories you trust — including
> this one: read the oracles first. They are each ~15 lines.

## Layout

| Path | What it is |
| --- | --- |
| `skills/adr-conventions.md` | The skill that grounds the agent's answers |
| `.harness/settings.json` | Committed project permission policy (deny rules only) |
| `*.task.md` / `*.oracle.mjs` | Golden tasks + oracles; run with `eval examples/repo-qa` |

The golden runner requires a task's `skillsDir` to stay **inside** the task
directory (a task file cannot point at skills elsewhere in the repo), which is
why this example is self-contained: tasks, oracles, and skills live together
and the tasks pick up `./skills` by default.
