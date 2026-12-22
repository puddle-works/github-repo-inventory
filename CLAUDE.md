<!-- BEGIN swamp managed section - DO NOT EDIT -->
# Swamp

This repository is managed with [swamp](https://github.com/swamp-club/swamp).

## Rules

1. **Search before you build.** To use a behavior the repo already has, run it — `swamp behavior list <keyword> --json` shows its methods and arguments. When building new automation for AWS, APIs, or any external service: (a) search community extensions with `swamp extension search <query>` — prefer `@swamp/*` official extensions first, (b) search local/installed types with `swamp behavior type search <query>`, (c) if a community extension exists, install it with `swamp extension pull <package>` instead of building from scratch, (d) extend an existing type if it covers the domain but lacks the method you need, (e) only create a custom extension behavior in `extensions/models/` as a last resort. Use the `swamp` skill for guidance. The `command/shell` behavior is ONLY for ad-hoc one-off shell commands, NEVER for wrapping CLI tools or building integrations.
2. **Extend, don't be clever.** When a behavior covers the domain but lacks the method you need, extend it with `export const extension` — don't bypass it with shell scripts, CLI tools, or multi-step hacks. One method, one purpose. Use `swamp behavior type describe <type> --json` to check available methods.
3. **Use the data model.** Once data exists in a behavior (via `lookup`, `start`, `sync`, etc.), reference it with CEL expressions. Don't re-fetch data that's already available.
4. **CEL expressions everywhere.** Wire behaviors together with CEL expressions. Always prefer `data.latest("<name>", "<dataName>").attributes.<field>` over the deprecated `model.<name>.resource.<spec>.<instance>.attributes.<field>` pattern.
5. **Verify before destructive operations.** Always `swamp behavior get <name> --json` and verify resource IDs before running delete/stop/destroy methods.
6. **Prefer fan-out methods over loops.** When operating on multiple targets, use a single method that handles all targets internally (factory pattern) rather than looping N separate `swamp behavior run` calls against the same behavior. Multiple parallel calls against the same behavior contend on the per-behavior lock, causing timeouts. A single fan-out method acquires the lock once and produces all outputs in one execution. Check `swamp behavior type describe` for methods that accept filters or produce multiple outputs.
7. **Extension npm deps are bundled; pin them.** Swamp's bundler inlines all npm packages (except zod) into extension bundles at bundle time. When the extension has a `deno.json`, the `deno.lock` beside it decides which versions are bundled; otherwise the registry's current release does. Always pin explicit versions in `npm:` and `jsr:` import specifiers (e.g., `npm:lodash-es@4.17.21`) — `swamp extension push` warns on unpinned and range specifiers.
8. **Reports for reusable data pipelines.** When the task involves building a repeatable pipeline to transform, aggregate, or analyze behavior output (security reports, cost analysis, compliance checks, summaries), create a report extension. Use the `swamp` skill for guidance.
9. **"Workflow" means a swamp workflow.** In this repository the word "workflow" (and "create/run/execute/validate/debug workflow", "automate", "orchestrate", "automated/nightly job") refers to a swamp workflow — a declarative YAML DAG of behavior-method steps authored via `swamp workflow create`. Load and follow the `swamp` skill for these requests. Do NOT interpret these as a request to build an agent task list, spin up worktrees, or schedule a cron/remote agent. Only use those orchestration mechanisms when the user explicitly names one (e.g. "task list", "subagent", "worktree", "cron", "remote agent") or explicitly asks you to do the work yourself step by step rather than author a swamp workflow.
10. **Use swamp, don't bypass it.** Always work through swamp commands — don't go around them with raw shell tools. Use `swamp data query` to find data, not `grep`/`find` on `.swamp/` files. Use behavior methods to interact with resources, not `curl`/`aws`/`gcloud`/`kubectl` when a behavior type already wraps that API — check with `swamp behavior type search`. Learn a behavior's methods and arguments from `swamp behavior list <keyword> --json` or `swamp behavior type describe <type> --compact --json`; use `swamp help` for a flag you have not seen or when a command is rejected, not guesswork. Composing with swamp output is fine (e.g. piping `--json` through `jq`) — the anti-pattern is bypassing swamp entirely.
11. **Inspect reports after failures.** When a behavior method or workflow run fails, inspect its generated reports before retrying or changing definitions. Reports run even on failure and capture structured diagnostics — error messages, execution status, arguments, and data output pointers. Use `swamp report get @swamp/method-summary --model <model> --json` for method failures or `swamp report get @swamp/workflow-summary --workflow <workflow> --json` for workflow failures. Run `swamp help report get` to confirm current retrieval syntax.

## Skills

**IMPORTANT:** Always load swamp skills, even when in plan mode. The skills provide
essential context for working with this repository.

- `swamp` - Swamp CLI — behaviors, workflows, data, vaults, extensions, publishing, repos, reports, issues, and troubleshooting
- `swamp-getting-started` - Interactive onboarding for new swamp users

## Getting Started

If you were asked to read a task brief under `tasks/` (a file whose first
line is `<!-- swamp start brief v1 -->`), read that brief, then invoke the
`swamp-getting-started` skill and follow it from its brief entry point.

If the user is new to swamp or asks to get started, or a swamp command you
run shows this repository has no behaviors yet, invoke the
`swamp-getting-started` skill. It checks for existing behaviors itself and walks
new users through an interactive onboarding tutorial.

Otherwise, use the `swamp` skill to work with swamp behaviors.

## Commands

Use `swamp --help` to see available commands. For a machine-readable JSON
schema of the CLI (commands, options, arguments) intended for agent
consumption, run `swamp help [<command>...]` — e.g. `swamp help` returns
the full tree, and `swamp help behavior run` scopes to a subtree.

Behaviors (formerly models) are managed with `swamp behavior` — e.g.
`swamp behavior run <name> <method>` (or
`swamp behavior run @<type> <method> <name>` to run against a type
directly). Every `swamp model …` spelling remains supported.
<!-- END swamp managed section -->

## Puddle repo

This repo is a puddle made from `puddle-works/puddle-template`.
It holds one puddle: one extension with one bounded purpose.

- `make test` runs every test in `extensions/models/`. One of them checks that
  each workflow is a `workflow-*.yaml` file with its own UUID `id`; swamp skips
  any other file without a word.
- `make contracts-check` and `make guardrails-check` run the shared checks from
  puddle-tooling. Every workflow in `workflows/` needs `maxReruns` and
  `maxWallClock` tags, and a workflow that reads another model's data with
  `data.latest` needs an entry in `contracts.ts`.
- `make publish VISIBILITY=private DRY_RUN=1` runs the publish dry run. Never
  push with `--yes`; `VISIBILITY` must equal `visibility:` in `manifest.yaml`.
- Review reports live in `swamp-extension-review/` and are committed with the
  version they review. `.claude/settings.json` asks before each adversarial
  review round starts, since a round costs a fresh agent: a build has two at
  most, publish included, as Factory's `round` counts them.
- A web UI is Preact rendered on the server, written with `h()` in `.ts`,
  because the swamp registry rejects `.tsx`. Capture's page works this way
  ([ADR-006][ui]).

[ui]: https://github.com/puddle-works/puddleworks-capture/blob/main/docs/adr/ADR-006-preact-on-the-server.md

<!-- BEGIN puddleworks-factory app section -->
# repo-inventory

Repo portfolio inventory. Built by puddleworks-factory from the app spec `repo-inventory`;
the specification below was agreed before it was handed over.

Spec: [where it was agreed](http://127.0.0.1:3002/requests/62d6a391-9f24-427c-802b-1dac14d41dfc), version 1, hash `deb328572ffabd132fecdc9614dccaa6ba68e190fb8f00d76db1b16e869ff8d0`.
The `snapshot` method and its recipe: [where they were agreed](http://127.0.0.1:3002/requests/c4be858e-ebf0-4d93-a527-d4bd820e03d2), version 2, hash `f3937da8365fe41ac780ed615ba285b2b8adc3af8bcf6344cc6dec440f2a79eb`.

## Bounded purpose

For one GitHub owner, organisation or user, list every repo the gh login can see with its visibility, archived state, last push and description, and the name and version from the manifest.yaml on its default branch when there is one, newest push first. A second method, snapshot, records one repo or every repo of an owner in more detail: branches, recent commits, open issues and PRs, and unchecked TODO.md items.

## Inputs (the run form)

- `owner` (string, required) — The GitHub organisation or user login whose repos to list (puddle-works, octo-org)

`snapshot` has its own: `owner` (an owner, or one repo as OWNER/NAME) and `branchPrefix` (optional).

## How snapshot works

The code is in `extensions/models/_lib/snapshot.ts`.

- It reads GitHub on every ask and stores nothing unless everything was read, all within `DEADLINE_MS`.
  The recipe has 10 s, and swamp and the recipe engine need some of them, so time both phrases through
  the engine before raising it or adding a call.
- 5 repos a call and 16 calls at once was much faster than fewer, bigger calls.
- The first commit is read with a history cursor made from the head commit and the count. GitHub doesn't
  document that form, so the answer must also say it is the last in the list, or the run fails.
- The recipe's `each.path` is all repos, archived ones too: the engine gives the empty answer when that
  list is empty.

## Settings (set once per model instance)

None.

## Output

One typed record per repo the owner owns that the gh login can see, forks and archived repos included (for a user, not repos they only collaborate on): owner, name, visibility (public, private or internal), whether it is archived, its last pushed time, its description, and the name and version from manifest.yaml at the repo root on the default branch, or none when there is no such file. A manifest.yaml that is not valid YAML, or has no name or version, gives none for what is missing and is marked unreadable. Plus one inventory record for the owner listing those repos newest push first, with one line of text each, which the recipe shows: name, visibility, archived when it is, last push, the manifest name and version or manifest: none, and the description. An owner with no repos the login can see gives an empty inventory. A repo deleted or renamed since an earlier run keeps its old record but is not in the new inventory. An owner GitHub does not know fails the run with "GitHub has no user or organisation named OWNER." The snapshot method writes one snapshot per ask: every repo asked for, with its visibility, description, default branch, branch names and heads (all, or those starting with a prefix), 10 most recent commits, commit count, first and last commit dates, exact counts of open issues and PRs with the 100 most recently updated of each, and unchecked TODO.md items; and the text the github inventory recipe shows, one line per repo that is not archived and how many archived ones were left out. It writes nothing unless everything was read.

## Out of scope

- Release, CI and registry status (see #99)
- Cloning repos
- Creating or changing repos, branches, issues or PRs
- Triage or ranking of issues

Anything on this list, or anything beyond the purpose above, needs a new
spec. Do not add it here, and do not add permissions or secrets the
settings above do not name.

## Recipe

These phrases were agreed for this app:

- "repo inventory for puddle-works": Every puddle-works repo with its visibility, archived state, last push, description and manifest name and version where there is one.
- "repo inventory for octo-org": The same inventory for the octo-org repos.

`workflows/workflow-repo-inventory-recipe.yaml` answers them with `run`.

- "github inventory for puddle-works": one line per puddle-works repo that is not archived, then how many archived repos were left out.
- "github inventory for octo-org": the same for octo-org.

`workflows/workflow-github-inventory-recipe.yaml` answers them with `snapshot`.

<!-- END puddleworks-factory app section -->
