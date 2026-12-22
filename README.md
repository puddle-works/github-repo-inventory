# Repo portfolio inventory

For one GitHub owner, organisation or user, list every repo the gh login can see
with its visibility, archived state, last push and description, and the name and
version from the manifest.yaml on its default branch when there is one, newest
push first.

## For the user

Your builder will give you a one-line command to run it. It asks for the values
below.

| What to enter                                                                    | Kind   | Default  |
| -------------------------------------------------------------------------------- | ------ | -------- |
| The GitHub organisation or user login whose repos to list (puddle-works, octo-org) | string | required |

**You get:** the owner's repos, newest push first, one line each:

```text
capture-spec · public · pushed 2026-12-11T15:44:27Z · @puddleworks/capture-spec 2026.12.09.1 · The spec
old-thing · private · archived · pushed 2026-10-01T14:10:36Z · manifest: none
```

It lists the repos the owner owns that your gh login can see, forks and archived
ones included; for a user, not repos they only collaborate on. The manifest part
is the `name` and `version` from `manifest.yaml` at the repo root on the default
branch: `manifest: none` when there is no such file, and
`manifest.yaml unreadable` when it isn't valid YAML or lacks either field. An
owner with no repos your login can see gives "That owner has no repos I can
see." An owner GitHub doesn't know fails the run with "GitHub has no user or
organisation named OWNER."

It only reads: one GraphQL query through `gh` (100 repos a call), with gh's own
sign-in. Nothing is recorded but its own swamp data.

Any error GitHub reports fails the whole run rather than answer in part. An
organisation that enforces SAML single sign-on fails until your gh token is
authorised for it (`gh auth refresh`, then authorise the token for that
organisation on GitHub).

Ask the router "repo inventory for puddle-works" to get the same answer without
calling a model.

### GitHub inventory: branches, commits, issues, PRs and TODOs

Ask the router "github inventory for puddle-works", again without calling a model:

```text
capture-spec · public · main · 3 branches · 12 open issues · 1 open PR · last commit 2026-12-11
new-thing · private · no default branch · 0 branches · 0 open issues · 0 open PRs · no commits
2 archived repos left out.
```

Newest commit first. Each ask reads GitHub and stores a snapshot, which holds more than the answer
shows, archived repos included:

- every branch and the commit it points at;
- the 10 most recent commits on the default branch, how many there are, and the first and last
  commit dates;
- the exact number of open issues and open PRs, and the 100 most recently updated of each;
- unchecked boxes in `TODO.md` at the root of the default branch, outside code blocks.

An owner with no repos your login can see gives "No repositories found for that owner."

For one repo, or only the branches whose names start with something, run the method:

```bash
swamp behavior run @puddleworks/repo-inventory snapshot repo-inventory-model \
  --input owner=puddle-works/capture-spec --input branchPrefix=draft/
```

Good to know:

- **A snapshot is whole or not given.** If GitHub fails or hasn't given everything within 7.5
  seconds, the run fails, says why and stores nothing. Asked through the router, the question then goes to
  Claude as normal. An owner with several hundred repos may need more time than that: ask for one repo.
- **Dates are commit dates, in UTC.** The first commit is the one GitHub lists last, which may not be
  the oldest date when another history was merged in.
- **Private repos** your login can see are in the answer and in the stored snapshot.

### The records

- `result-OWNER`, one per owner with the owner as you asked for it (the recipe
  reads this name), so each owner keeps its own latest inventory:
  `{args: {owner}, items: [Repo…], text, ranAt}`, items newest push first;
  `text` is every item's line, which the recipe shows whole (the recipe engine
  would cut a list at 20 lines). Asking for `Puddle-Works` writes
  `result-Puddle-Works`, apart from `result-puddle-works`.
- `repo-OWNER.NAME`, with each dot in NAME written as `~` (`.github` is
  `repo-OWNER.~github`), one per repo, each a `Repo`: `owner`, `name`,
  `visibility` (`public`, `private` or `internal`), `archived`, `pushedAt` (or
  null), `description` (or null), `manifest` (`status` `found`, `none` or
  `unreadable`, with `name` and `version` or null), and `text`, the line above.
  A repo deleted or renamed since an earlier run keeps its old record but is not
  in the new result.
- `snapshot-OWNER`, one per owner asked about in full, with the owner as you asked for it: `{args,
  items: [Repo…], archivedCount, text, takenAt}`. The last 10 are kept. A snapshot of one repo or
  with a branch prefix is `part-` and a hash of what was asked, so it never replaces the full one.

## For the builder

First draft generated by puddleworks-factory from the app spec `repo-inventory`.
See [CLAUDE.md](CLAUDE.md) for the bounded purpose and what is out of scope.

Spec:
[where it was agreed](http://127.0.0.1:3002/requests/62d6a391-9f24-427c-802b-1dac14d41dfc),
version 1, hash
`deb328572ffabd132fecdc9614dccaa6ba68e190fb8f00d76db1b16e869ff8d0`.

- Extension: `@puddleworks/repo-inventory` in
  `extensions/models/repo_inventory.ts`
- Entry point: workflow `@puddleworks/repo-inventory` in
  `workflows/workflow-repo-inventory.yaml`
- Delivery method: `packaged_script`

Create the model instance the workflow runs:

```bash
swamp model create @puddleworks/repo-inventory repo-inventory-model
```

Run it:

```bash
swamp workflow run @puddleworks/repo-inventory --input owner=<owner>
```

Test it:

```bash
DENO=$(swamp doctor extensions --json | jq -r '.denoPath')
$DENO check extensions/models/repo_inventory.ts
$DENO test --allow-read --allow-run --allow-env extensions/models/
```

CI (`.github/workflows/ci.yml`) runs the tests and a publish dry run. The dry
run needs two repository secrets, `SWAMP_API_KEY` and `SWAMP_SIGNIN_TOKEN`:
`swamp auth token create` prints both.
