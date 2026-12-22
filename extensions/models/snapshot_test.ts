/**
 * Tests of `snapshot`, with a fake GitHub that answers the queries it is sent
 * from made-up repos, in the shape of GitHub's GraphQL answers.
 *
 * Run with: make test
 *
 * @module
 */
import {
  assert,
  assertEquals,
  assertMatch,
  assertNotEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.19";
import { stub } from "jsr:@std/testing@1.0.21/mock";
import { parse } from "jsr:@std/yaml@1.0.10";
import { behaviour, model } from "./repo_inventory.ts";
import { type Gh, type GhResult, makeRealGh } from "./_lib/gh.ts";
import {
  DEADLINE_MS,
  NO_REPOS,
  type SnapshotArgs,
  SnapshotArgsSchema,
  snapshotName,
  SnapshotSchema,
  takeSnapshot,
  uncheckedItems,
} from "./_lib/snapshot.ts";

// -------------------------------------------------------------- fake GitHub

interface FakeRepo {
  name: string;
  visibility?: string;
  isArchived?: boolean;
  description?: string | null;
  defaultBranch?: string | null;
  branches?: string[];
  /** Commit dates, newest first. */
  commits?: string[];
  issues?: number;
  prs?: number;
  todo?: unknown;
}

const DAY = (n: number) =>
  new Date(Date.UTC(2026, 11, 22) - n * 86_400_000).toISOString()
    .replace(".000Z", "Z");
const sha = (n: number) => n.toString(16).padStart(40, "0");
const ok = (out: unknown): GhResult => ({
  code: 0,
  stdout: JSON.stringify(out),
  stderr: "",
  timedOut: false,
});
const graphqlError = (message: string, data: unknown = null): GhResult => ({
  code: 1,
  stdout: JSON.stringify({ data, errors: [{ message }] }),
  stderr: `gh: ${message}\n`,
  timedOut: false,
});

function tickets(count: number) {
  return {
    totalCount: count,
    nodes: Array.from({ length: Math.min(count, 100) }, (_, i) => ({
      number: count - i,
      title: `Ticket ${count - i}`,
      createdAt: DAY(i + 1),
      updatedAt: DAY(i),
    })),
  };
}

const branchesOf = (r: FakeRepo) =>
  r.branches ?? (r.commits?.length === 0 ? [] : [r.defaultBranch ?? "main"]);

function refs(r: FakeRepo, from = 0) {
  const all = branchesOf(r);
  return {
    pageInfo: {
      hasNextPage: all.length > from + 100,
      endCursor: `${from + 100}`,
    },
    nodes: all.slice(from, from + 100).map((name, i) => ({
      name,
      target: { oid: sha(from + i) },
    })),
  };
}

function details(r: FakeRepo, login: string) {
  const commits = r.commits ?? [DAY(1), DAY(9)];
  return {
    id: `R_${r.name}`,
    name: r.name,
    owner: { login },
    visibility: r.visibility ?? "PUBLIC",
    isArchived: r.isArchived ?? false,
    description: r.description ?? null,
    issues: tickets(r.issues ?? 0),
    pullRequests: tickets(r.prs ?? 0),
    refs: refs(r),
    defaultBranchRef: commits.length === 0 || r.defaultBranch === null
      ? null
      : {
        name: r.defaultBranch ?? "main",
        target: {
          oid: sha(999),
          committedDate: commits[0],
          history: {
            totalCount: commits.length,
            nodes: commits.slice(0, 10).map((d, i) => ({
              oid: sha(999 - i),
              messageHeadline: `Commit ${commits.length - i}`,
              committedDate: d,
            })),
          },
        },
      },
    todo: r.todo === undefined
      ? null
      : typeof r.todo === "string"
      ? { text: r.todo, isTruncated: false, isBinary: false }
      : r.todo,
  };
}

type Kind = "owner" | "repo" | "details" | "branches" | "first";
interface Call {
  kind: Kind;
  args: string[];
  query: string;
}

/** Answers from `repos`, 100 a page. `change` can alter or replace an answer. */
function github(
  repos: FakeRepo[],
  change: (call: Call, answer: GhResult, nth: number) => GhResult = (
    _c,
    a,
  ) => a,
  login = "acme",
) {
  const calls: Call[] = [];
  const nth: Partial<Record<Kind, number>> = {};
  const byId = (id: string) => repos.find((r) => `R_${r.name}` === id)!;
  const gh: Gh = (args) => {
    const fields = args.filter((_, i) => args[i - 1] === "-f");
    const all = (k: string) =>
      fields.filter((f) => f.startsWith(`${k}=`)).map((f) =>
        f.slice(k.length + 1)
      );
    const query = all("query")[0];
    let kind: Kind;
    let answer: GhResult;
    if (query.includes("repositoryOwner(")) {
      kind = "owner";
      const from = Number(all("cursor")[0] ?? 0);
      const known = all("owner")[0].toLowerCase() === login.toLowerCase();
      answer = ok({
        data: {
          repositoryOwner: known
            ? {
              repositories: {
                pageInfo: {
                  hasNextPage: repos.length > from + 100,
                  endCursor: `${from + 100}`,
                },
                nodes: repos.slice(from, from + 100).map((r) => ({
                  id: `R_${r.name}`,
                })),
              },
            }
            : null,
        },
      });
    } else if (query.includes("repository(")) {
      kind = "repo";
      const r = repos.find((r) =>
        r.name.toLowerCase() === all("name")[0].toLowerCase()
      );
      answer = r
        ? ok({ data: { repository: { id: `R_${r.name}` } } })
        : graphqlError(
          `Could not resolve to a Repository with the name '${
            all("owner")[0]
          }/${all("name")[0]}'.`,
          { repository: null },
        );
    } else if (query.includes("nodes(ids:")) {
      kind = "details";
      answer = ok({
        data: { nodes: all("ids[]").map((id) => details(byId(id), login)) },
      });
    } else if (query.includes("after: $cursor")) {
      kind = "branches";
      answer = ok({
        data: {
          node: { refs: refs(byId(all("id")[0]), Number(all("cursor")[0])) },
        },
      });
    } else {
      kind = "first";
      const data: Record<string, unknown> = {};
      for (
        const m of query.matchAll(
          /(r\d+): node\(id: "(R_[^"]+)"\)[\s\S]*?first: 1, after: "(\w+) (\d+)"/g,
        )
      ) {
        const commits = byId(m[2]).commits ?? [DAY(1), DAY(9)];
        const at = Number(m[4]) + 1;
        data[m[1]] = {
          defaultBranchRef: {
            target: {
              history: {
                pageInfo: { hasNextPage: at < commits.length - 1 },
                nodes: commits.slice(at, at + 1).map((committedDate) => ({
                  committedDate,
                })),
              },
            },
          },
        };
      }
      answer = ok({ data });
    }
    const call = { kind, args, query };
    calls.push(call);
    nth[kind] = (nth[kind] ?? 0) + 1;
    return Promise.resolve(change(call, answer, nth[kind]!));
  };
  return { gh, calls };
}

const args = (owner: string, branchPrefix?: string): SnapshotArgs =>
  SnapshotArgsSchema.parse({ owner, branchPrefix });

const HTTP_502: GhResult = {
  code: 1,
  stdout: "<html>502 Bad Gateway</html>",
  stderr: "gh: HTTP 502\n",
  timedOut: false,
};
const FAULT = graphqlError(
  "Something went wrong while executing your query on 2026-12-22T18:00:00Z. Please include `ABCD:1234` when reporting this issue.",
);

/** Runs the method with this fake GitHub, and gives what it stored. */
async function stored(gh: Gh, a: SnapshotArgs) {
  using _take = stub(
    behaviour,
    "takeSnapshot",
    (given: SnapshotArgs) => takeSnapshot(given, { gh }),
  );
  const writes: Array<
    { spec: string; name: string; data: Record<string, unknown> }
  > = [];
  let error: Error | null = null;
  try {
    await model.methods.snapshot.execute(a, {
      globalArgs: {},
      writeResource: (spec, name, data) => {
        writes.push({ spec, name, data });
        return Promise.resolve({ name });
      },
    });
  } catch (e) {
    error = e as Error;
  }
  return { writes, error };
}

// ------------------------------------------------------------------- recipe

/** A YAML file whose shape the tests check as they read it. */
// deno-lint-ignore no-explicit-any
type Loaded = any;

const workflow = parse(
  Deno.readTextFileSync(
    new URL(
      "../../workflows/workflow-github-inventory-recipe.yaml",
      import.meta.url,
    ),
  ),
) as Loaded;
const tag = JSON.parse(workflow.tags.puddlerouterRecipe);

/** The answer as @puddleworks/recipes 2026.12.22.1 _lib/config.ts renders it. */
function rendered(data: Record<string, unknown>): string {
  const list = data[tag.each.path] as Array<Record<string, unknown>>;
  if (list.length === 0) return tag.empty;
  return tag.template.replace(
    /\{(\w+)\}/g,
    (_: string, k: string) => String(data[k] ?? ""),
  );
}

async function answer(repos: FakeRepo[]): Promise<string> {
  const { writes, error } = await stored(github(repos).gh, args("acme"));
  assertEquals(error, null);
  return rendered(writes[0].data);
}

// ---------------------------------------------------------------------- AC1

Deno.test("snapshot AC1: one line per repo not archived, newest commit first, then the archived count", async () => {
  assertEquals(
    await answer([
      { name: "old", isArchived: true },
      {
        name: "quiet",
        visibility: "PRIVATE",
        defaultBranch: "trunk",
        commits: [DAY(30)],
        issues: 1,
        prs: 1,
      },
      {
        name: "busy",
        branches: ["main", "draft/a", "fix"],
        commits: [DAY(0), DAY(4)],
        issues: 126,
        prs: 2,
      },
    ]),
    [
      "busy · public · main · 3 branches · 126 open issues · 2 open PRs · last commit 2026-12-22",
      "quiet · private · trunk · 1 branch · 1 open issue · 1 open PR · last commit 2026-11-22",
      "1 archived repo left out.",
    ].join("\n"),
  );
});

Deno.test("snapshot AC1: with nothing archived there is no archived line, and every repo is shown", async () => {
  const many = Array.from({ length: 77 }, (_, i) => ({ name: `r${i}` }));
  const lines = (await answer(many)).split("\n");
  assertEquals(lines.length, 77);
  assert(lines.every((l) => l.startsWith("r")));
});

Deno.test("snapshot AC1: a repo with no commits, or no default branch, says so and comes last", async () => {
  assertEquals(
    await answer([
      { name: "empty", commits: [] },
      { name: "odd", defaultBranch: null, branches: ["x"] },
      { name: "used", commits: [DAY(400)] },
    ]),
    [
      "used · public · main · 1 branch · 0 open issues · 0 open PRs · last commit 2025-11-17",
      "empty · public · no default branch · 0 branches · 0 open issues · 0 open PRs · no commits",
      "odd · public · no default branch · 1 branch · 0 open issues · 0 open PRs · no commits",
    ].join("\n"),
  );
});

Deno.test("snapshot AC1: the phrases reach this recipe only, and the older ones do not", () => {
  const older = JSON.parse(
    (parse(Deno.readTextFileSync(
      new URL(
        "../../workflows/workflow-repo-inventory-recipe.yaml",
        import.meta.url,
      ),
    )) as Loaded).tags.puddlerouterRecipe,
  );
  const mine = new RegExp(`^(?:${tag.pattern})$`, "i");
  const theirs = new RegExp(`^(?:${older.pattern})$`, "i");
  for (const owner of ["puddle-works", "octo-org", "acme_emu"]) {
    assertEquals(`github inventory for ${owner}`.match(mine)?.[1], owner);
    assertEquals(`GitHub inventory for ${owner}?`.match(mine)?.[1], owner);
    assert(!theirs.test(`github inventory for ${owner}`));
    assert(!mine.test(`repo inventory for ${owner}`));
  }
  assert(!mine.test("github inventory for acme/widgets"));
  assert(!mine.test("github inventory for acme and octo-org"));
  assertNotEquals(tag.id, older.id);
});

Deno.test("snapshot AC1: the recipe runs snapshot with the owner and reads the record it wrote", async () => {
  const task = workflow.jobs[0].steps[0].task;
  assertEquals(task.modelIdOrName, "repo-inventory-model");
  assertEquals(task.methodName, "snapshot");
  assertEquals(task.inputs, { owner: "${{ inputs.owner }}" });
  assertEquals(tag.extension, "@puddleworks/repo-inventory");
  assertEquals(tag.source, {
    url: "http://127.0.0.1:3002/requests/c4be858e-ebf0-4d93-a527-d4bd820e03d2",
    version: 2,
  });
  const { writes } = await stored(
    github([{ name: "a" }]).gh,
    args("Acme"),
  );
  assertEquals(writes.map((w) => [w.spec, w.name]), [
    ["snapshot", tag.dataName.replace("{owner}", "Acme")],
  ]);
});

Deno.test("snapshot AC1: a branch name or prefix can't break a line of the answer", async () => {
  const name = "ma\u2028in\u009b";
  const snap = await takeSnapshot(
    args("acme", "dr\naft"),
    github([{ name: "a", defaultBranch: name }]),
  );
  assertStringIncludes(
    snap.text,
    "a · public · ma in · 1 branch, 0 starting dr aft ·",
  );
  assertEquals(snap.items[0].defaultBranch, name);
});

// ---------------------------------------------------------------------- AC2

Deno.test("snapshot AC2: the counts are GitHub's totals of open issues and PRs, over 100 too", async () => {
  const f = github([{ name: "a", issues: 250, prs: 101 }]);
  const [repo] = (await takeSnapshot(args("acme"), f)).items;
  assertEquals(repo.openIssues.count, 250);
  assertEquals(repo.openPullRequests.count, 101);
  assertEquals(repo.openIssues.items.length, 100);
  assertEquals([repo.openIssues.cut, repo.openPullRequests.cut], [true, true]);
  const { query } = f.calls.find((c) => c.kind === "details")!;
  assertEquals(query.match(/states: OPEN/g)?.length, 2);
});

// ---------------------------------------------------------------------- AC3

Deno.test("snapshot AC3: only branches starting with the prefix are listed, past the first 100 too", async () => {
  const branches = [
    ...Array.from({ length: 230 }, (_, i) => `a${i}`),
    "draft",
    "draft/one",
    "drafts/x",
    "Draft/upper",
    "old/draft/y",
    "z/draft/",
    "draft/two",
  ];
  const f = github([{ name: "a", branches }]);
  const snap = await takeSnapshot(args("acme", "draft/"), f);
  const [repo] = snap.items;
  assertEquals(repo.branches, [
    { name: "draft/one", sha: sha(231) },
    { name: "draft/two", sha: sha(236) },
  ]);
  assertEquals(repo.branchCount, 237);
  assertStringIncludes(snap.text, "237 branches, 2 starting draft/ ·");
  assertEquals(f.calls.filter((c) => c.kind === "branches").length, 2);
});

Deno.test("snapshot AC3: without a prefix every branch is listed with its head", async () => {
  const branches = Array.from({ length: 201 }, (_, i) => `b${i}`);
  const [repo] =
    (await takeSnapshot(args("acme"), github([{ name: "a", branches }]))).items;
  assertEquals(repo.branches.length, 201);
  assertEquals(repo.branches[200], { name: "b200", sha: sha(200) });
});

// ---------------------------------------------------------------------- AC4

Deno.test("snapshot AC4: an owner with no repos gives the agreed empty answer", async () => {
  assertEquals(await answer([]), "No repositories found for that owner.");
  assertEquals(tag.empty, NO_REPOS);
});

Deno.test("snapshot AC4: an owner with only archived repos gets their number, not the empty answer", async () => {
  assertEquals(
    await answer([
      { name: "a", isArchived: true },
      { name: "b", isArchived: true },
    ]),
    "2 archived repos left out.",
  );
});

// ---------------------------------------------------------------------- AC5

Deno.test("snapshot AC5: every gh call is a GraphQL query, never a change", async () => {
  const branches = Array.from({ length: 150 }, (_, i) => `b${i}`);
  const f = github([{ name: "a", branches }, { name: "b" }]);
  await takeSnapshot(args("acme"), f);
  await takeSnapshot(args("acme/a"), f);
  assertEquals(
    [...new Set(f.calls.map((c) => c.kind))].sort(),
    ["branches", "details", "first", "owner", "repo"],
  );
  for (const { args, query } of f.calls) {
    assertEquals(args.slice(0, 2), ["api", "graphql"]);
    assert(args.slice(2).every((a, i) => i % 2 === 1 || a === "-f"));
    assertMatch(query, /^query\b/);
    assert(!/\bmutation\b/.test(query));
  }
});

Deno.test("snapshot AC5: it writes one record and no files", async () => {
  // The tests run without write permission, so writing a file would throw.
  assertEquals(
    (await Deno.permissions.query({ name: "write" })).state !== "granted",
    true,
  );
  const { writes } = await stored(github([{ name: "a" }]).gh, args("acme"));
  assertEquals(writes.length, 1);
});

// ---------------------------------------------------------------------- AC6

Deno.test("snapshot AC6: every field of a repo, and archived repos are kept", async () => {
  const commits = Array.from({ length: 14 }, (_, i) => DAY(i * 10));
  const f = github([
    {
      name: "a",
      visibility: "INTERNAL",
      description: "Two\nlines\u0007",
      branches: ["main", "x"],
      commits,
      issues: 1,
      prs: 1,
      todo: "- [ ] First\n- [x] Done\n",
    },
    { name: "z", isArchived: true },
  ]);
  const snap = await takeSnapshot(args("acme"), f);
  assertEquals(SnapshotSchema.parse(snap), snap);
  assertEquals(snap.archivedCount, 1);
  assertEquals(snap.items.map((r) => r.name), ["a", "z"]);
  const { text: _text, commits: c, ...rest } = snap.items[0];
  assertEquals(rest, {
    owner: "acme",
    name: "a",
    visibility: "internal",
    archived: false,
    description: "Two lines",
    defaultBranch: "main",
    branchCount: 2,
    branches: [{ name: "main", sha: sha(0) }, { name: "x", sha: sha(1) }],
    openIssues: {
      count: 1,
      items: [
        { number: 1, title: "Ticket 1", createdAt: DAY(1), updatedAt: DAY(0) },
      ],
      cut: false,
    },
    openPullRequests: {
      count: 1,
      items: [
        { number: 1, title: "Ticket 1", createdAt: DAY(1), updatedAt: DAY(0) },
      ],
      cut: false,
    },
    todo: { status: "found", unchecked: ["First"] },
  });
  assertEquals([c?.count, c?.firstAt, c?.lastAt], [14, DAY(130), DAY(0)]);
  assertEquals(c?.recent.length, 10);
  assertEquals(c?.recent[0], {
    sha: sha(999),
    message: "Commit 14",
    committedAt: DAY(0),
  });
});

Deno.test("snapshot AC6: the first commit date of one, two and no commits", async () => {
  const f = github([
    { name: "one", commits: [DAY(5)] },
    { name: "two", commits: [DAY(5), DAY(6)] },
    { name: "none", commits: [] },
  ]);
  const by = Object.fromEntries(
    (await takeSnapshot(args("acme"), f)).items.map((r) => [r.name, r.commits]),
  );
  assertEquals(by.one?.firstAt, DAY(5));
  assertEquals(by.two?.firstAt, DAY(6));
  assertEquals(by.none, null);
});

Deno.test("snapshot AC6: a first commit that GitHub says is not the last in the list fails", async () => {
  for (
    const history of [
      { pageInfo: { hasNextPage: true }, nodes: [{ committedDate: DAY(3) }] },
      { pageInfo: { hasNextPage: false }, nodes: [] },
    ]
  ) {
    const f = github(
      [{ name: "a" }],
      (c, a) =>
        c.kind === "first"
          ? ok({ data: { r0: { defaultBranchRef: { target: { history } } } } })
          : a,
    );
    await assertRejects(
      () => takeSnapshot(args("acme"), f),
      Error,
      "GitHub did not give the first commit of a.",
    );
  }
});

Deno.test("snapshot AC6: owners with more than 100 repos are read to the end", async () => {
  const many = Array.from({ length: 205 }, (_, i) => ({ name: `r${i}` }));
  const f = github(many);
  const snap = await takeSnapshot(args("acme"), f);
  assertEquals(new Set(snap.items.map((r) => r.name)).size, 205);
  assertEquals(f.calls.filter((c) => c.kind === "owner").length, 3);
});

Deno.test("snapshot AC6: unchecked TODO.md items, nested ones too, but not in code blocks", () => {
  assertEquals(
    uncheckedItems([
      "# TODO",
      "- [ ] One",
      "  * [ ] Nested   item",
      "+ [ ] Plus",
      "3. [ ] Numbered",
      "> - [ ] Quoted",
      "- [x] Done",
      "- [X] Done too",
      "- [ ]",
      "- [ ]no space",
      "text - [ ] not a list",
      "```md",
      "- [ ] In code",
      "~~~",
      "- [ ] Still in code",
      "```",
      "- [ ] After\r",
      "~~~~",
      "- [ ] In tildes",
      "~~~",
      "- [ ] Still in tildes",
      "~~~~",
      "``` not a fence ```",
      "- [ ] Last",
    ].join("\n")),
    [
      "One",
      "Nested item",
      "Plus",
      "Numbered",
      "Quoted",
      "After",
      "Last",
    ],
  );
});

Deno.test("snapshot AC6: code blocks that start on a bullet's line or in a quote", () => {
  assertEquals(
    uncheckedItems([
      "- ```sh",
      "  - [ ] In a bullet's code",
      "  ```",
      "- [ ] After the bullet",
      "1. ~~~",
      "   - [ ] In a number's code",
      "   ~~~",
      "- [ ] After the number",
      "> ```",
      "> - [ ] In quoted code",
      "> ```",
      "> - [ ] Quoted",
      "> ```",
      "> - [ ] In a quote that ends first",
      "- [ ] After the quote",
      "```",
      "- ```",
      "- [ ] A bullet does not close a block",
      "```",
      "- [ ] Last",
    ].join("\n")),
    [
      "After the bullet",
      "After the number",
      "Quoted",
      "After the quote",
      "Last",
    ],
  );
});

Deno.test("snapshot AC6: a TODO.md that is missing, a folder, binary or cut short", async () => {
  const f = github([
    { name: "a" },
    { name: "b", todo: {} },
    { name: "c", todo: { text: null, isTruncated: false, isBinary: true } },
    {
      name: "d",
      todo: { text: "- [ ] x", isTruncated: true, isBinary: false },
    },
    { name: "e", todo: "" },
  ]);
  assertEquals(
    (await takeSnapshot(args("acme"), f)).items.map((r) => r.todo.status),
    ["none", "none", "unreadable", "unreadable", "found"],
  );
});

// ---------------------------------------------------------------------- AC7

Deno.test("snapshot AC7: OWNER/NAME gives that repo only, archived or not", async () => {
  const f = github([{ name: "a" }, { name: "b", isArchived: true }]);
  const snap = await takeSnapshot(args("acme/b"), f);
  assertEquals(snap.items.map((r) => r.name), ["b"]);
  assertEquals(
    snap.text,
    "b · public · archived · main · 1 branch · 0 open issues · 0 open PRs · last commit 2026-12-21",
  );
  assertEquals(f.calls.some((c) => c.kind === "owner"), false);
});

Deno.test("snapshot AC7: record names are valid for swamp and never shared", async () => {
  const asks: Array<[string, string?]> = [
    ["acme"],
    ["acme/a"],
    ["acme/b"],
    ["acme/.github"],
    ["acme", "draft/"],
    ["acme", "Draft/"],
    ["acme", "../x"],
    ["acme", "a b\n"],
    ["acme/a", "draft/"],
    ["part-x"],
    ["other", "draft/"],
  ];
  const names = await Promise.all(asks.map((a) => snapshotName(args(...a))));
  assertEquals(names[0], "snapshot-acme");
  assertEquals(new Set(names.map((n) => n.toLowerCase())).size, asks.length);
  for (const n of names) {
    assertMatch(n, /^(?:snapshot-[\w-]+|part-[0-9a-f]{32})$/);
  }
  // GitHub ignores the case of owner and repo names, so these are one ask.
  assertEquals(
    await snapshotName(args("Acme/A")),
    await snapshotName(args("acme/a")),
  );
});

// ---------------------------------------------------------------------- AC8

Deno.test("snapshot AC8: asked again, it reads GitHub again", async () => {
  const repos: FakeRepo[] = [{ name: "a", branches: ["main"] }];
  const f = github(repos);
  const before = await takeSnapshot(args("acme"), f);
  repos[0] = { name: "a", branches: ["main", "new"], issues: 1, prs: 1 };
  repos.push({ name: "b" });
  const after = await takeSnapshot(args("acme"), f);
  assertStringIncludes(before.text, "1 branch · 0 open issues · 0 open PRs");
  assertStringIncludes(after.text, "2 branches · 1 open issue · 1 open PR");
  assertEquals(after.items.length, 2);
});

// ---------------------------------------------------------------------- AC9

Deno.test("snapshot AC9: an owner or repo GitHub does not know fails, and nothing is stored", async () => {
  const f = github([{ name: "a" }]);
  for (
    const [owner, message] of [
      ["nobody", "GitHub has no user or organisation named nobody."],
      [
        "acme/zzz",
        "GitHub has no repo named acme/zzz that your gh login can see.",
      ],
    ]
  ) {
    const { writes, error } = await stored(f.gh, args(owner));
    assertEquals(error?.message, message);
    assertEquals(writes, []);
  }
});

Deno.test("snapshot AC9: what can't be an owner or a repo fails before any gh call", async () => {
  const f = github([]);
  for (
    const owner of ["a b", "acme/", "/a", "acme/a/b", "acme/..", "-f x", "a.b"]
  ) {
    await assertRejects(
      () => takeSnapshot(args(owner), f),
      Error,
      "is not a GitHub owner, or one repo as OWNER/NAME.",
    );
  }
  assertEquals(f.calls, []);
});

Deno.test("snapshot AC9: a fault at GitHub's end is tried once more, in both its forms", async () => {
  for (const fault of [HTTP_502, FAULT]) {
    for (const kind of ["owner", "details", "first"] as Kind[]) {
      const once = github(
        [{ name: "a" }],
        (c, a, nth) => c.kind === kind && nth === 1 ? fault : a,
      );
      assertEquals((await takeSnapshot(args("acme"), once)).items.length, 1);
      const always = github(
        [{ name: "a" }],
        (c, a) => c.kind === kind ? fault : a,
      );
      const { writes, error } = await stored(always.gh, args("acme"));
      assertMatch(
        error!.message,
        /^GitHub (had a fault|answered with an error)/,
      );
      assertEquals(writes, []);
      assertEquals(always.calls.filter((c) => c.kind === kind).length, 2);
    }
  }
});

Deno.test("snapshot AC9: any other error is not tried again, and is passed on", async () => {
  const cases: Array<[GhResult, string]> = [
    [graphqlError("API rate limit exceeded"), "API rate limit exceeded"],
    [{
      code: 4,
      stdout: "",
      stderr: "To get started with GitHub CLI, please run:  gh auth login\n",
      timedOut: false,
    }, "gh auth login"],
    [{
      code: null,
      stdout: "",
      stderr: "gh could not start: not found",
      timedOut: false,
    }, "gh could not start"],
    [{ code: 0, stdout: "<html>", stderr: "", timedOut: false }, "JSON"],
    [ok({ data: {} }), "not as expected"],
  ];
  for (const [reply, message] of cases) {
    const f = github([{ name: "a" }], () => reply);
    const { writes, error } = await stored(f.gh, args("acme"));
    assertStringIncludes(error!.message, message);
    assertEquals(writes, []);
    assertEquals(f.calls.length, 1);
  }
});

Deno.test("snapshot AC9: an answer in part, or with a repo missing, fails and stores nothing", async () => {
  const repos = Array.from({ length: 12 }, (_, i) => ({ name: `r${i}` }));
  const cut = (edit: (nodes: unknown[]) => unknown[]) =>
    github(repos, (c, a, nth) => {
      if (c.kind !== "details" || nth !== 2) return a;
      return ok({ data: { nodes: edit(JSON.parse(a.stdout).data.nodes) } });
    });
  for (
    const f of [
      cut((n) => n.slice(1)),
      cut((n) => [null, ...n.slice(1)]),
      cut((n) => [n[1], ...n.slice(1)]),
      github(
        repos,
        (c, a, nth) =>
          c.kind === "details" && nth === 2
            ? graphqlError(
              "Could not resolve to a node with the global id of 'R_r5'",
              JSON.parse(a.stdout).data,
            )
            : a,
      ),
    ]
  ) {
    const { writes, error } = await stored(f.gh, args("acme"));
    assert(error);
    assertEquals(writes, []);
  }
});

Deno.test("snapshot AC9: when GitHub does not answer, it stops at the deadline and says so", async () => {
  // A real process that never answers, for every call after the first.
  const real = makeRealGh("sleep");
  const f = github(Array.from({ length: 30 }, (_, i) => ({ name: `r${i}` })));
  const gh: Gh = (a, o) =>
    a[3].includes("repositoryOwner(") ? f.gh(a, o) : real(["30"], o);
  const start = Date.now();
  await assertRejects(
    () => takeSnapshot(args("acme"), { gh, deadlineMs: 300 }),
    Error,
    "GitHub did not answer in full within 0.3 s.",
  );
  assert(Date.now() - start < 3_000);
});

Deno.test("snapshot AC9: one deadline covers all calls, a second try too", async () => {
  const limits: number[] = [];
  const f = github(
    [{ name: "a" }],
    (c, a, nth) => c.kind === "details" && nth === 1 ? HTTP_502 : a,
  );
  const gh: Gh = async (a, o) => {
    limits.push(o!.timeoutMs!);
    await new Promise((r) => setTimeout(r, 30));
    return f.gh(a, o);
  };
  await takeSnapshot(args("acme"), { gh, deadlineMs: 5_000 });
  assertEquals(limits.length, 4);
  assert(limits.every((l, i) => l <= 5_000 - i * 25), String(limits));
  assert(DEADLINE_MS <= 7_500);
});

Deno.test("snapshot AC9: when one call fails, the others are ended", async () => {
  const real = makeRealGh("sleep");
  const f = github(
    Array.from({ length: 10 }, (_, i) => ({ name: `r${i}` })),
    (c, a, nth) => c.kind === "details" && nth === 1 ? graphqlError("No.") : a,
  );
  let held: Promise<GhResult> | undefined;
  const gh: Gh = (a, o) => {
    if (a.includes("ids[]=R_r5")) return held = real(["30"], o);
    return f.gh(a, o);
  };
  const start = Date.now();
  await assertRejects(() => takeSnapshot(args("acme"), { gh }), Error, "No.");
  assertEquals((await held!).code, null);
  assert(Date.now() - start < 3_000);
});

// --------------------------------------------------------------------- AC11

Deno.test("snapshot AC11: the new version changes nothing that was stored", async () => {
  const manifest = parse(
    await Deno.readTextFile(new URL("../../manifest.yaml", import.meta.url)),
  ) as Loaded;
  assertEquals(manifest.version, model.version);
  assertEquals(model.upgrades.at(-1)?.toVersion, model.version);
  assertEquals(model.upgrades.at(-1)?.upgradeAttributes({ a: 1 }), { a: 1 });
  assert(
    manifest.workflows.includes("workflow-github-inventory-recipe.yaml"),
  );
  assert(manifest.labels.includes("effects-read"));
});
