/**
 * Tests of repo-inventory's behaviour: `run` with a scripted fake `gh`. Each
 * reply has the shape of GitHub's GraphQL answer to the one query
 * repo-inventory sends, cut down to the fields it reads.
 *
 * Run with: make test
 *
 * @module
 */
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.19";
import { stub } from "jsr:@std/testing@1.0.21/mock";
import { parse } from "jsr:@std/yaml@1.0.10";
import {
  behaviour,
  type Deps,
  model,
  type Repo,
  ResultSchema,
  run,
  RunArgsSchema,
} from "./repo_inventory.ts";
import { type GhResult, makeRealGh, MAX_OUTPUT } from "./_lib/gh.ts";

// ------------------------------------------------------------------ fake gh

function ok(out: unknown): GhResult {
  return { code: 0, stdout: JSON.stringify(out), stderr: "", timedOut: false };
}

interface Node {
  name: string;
  /** manifest.yaml is a folder: GitHub's Blob fragment comes back as {}. */
  tree?: boolean;
  visibility?: string;
  isArchived?: boolean;
  pushedAt?: string | null;
  description?: string | null;
  manifest?:
    | { text: string | null; isTruncated?: boolean; isBinary?: boolean }
    | null;
}

function node(n: Node) {
  return {
    name: n.name,
    visibility: n.visibility ?? "PUBLIC",
    isArchived: n.isArchived ?? false,
    pushedAt: n.pushedAt === undefined ? "2026-12-01T10:00:00Z" : n.pushedAt,
    description: n.description === undefined ? null : n.description,
    manifest: n.tree
      ? {}
      : n.manifest === undefined
      ? null
      : n.manifest === null
      ? null
      : {
        text: n.manifest.text,
        isTruncated: n.manifest.isTruncated ?? false,
        isBinary: n.manifest.isBinary ?? false,
      },
  };
}

/** One GraphQL page for `login`. */
function page(
  login: string,
  nodes: Node[],
  next: string | null = null,
) {
  return {
    data: {
      repositoryOwner: {
        login,
        repositories: {
          pageInfo: { hasNextPage: next !== null, endCursor: next },
          nodes: nodes.map(node),
        },
      },
    },
  };
}

/** The value of `-f KEY=VALUE` (or `-F`) in a gh call's arguments. */
function field(args: string[], key: string): string | undefined {
  for (let i = 0; i < args.length - 1; i++) {
    if (
      (args[i] === "-f" || args[i] === "-F" || args[i] === "--raw-field" ||
        args[i] === "--field") && args[i + 1].startsWith(`${key}=`)
    ) {
      return args[i + 1].slice(key.length + 1);
    }
  }
  return undefined;
}

/** A fake gh that answers each call with the next reply, recording the calls. */
function fake(replies: Array<GhResult | unknown>) {
  const calls: string[][] = [];
  const deps: Deps = {
    gh: (args) => {
      calls.push(args);
      const r = replies.shift();
      if (r === undefined) {
        throw new Error(`fake gh has no reply left for: gh ${args.join(" ")}`);
      }
      const reply = typeof r === "object" && r !== null && "timedOut" in r
        ? r as GhResult
        : ok(r);
      return Promise.resolve(reply);
    },
  };
  return { deps, calls };
}

const NO_SETTINGS = {};
const args = (owner: string) => RunArgsSchema.parse({ owner });

const MANIFEST = (name: string, version: string) =>
  `manifestVersion: 1\nname: "${name}"\nversion: "${version}"\ndescription: "x"\n`;

// --------------------------------------------------------------------- AC1

Deno.test("AC1: an organisation's repos, newest push first, with every field", async () => {
  const f = fake([page("puddle-works", [
    {
      name: "older",
      visibility: "PRIVATE",
      pushedAt: "2026-11-01T08:00:00Z",
      description: "An older one",
    },
    {
      name: "capture-spec",
      visibility: "PUBLIC",
      pushedAt: "2026-12-11T15:44:27Z",
      description: "The spec",
      manifest: { text: MANIFEST("@puddleworks/capture-spec", "2026.12.09.1") },
    },
    {
      name: "old-thing",
      visibility: "PRIVATE",
      isArchived: true,
      pushedAt: "2026-10-01T14:10:36Z",
    },
  ])]);
  const items = await run(args("puddle-works"), NO_SETTINGS, f.deps);
  assertEquals(items.map((i) => i.name), [
    "capture-spec",
    "older",
    "old-thing",
  ]);
  assertEquals(items[0], {
    owner: "puddle-works",
    name: "capture-spec",
    visibility: "public",
    archived: false,
    pushedAt: "2026-12-11T15:44:27Z",
    description: "The spec",
    manifest: {
      status: "found",
      name: "@puddleworks/capture-spec",
      version: "2026.12.09.1",
    },
    text:
      "capture-spec · public · pushed 2026-12-11T15:44:27Z · @puddleworks/capture-spec 2026.12.09.1 · The spec",
  });
  assertEquals(
    items[1].text,
    "older · private · pushed 2026-11-01T08:00:00Z · manifest: none · An older one",
  );
  assertEquals(
    items[2].text,
    "old-thing · private · archived · pushed 2026-10-01T14:10:36Z · manifest: none",
  );
  assertEquals(items[2].archived, true);
  assertEquals(items[2].description, null);
});

Deno.test("AC1: repos never pushed come last, and equal times sort by name", async () => {
  const f = fake([page("acme", [
    { name: "never", pushedAt: null },
    { name: "b", pushedAt: "2026-12-01T10:00:00Z" },
    { name: "a", pushedAt: "2026-12-01T10:00:00Z" },
    { name: "newest", pushedAt: "2026-12-02T10:00:00Z" },
  ])]);
  const items = await run(args("acme"), NO_SETTINGS, f.deps);
  assertEquals(items.map((i) => i.name), ["newest", "a", "b", "never"]);
  assertEquals(items[3].pushedAt, null);
  assertEquals(items[3].text, "never · public · never pushed · manifest: none");
});

Deno.test("AC1: an internal repo, and a description over several lines, are shown plainly", async () => {
  const f = fake([page("acme", [
    { name: "in", visibility: "INTERNAL", description: "one\n  two\tthree  " },
  ])]);
  const [item] = await run(args("acme"), NO_SETTINGS, f.deps);
  assertEquals(item.visibility, "internal");
  assertEquals(item.description, "one two three");
  assertStringIncludes(item.text, "· one two three");
});

// --------------------------------------------------------------------- AC2

Deno.test("AC2: a user's repos, asked for as the owner's own only", async () => {
  const f = fake([page("octo-org", [
    { name: "rocket", pushedAt: "2026-12-11T10:00:00Z" },
    { name: "comet", visibility: "PRIVATE", pushedAt: "2026-12-10T10:00:00Z" },
  ])]);
  const items = await run(args("octo-org"), NO_SETTINGS, f.deps);
  assertEquals(items.map((i) => [i.owner, i.name, i.visibility]), [
    ["octo-org", "rocket", "public"],
    ["octo-org", "comet", "private"],
  ]);
  assertEquals(f.calls.length, 1);
  const query = field(f.calls[0], "query") ?? "";
  assertStringIncludes(query, "ownerAffiliations: [OWNER]");
  assertStringIncludes(query, 'object(expression: "HEAD:manifest.yaml")');
  assertEquals(field(f.calls[0], "owner"), "octo-org");
});

Deno.test("AC2: a login gh -F would retype is sent as text", async () => {
  for (const login of ["12345", "null", "true", "false"]) {
    const f = fake([page(login, [])]);
    await run(args(login), NO_SETTINGS, f.deps);
    const i = f.calls[0].indexOf(`owner=${login}`);
    assert(i > 0, login);
    assertEquals(f.calls[0][i - 1], "-f", login);
    assert(!f.calls[0].includes("-F"), login);
  }
});

Deno.test("AC2: the owner is named as GitHub spells it", async () => {
  const f = fake([page("Puddle-Works", [{ name: "x" }])]);
  const [item] = await run(args(" puddle-works "), NO_SETTINGS, f.deps);
  assertEquals(field(f.calls[0], "owner"), "puddle-works");
  assertEquals(item.owner, "Puddle-Works");
});

// --------------------------------------------------------------------- AC3

Deno.test("AC3: manifest found, none, or unreadable", async () => {
  const f = fake([page(
    "acme",
    [
      {
        name: "found",
        manifest: { text: MANIFEST("@acme/found", "2026.1.2.1") },
      },
      { name: "none", manifest: null },
      { name: "bad-yaml", manifest: { text: "name: [unclosed\n" } },
      { name: "a-list", manifest: { text: "- name\n- version\n" } },
      { name: "no-version", manifest: { text: 'name: "@acme/x"\n' } },
      { name: "no-name", manifest: { text: "version: 2026.1.2.1\n" } },
      { name: "numeric", manifest: { text: "name: n\nversion: 3\n" } },
      { name: "binary", manifest: { text: null, isBinary: true } },
      { name: "a-folder", tree: true },
      { name: "one-ten", manifest: { text: "name: n\nversion: 1.10\n" } },
      {
        name: "truncated",
        manifest: { text: MANIFEST("@acme/t", "1"), isTruncated: true },
      },
    ].map((n, i) => ({
      ...n,
      pushedAt: `2026-12-${String(20 - i).padStart(2, "0")}T00:00:00Z`,
    })),
  )]);
  const items = await run(args("acme"), NO_SETTINGS, f.deps);
  const by = Object.fromEntries(items.map((i) => [i.name, i]));
  assertEquals(by.found.manifest, {
    status: "found",
    name: "@acme/found",
    version: "2026.1.2.1",
  });
  assertStringIncludes(by.found.text, "· @acme/found 2026.1.2.1");
  assertEquals(by.none.manifest, { status: "none", name: null, version: null });
  assertStringIncludes(by.none.text, "· manifest: none");
  assertEquals(by["bad-yaml"].manifest, {
    status: "unreadable",
    name: null,
    version: null,
  });
  assertStringIncludes(by["bad-yaml"].text, "· manifest.yaml unreadable");
  assertEquals(by["a-list"].manifest.status, "unreadable");
  assertEquals(by["no-version"].manifest, {
    status: "unreadable",
    name: "@acme/x",
    version: null,
  });
  assertEquals(by["no-name"].manifest, {
    status: "unreadable",
    name: null,
    version: "2026.1.2.1",
  });
  assertEquals(by.numeric.manifest, {
    status: "found",
    name: "n",
    version: "3",
  });
  assertEquals(by.binary.manifest.status, "unreadable");
  assertEquals(by["a-folder"].manifest, {
    status: "none",
    name: null,
    version: null,
  });
  assertEquals(by["one-ten"].manifest.version, "1.10");
  assertEquals(by.truncated.manifest.status, "unreadable");
});

// --------------------------------------------------------------------- AC4

Deno.test("AC4: an owner with no repos the login can see gives no items", async () => {
  const f = fake([page("empty-org", [])]);
  assertEquals(await run(args("empty-org"), NO_SETTINGS, f.deps), []);
});

Deno.test("AC4: the recipe's empty answer is the agreed one", () => {
  assertEquals(recipeTag().empty, "That owner has no repos I can see.");
});

// --------------------------------------------------------------------- AC5

Deno.test("AC5: every gh call is a read-only GraphQL query", async () => {
  const f = fake([
    page("acme", [{ name: "a" }], "CURSOR1"),
    page("acme", [{ name: "b" }]),
  ]);
  await run(args("acme"), NO_SETTINGS, f.deps);
  assertEquals(f.calls.length, 2);
  for (const call of f.calls) {
    assertEquals(call.slice(0, 2), ["api", "graphql"]);
    const query = field(call, "query") ?? "";
    assert(query.trimStart().startsWith("query"), query);
    assert(!/mutation/i.test(query), query);
    assert(!call.includes("-X") && !call.includes("--method"), call.join(" "));
    assert(!call.includes("--input"), call.join(" "));
  }
});

Deno.test("AC5: run writes no files: the tests run without write permission", async () => {
  // Any file write inside run would throw here; make test, the README and
  // CI all run these tests without --allow-write.
  assert((await Deno.permissions.query({ name: "write" })).state !== "granted");
  const f = fake([
    page("acme", [{ name: "a", manifest: { text: MANIFEST("@a/a", "1") } }]),
  ]);
  const [item] = await run(args("acme"), NO_SETTINGS, f.deps);
  assertEquals(item.manifest.status, "found");
});

Deno.test("AC5: the method writes only its result and one repo record per repo", async () => {
  const f = fake([page("puddle-works", [
    { name: "a.b", pushedAt: "2026-12-01T00:00:00Z" },
    { name: "x--y", pushedAt: "2026-12-02T00:00:00Z" },
  ])]);
  const sorted = await run(args("puddle-works"), NO_SETTINGS, f.deps);
  using _run = stub(behaviour, "run", () => Promise.resolve(sorted));
  const writes: Array<
    { spec: string; name: string; data: Record<string, unknown> }
  > = [];
  const out = await model.methods.run.execute(args("puddle-works"), {
    globalArgs: {},
    writeResource: (spec, name, data) => {
      writes.push({ spec, name, data });
      return Promise.resolve({ name });
    },
  });
  assertEquals(writes.map((w) => [w.spec, w.name]), [
    ["result", "result-puddle-works"],
    ["repo", "repo-puddle-works.x--y"],
    ["repo", "repo-puddle-works.a~b"],
  ]);
  assertEquals(out.dataHandles.length, 3);
  assertEquals(ResultSchema.safeParse(writes[0].data).success, true);
  const items = (writes[0].data as { items: Repo[] }).items;
  assertEquals(items.map((i) => i.name), ["x--y", "a.b"]);
  assertEquals(writes[1].data, items[0] as unknown as Record<string, unknown>);
  assertEquals(
    model.resources.repo.schema.safeParse(writes[2].data).success,
    true,
  );
});

Deno.test("records: every name passes swamp's data-name rule and no two repos share one", async () => {
  // swamp's DataMetadataSchema: no '..', '/', '\\' or NUL; portable names
  // also avoid < > : " | ? * and a trailing dot or space.
  const swampOk = (n: string) =>
    !n.includes("..") && !/[\/\\\0<>:"|?*]/.test(n) && !/[. ]$/.test(n);
  const names = [".github", "a..b", "a.b", "a_b", "a-b", "x.", ".x.", "..."];
  const f = fake([page("swamp-club", names.map((name) => ({ name })))]);
  const sorted = await run(args("swamp-club"), NO_SETTINGS, f.deps);
  using _run = stub(behaviour, "run", () => Promise.resolve(sorted));
  const written: string[] = [];
  await model.methods.run.execute(args("swamp-club"), {
    globalArgs: {},
    writeResource: (spec, name) => {
      if (spec === "repo") written.push(name);
      return Promise.resolve({ name });
    },
  });
  assertEquals(written.length, names.length);
  assertEquals(new Set(written).size, names.length);
  for (const n of written) assert(swampOk(n), n);
  assert(written.includes("repo-swamp-club.~github"));
});

// ------------------------------------------------------------------- paging

Deno.test("paging: pages are joined, each asked for after the last cursor", async () => {
  const f = fake([
    page("acme", [{ name: "a", pushedAt: "2026-12-03T00:00:00Z" }], "C1"),
    page("acme", [{ name: "b", pushedAt: "2026-12-02T00:00:00Z" }], "C2"),
    page("acme", [{ name: "c", pushedAt: "2026-12-01T00:00:00Z" }]),
  ]);
  const items = await run(args("acme"), NO_SETTINGS, f.deps);
  assertEquals(items.map((i) => i.name), ["a", "b", "c"]);
  assertEquals(f.calls.map((c) => field(c, "cursor")), [undefined, "C1", "C2"]);
  // Pages follow the name, which a push mid-run can't move, so no repo is
  // skipped between pages; run sorts newest push first itself.
  for (const c of f.calls) {
    assertStringIncludes(
      field(c, "query") ?? "",
      "orderBy: {field: NAME, direction: ASC}",
    );
  }
});

Deno.test("paging: a repo met twice across pages is listed once", async () => {
  const f = fake([
    page("acme", [{ name: "a" }, { name: "b" }], "C1"),
    page("acme", [{ name: "b" }, { name: "c" }]),
  ]);
  const items = await run(args("acme"), NO_SETTINGS, f.deps);
  assertEquals(items.map((i) => i.name).sort(), ["a", "b", "c"]);
});

Deno.test("paging: past 30 pages it fails rather than answer in part", async () => {
  const replies = Array.from(
    { length: 31 },
    (_, i) => page("big", [{ name: `r${i}` }], `C${i}`),
  );
  const f = fake(replies);
  await assertRejects(
    () => run(args("big"), NO_SETTINGS, f.deps),
    Error,
    "more than 3000 repos",
  );
  assertEquals(f.calls.length, 30);
});

// ----------------------------------------------------------- choice 1A

Deno.test("choice 1A: an owner GitHub doesn't know fails the run", async () => {
  const f = fake([{ data: { repositoryOwner: null } }]);
  await assertRejects(
    () => run(args("puddleworks"), NO_SETTINGS, f.deps),
    Error,
    "GitHub has no user or organisation named puddleworks.",
  );
});

Deno.test("choice 1A: an owner that can't be a login fails before any gh call", async () => {
  for (
    const bad of ["a b", "a/b", "x".repeat(40), "a.b", "a:b", "a\nb"]
  ) {
    const f = fake([]);
    await assertRejects(
      () => run(args(bad), NO_SETTINGS, f.deps),
      Error,
      `GitHub has no user or organisation named ${bad}.`,
    );
    assertEquals(f.calls.length, 0, bad);
  }
});

Deno.test("choice 1A: older and managed logins are asked of GitHub, not refused", async () => {
  for (const login of ["old--name", "trailing-", "-lead", "emu_user"]) {
    const f = fake([page(login, [{ name: "r" }])]);
    const [item] = await run(args(login), NO_SETTINGS, f.deps);
    assertEquals(field(f.calls[0], "owner"), login);
    assertEquals(item.owner, login);
  }
});

// ----------------------------------------------------------------- failures

Deno.test("failures: gh's own message is passed on", async () => {
  const f = fake([{
    code: 1,
    stdout: "",
    stderr: "To get started with GitHub CLI, please run:  gh auth login\n",
    timedOut: false,
  }]);
  await assertRejects(
    () => run(args("acme"), NO_SETTINGS, f.deps),
    Error,
    "gh api graphql failed: To get started with GitHub CLI, please run:  gh auth login",
  );
});

Deno.test("failures: a call that runs out of time", async () => {
  const f = fake([{ code: null, stdout: "", stderr: "", timedOut: true }]);
  await assertRejects(
    () => run(args("acme"), NO_SETTINGS, f.deps),
    Error,
    "gh api graphql took longer than 15 s.",
  );
});

Deno.test("failures: GraphQL errors fail the run with GitHub's first message", async () => {
  const f = fake([{
    data: null,
    errors: [{
      message: "Resource protected by organization SAML enforcement.",
    }],
  }]);
  await assertRejects(
    () => run(args("acme"), NO_SETTINGS, f.deps),
    Error,
    "GitHub answered with an error: Resource protected by organization SAML enforcement.",
  );
});

Deno.test("failures: gh's exit 1 with GitHub's errors in its answer gives GitHub's message", async () => {
  const f = fake([{
    code: 1,
    stdout: JSON.stringify({
      data: { repositoryOwner: null },
      errors: [{
        type: "FORBIDDEN",
        message:
          "Although you appear to have the correct authorization credentials, the org has an IP allow list.",
      }],
    }),
    stderr:
      "gh: Although you appear to have the correct authorization credentials\n",
    timedOut: false,
  }]);
  await assertRejects(
    () => run(args("acme"), NO_SETTINGS, f.deps),
    Error,
    "GitHub answered with an error: Although you appear to have the correct authorization credentials, the org has an IP allow list.",
  );
});

Deno.test("failures: an answer cut at gh's output limit says so", async () => {
  const f = fake([{
    code: 0,
    stdout: "x".repeat(MAX_OUTPUT),
    stderr: "",
    timedOut: false,
  }]);
  await assertRejects(
    () => run(args("acme"), NO_SETTINGS, f.deps),
    Error,
    "answer was over 8 MiB",
  );
});

Deno.test("failures: an answer that isn't JSON, or isn't the shape asked for", async () => {
  const notJson = fake([{
    code: 0,
    stdout: "<html>",
    stderr: "",
    timedOut: false,
  }]);
  await assertRejects(
    () => run(args("acme"), NO_SETTINGS, notJson.deps),
    Error,
    "did not answer with JSON",
  );
  const wrong = fake([{ data: { repositoryOwner: { login: "acme" } } }]);
  await assertRejects(
    () => run(args("acme"), NO_SETTINGS, wrong.deps),
    Error,
    "did not answer with the repos expected",
  );
});

// -------------------------------------------------------------------- recipe

const wf = (name: string) =>
  parse(
    Deno.readTextFileSync(new URL(`../../workflows/${name}`, import.meta.url)),
  ) as {
    tags: Record<string, string>;
    inputs: { required: string[] };
    jobs: Array<
      {
        steps: Array<
          {
            task: {
              modelIdOrName: string;
              methodName: string;
              inputs: Record<string, unknown>;
            };
          }
        >;
      }
    >;
  };
function recipeTag() {
  return JSON.parse(
    wf("workflow-repo-inventory-recipe.yaml").tags.puddlerouterRecipe,
  );
}

Deno.test("recipe: the pattern takes both agreed phrases and captures the owner", () => {
  const tag = recipeTag();
  const re = new RegExp(tag.pattern, "i");
  const take = (p: string) => p.match(re)?.[tag.inputs.owner.capture];
  assertEquals(take("repo inventory for puddle-works"), "puddle-works");
  assertEquals(take("repo inventory for octo-org"), "octo-org");
  assertEquals(take("Repo inventory for puddle-works?"), "puddle-works");
  assertEquals(take("repo inventory for puddle-works/capture"), undefined);
  // Managed (EMU) logins have underscores; run takes them, so the recipe does.
  assertEquals(take("repo inventory for acme_emu"), "acme_emu");
  assertEquals(tag.inputs.owner.as, "word");
  assertEquals(tag.extension, "@puddleworks/repo-inventory");
  assertEquals(tag.dataName, "result-{owner}");
  assertEquals(tag.each, { path: "items", line: "{text}" });
});

Deno.test("recipe: every capture of the agreed phrases passes the recipe engine's shapes", () => {
  // @puddleworks/recipes _lib/config.ts SHAPES
  const word = /^[\w.-]{1,64}$/;
  const tag = recipeTag();
  const re = new RegExp(tag.pattern, "i");
  for (
    const phrase of [
      "repo inventory for puddle-works",
      "repo inventory for octo-org",
    ]
  ) {
    const m = phrase.match(re);
    assert(m, phrase);
    assert(word.test(m[tag.inputs.owner.capture]), phrase);
  }
  assertEquals(
    tag.source.url,
    "http://127.0.0.1:3002/requests/62d6a391-9f24-427c-802b-1dac14d41dfc",
  );
  assertEquals(tag.source.version, 1);
});

Deno.test("recipe: it runs the model's run method with the owner", () => {
  const recipe = wf("workflow-repo-inventory-recipe.yaml");
  const task = recipe.jobs[0].steps[0].task;
  assertEquals(task.modelIdOrName, "repo-inventory-model");
  assertEquals(task.methodName, "run");
  assertEquals(task.inputs, { owner: "${{ inputs.owner }}" });
  assertEquals(recipe.inputs.required, ["owner"]);
  assert(recipe.tags.maxReruns && recipe.tags.maxWallClock);
});

Deno.test("recipe: every repo reaches the answer, not only the engine's first 20 lines", async () => {
  const many = Array.from({ length: 54 }, (_, i) => ({
    name: `r${String(i).padStart(2, "0")}`,
    pushedAt: `2026-12-01T00:${String(59 - i).padStart(2, "0")}:00Z`,
  }));
  const sorted = await run(
    args("acme"),
    NO_SETTINGS,
    fake([page("acme", many)]).deps,
  );
  using _run = stub(behaviour, "run", () => Promise.resolve(sorted));
  let result: Record<string, unknown> = {};
  await model.methods.run.execute(args("acme"), {
    globalArgs: {},
    writeResource: (spec, name, data) => {
      if (spec === "result") result = data;
      return Promise.resolve({ name });
    },
  });
  // The recipe engine fills its template from the result's own fields, as
  // @puddleworks/recipes 2026.11.27.1 _lib/config.ts render() does.
  const tag = recipeTag();
  const answer = tag.template.replace(
    /\{(\w+)\}/g,
    (_: string, k: string) => String(result[k]),
  );
  const lines = answer.split("\n");
  assertEquals(lines.length, 54);
  assertEquals(lines[0], sorted[0].text);
  assertEquals(lines[53], sorted[53].text);
  assert(!answer.includes("more"));
});

Deno.test("recipe: its each.line renders an item's text", async () => {
  const f = fake([page("acme", [{ name: "a", description: "d" }])]);
  const [item] = await run(args("acme"), NO_SETTINGS, f.deps);
  const line = recipeTag().each.line.replace(
    /\{(\w+)\}/g,
    (_: string, k: string) =>
      String((item as unknown as Record<string, unknown>)[k]),
  );
  assertEquals(
    line,
    "a · public · pushed 2026-12-01T10:00:00Z · manifest: none · d",
  );
});

// ------------------------------------------------------------------ logging

Deno.test("logging: the method says whose repos it lists, and how many it wrote", async () => {
  const f = fake([page("puddle-works", [{ name: "a" }, { name: "b" }])]);
  const sorted = await run(args("puddle-works"), NO_SETTINGS, f.deps);
  using _run = stub(behaviour, "run", () => Promise.resolve(sorted));
  const logged: Array<[string, Record<string, unknown>]> = [];
  await model.methods.run.execute(args("puddle-works"), {
    globalArgs: {},
    writeResource: (_spec, name) => Promise.resolve({ name }),
    logger: {
      info: (message: string, props: Record<string, unknown>) => {
        logged.push([message, props]);
      },
    },
  });
  assertEquals(logged, [
    ["Listing the repos of {owner}", { owner: "puddle-works" }],
    ["Wrote {count} repo records of {owner}", {
      count: 2,
      owner: "puddle-works",
    }],
  ]);
});

// ------------------------------------------------------------- the real gh

Deno.test("gh runner: a call past its time limit is stopped and says so", async () => {
  const r = await makeRealGh("sleep")(["5"], { timeoutMs: 100 });
  assertEquals(r.timedOut, true);
  assertEquals(r.code, null);
});

Deno.test("gh runner: a gh that can't start says so", async () => {
  const r = await makeRealGh("gh-that-is-not-there-x9")(["api"]);
  assertEquals(r.code, null);
  assertEquals(r.timedOut, false);
  assertStringIncludes(r.stderr, "could not start");
});

// ------------------------------------------------------- one result per owner

async function resultNameFor(owner: string, login = owner): Promise<string> {
  const sorted = await run(
    args(owner),
    NO_SETTINGS,
    fake([page(login, [{ name: "a" }])]).deps,
  );
  using _run = stub(behaviour, "run", () => Promise.resolve(sorted));
  let name = "";
  await model.methods.run.execute(args(owner), {
    globalArgs: {},
    writeResource: (spec, instance) => {
      if (spec === "result") name = instance;
      return Promise.resolve({ name: instance });
    },
  });
  return name;
}

Deno.test("result: each owner keeps its own latest inventory", async () => {
  assertEquals(await resultNameFor("puddle-works"), "result-puddle-works");
  assertEquals(await resultNameFor("octo-org"), "result-octo-org");
  assertEquals(await resultNameFor("acme_emu"), "result-acme_emu");
});

Deno.test("recipe: it reads the result its own run wrote, named by the owner as typed", async () => {
  // @puddleworks/recipes 2026.11.27.1 _lib/config.ts dataNameFor: each
  // {input} in dataName is the input as captured, with anything outside
  // [\w.-] made "-".
  const tag = recipeTag();
  const re = new RegExp(tag.pattern, "i");
  for (
    const [phrase, login] of [
      ["repo inventory for puddle-works", "puddle-works"],
      ["repo inventory for octo-org", "octo-org"],
      ["Repo inventory for Puddle-Works?", "puddle-works"],
    ]
  ) {
    const owner = phrase.match(re)![tag.inputs.owner.capture];
    const wanted = tag.dataName.replace(
      /\{(\w+)\}/g,
      (_: string, k: string) =>
        ({ owner } as Record<string, string>)[k].replace(/[^\w.-]+/g, "-"),
    );
    assertEquals(await resultNameFor(owner, login), wanted, phrase);
  }
});
