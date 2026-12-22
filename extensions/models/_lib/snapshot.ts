/**
 * The snapshot of one GitHub repo, or of every repo an owner owns: branches,
 * recent commits, open issues and pull requests, and unchecked TODO.md items.
 *
 * It only reads: every call is a GraphQL query through gh, with gh's own
 * sign-in. A snapshot is whole or not given: any failed call, a repo missing
 * from an answer, or the deadline throws.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { type Gh, type GhResult, makeRealGh, MAX_OUTPUT } from "./gh.ts";

/** Arguments for `snapshot`. */
export const SnapshotArgsSchema = z.object({
  owner: z.string().min(1).describe(
    "The GitHub organisation or user whose repos to read (puddle-works), or one repo as OWNER/NAME",
  ),
  branchPrefix: z.string().default("").describe(
    "List only branches whose names start with this, such as draft/. Leave it out for every branch.",
  ),
});
/** The inputs of one snapshot. */
export type SnapshotArgs = z.infer<typeof SnapshotArgsSchema>;

/** One branch and the commit it points at. */
export const BranchSchema = z.object({ name: z.string(), sha: z.string() });

/** One commit on the default branch. */
export const CommitSchema = z.object({
  sha: z.string(),
  /** The first line of its message. */
  message: z.string(),
  committedAt: z.string(),
});

/** One open issue or pull request. */
export const TicketSchema = z.object({
  number: z.number().int(),
  title: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

/** Open issues or pull requests: the exact count, and the newest of them. */
export const TicketsSchema = z.object({
  count: z.number().int(),
  /** The most recently updated first, 100 at most. */
  items: z.array(TicketSchema),
  /** True when there are more than the items listed. */
  cut: z.boolean(),
});
type Tickets = z.infer<typeof TicketsSchema>;

/** One repo in a snapshot. */
export const RepoSnapshotSchema = z.object({
  owner: z.string(),
  name: z.string(),
  visibility: z.enum(["public", "private", "internal"]),
  archived: z.boolean(),
  description: z.string().nullable(),
  /** Null when the repo has no commits, or no branch of that name. */
  defaultBranch: z.string().nullable(),
  /** Every branch, whatever the prefix asked for. */
  branchCount: z.number().int(),
  /** The branches whose names start with the prefix asked for; all without one. */
  branches: z.array(BranchSchema),
  /** The default branch's history; null when it has none. */
  commits: z.object({
    count: z.number().int(),
    firstAt: z.string(),
    lastAt: z.string(),
    /** The 10 most recent. */
    recent: z.array(CommitSchema),
  }).nullable(),
  openIssues: TicketsSchema,
  openPullRequests: TicketsSchema,
  /** TODO.md at the root of the default branch. */
  todo: z.object({
    /** unreadable: GitHub cut it short, or calls it binary. */
    status: z.enum(["found", "none", "unreadable"]),
    unchecked: z.array(z.string()),
  }),
  /** The repo on one line, which the recipe shows. */
  text: z.string(),
});
/** One repo in a snapshot. */
export type RepoSnapshot = z.infer<typeof RepoSnapshotSchema>;

/** One snapshot. */
export const SnapshotSchema = z.object({
  args: SnapshotArgsSchema,
  /** Every repo, archived ones included, newest commit first. */
  items: z.array(RepoSnapshotSchema),
  archivedCount: z.number().int(),
  /** The recipe's answer: a line per repo not archived, then how many were left out. */
  text: z.string(),
  takenAt: z.iso.datetime(),
});
/** One snapshot, as written to the snapshot resource. */
export type Snapshot = z.infer<typeof SnapshotSchema>;

/** What `takeSnapshot` reaches the world through. Tests pass a fake gh. */
export interface SnapshotDeps {
  gh: Gh;
  /** The time limit of the whole read; {@link DEADLINE_MS} when left out. */
  deadlineMs?: number;
}

/**
 * The time limit of the whole read. The recipe has 10 s, and swamp and the
 * recipe engine need up to about 1.5 s of them.
 */
export const DEADLINE_MS = 7_500;

/** What the answer says when the login can see no repo of the owner. */
export const NO_REPOS = "No repositories found for that owner.";

/** Repos read per call, and calls at once: fewer, bigger calls were slower. */
const REPOS_PER_CALL = 5;
const CALLS_AT_ONCE = 16;

const LOGIN = /^[A-Za-z0-9_-]{1,39}$/;
const REPO_NAME = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

const OWNER_QUERY = `query($owner: String!, $cursor: String) {
  repositoryOwner(login: $owner) {
    repositories(first: 100, after: $cursor, ownerAffiliations: [OWNER],
                 orderBy: {field: NAME, direction: ASC}) {
      pageInfo { hasNextPage endCursor }
      nodes { id }
    }
  }
}`;

const REPO_QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) { id }
}`;

const TICKETS =
  "first: 100, states: OPEN, orderBy: {field: UPDATED_AT, direction: DESC}";

const DETAILS_QUERY = `query($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on Repository {
      id name owner { login } visibility isArchived description
      issues(${TICKETS}) {
        totalCount nodes { number title createdAt updatedAt }
      }
      pullRequests(${TICKETS}) {
        totalCount nodes { number title createdAt updatedAt }
      }
      refs(refPrefix: "refs/heads/", first: 100) {
        pageInfo { hasNextPage endCursor }
        nodes { name target { oid } }
      }
      defaultBranchRef {
        name
        target {
          ... on Commit {
            oid committedDate
            history(first: 10) {
              totalCount nodes { oid messageHeadline committedDate }
            }
          }
        }
      }
      todo: object(expression: "HEAD:TODO.md") {
        ... on Blob { text isTruncated isBinary }
      }
    }
  }
}`;

const BRANCHES_QUERY = `query($id: ID!, $cursor: String!) {
  node(id: $id) {
    ... on Repository {
      refs(refPrefix: "refs/heads/", first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes { name target { oid } }
      }
    }
  }
}`;

const TicketsPage = z.object({
  totalCount: z.number().int(),
  nodes: z.array(TicketSchema),
});
const PageInfo = z.object({
  hasNextPage: z.boolean(),
  endCursor: z.string().nullable().optional(),
});
const RefsPage = z.object({
  pageInfo: PageInfo,
  nodes: z.array(
    z.object({ name: z.string(), target: z.object({ oid: z.string() }) }),
  ),
});
const OwnerPage = z.object({
  repositoryOwner: z.object({
    repositories: z.object({
      pageInfo: PageInfo,
      nodes: z.array(z.object({ id: z.string() })),
    }),
  }).nullable(),
});
const RawRepo = z.object({
  id: z.string(),
  name: z.string(),
  owner: z.object({ login: z.string() }),
  visibility: z.string().transform((v) => v.toLowerCase()).pipe(
    RepoSnapshotSchema.shape.visibility,
  ),
  isArchived: z.boolean(),
  description: z.string().nullable(),
  issues: TicketsPage,
  pullRequests: TicketsPage,
  refs: RefsPage,
  defaultBranchRef: z.object({
    name: z.string(),
    target: z.object({
      oid: z.string(),
      committedDate: z.string(),
      history: z.object({
        totalCount: z.number().int().min(1),
        nodes: z.array(z.object({
          oid: z.string(),
          messageHeadline: z.string(),
          committedDate: z.string(),
        })),
      }),
    }),
  }).nullable(),
  // A TODO.md that is a folder comes back as {}.
  todo: z.object({
    text: z.string().nullable(),
    isTruncated: z.boolean(),
    isBinary: z.boolean().nullable(),
  }).partial().nullable(),
});
type RawRepo = z.infer<typeof RawRepo>;
const FirstCommit = z.object({
  defaultBranchRef: z.object({
    target: z.object({
      history: z.object({
        pageInfo: z.object({ hasNextPage: z.literal(false) }),
        nodes: z.array(z.object({ committedDate: z.string() })).length(1),
      }),
    }),
  }),
});

/** GitHub's own words for a fault at its end, in an answer's errors. */
const SERVER_FAULT = /something went wrong while executing your query/i;
/** The same, as gh reports an HTTP 5xx. */
const HTTP_5XX = /\bHTTP 5\d\d\b/;

class ServerError extends Error {}

/** Text on one line, without control characters. */
function oneLine(text: string): string {
  // deno-lint-ignore no-control-regex
  return text.replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, " ").trim();
}

/** What one gh call gave, as GraphQL data, or the reason there is none. */
function dataOf(r: GhResult, deadlineMs: number): unknown {
  if (r.timedOut) {
    throw new Error(
      `GitHub did not answer in full within ${deadlineMs / 1000} s.`,
    );
  }
  const said = oneLine(r.stderr.trim().split("\n")[0]).replace(/^gh: /, "");
  if (r.code === null) throw new Error(said || "gh did not run.");
  if (HTTP_5XX.test(r.stderr)) {
    throw new ServerError(`GitHub had a fault of its own: ${said}`);
  }
  let answer: { data?: unknown; errors?: Array<{ message?: unknown }> } | null;
  try {
    answer = JSON.parse(r.stdout);
  } catch {
    if (r.code !== 0) {
      throw new Error(`gh failed: ${said || `exit code ${r.code}`}`);
    }
    throw new Error(
      new TextEncoder().encode(r.stdout).length >= MAX_OUTPUT
        ? `GitHub's answer was over ${MAX_OUTPUT / 1024 / 1024} MiB.`
        : "gh did not answer with JSON.",
    );
  }
  if (Array.isArray(answer?.errors) && answer.errors.length > 0) {
    const messages = answer.errors.map((e) => e?.message).filter((m) =>
      typeof m === "string" && m !== ""
    ) as string[];
    const message = `GitHub answered with an error: ${
      oneLine(messages[0] ?? "no message given")
    }`;
    throw messages.some((m) => SERVER_FAULT.test(m))
      ? new ServerError(message)
      : new Error(message);
  }
  if (r.code !== 0) {
    throw new Error(`gh failed: ${said || `exit code ${r.code}`}`);
  }
  return answer?.data;
}

function shaped<T>(schema: z.ZodType<T>, data: unknown): T {
  const r = schema.safeParse(data);
  if (r.success) return r.data;
  const at = r.error.issues[0]?.path.join(".") || "its data";
  throw new Error(`GitHub's answer was not as expected, at ${at}.`);
}

/** Sends queries through gh, all under one deadline and one stop. */
class Reader {
  readonly #stop = new AbortController();
  readonly #deadlineMs: number;
  readonly #end: number;

  constructor(private readonly gh: Gh, deadlineMs: number) {
    this.#deadlineMs = deadlineMs;
    this.#end = Date.now() + deadlineMs;
  }

  /** Ends every call still running. */
  stop(): void {
    this.#stop.abort();
  }

  /** The query's data; a fault at GitHub's end is tried once more. */
  async query(
    query: string,
    fields: Array<[string, string]> = [],
  ): Promise<unknown> {
    const args = ["api", "graphql", "-f", `query=${query}`];
    for (const [key, value] of fields) args.push("-f", `${key}=${value}`);
    const send = async () => {
      const left = this.#end - Date.now();
      const r = left <= 0
        ? { code: null, stdout: "", stderr: "", timedOut: true }
        : await this.gh(args, { timeoutMs: left, signal: this.#stop.signal });
      return dataOf(r, this.#deadlineMs);
    };
    try {
      return await send();
    } catch (error) {
      if (!(error instanceof ServerError)) throw error;
      return await send();
    }
  }
}

/** Runs `work` on every item, some at once; the first failure ends it. */
async function each<T>(
  items: T[],
  work: (item: T) => Promise<void>,
): Promise<void> {
  const queue = [...items];
  let failed = false;
  await Promise.all(
    Array.from({ length: Math.min(CALLS_AT_ONCE, queue.length) }, async () => {
      while (queue.length > 0 && !failed) {
        try {
          await work(queue.shift()!);
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    }),
  );
}

function target(owner: string): { login: string; name: string | null } {
  const parts = owner.trim().split("/");
  const [login, name] = parts;
  if (
    parts.length > 2 || !LOGIN.test(login) ||
    (parts.length === 2 && !REPO_NAME.test(name))
  ) {
    throw new Error(
      `${oneLine(owner)} is not a GitHub owner, or one repo as OWNER/NAME.`,
    );
  }
  return { login, name: name ?? null };
}

async function repoIds(
  reader: Reader,
  { login, name }: { login: string; name: string | null },
): Promise<string[]> {
  if (name !== null) {
    let data: unknown;
    try {
      data = await reader.query(REPO_QUERY, [["owner", login], ["name", name]]);
    } catch (error) {
      if (!/Could not resolve to a Repository/.test(String(error))) throw error;
      throw new Error(
        `GitHub has no repo named ${login}/${name} that your gh login can see.`,
      );
    }
    return [
      shaped(z.object({ repository: z.object({ id: z.string() }) }), data)
        .repository.id,
    ];
  }
  const ids = new Set<string>();
  let cursor: string | null = null;
  while (true) {
    const page: z.infer<typeof OwnerPage> = shaped(
      OwnerPage,
      await reader.query(OWNER_QUERY, [
        ["owner", login],
        ...(cursor === null ? [] : [["cursor", cursor] as [string, string]]),
      ]),
    );
    if (page.repositoryOwner === null) {
      throw new Error(`GitHub has no user or organisation named ${login}.`);
    }
    const { nodes, pageInfo } = page.repositoryOwner.repositories;
    for (const n of nodes) ids.add(n.id);
    if (!pageInfo.hasNextPage) return [...ids];
    cursor = nextCursor(pageInfo);
  }
}

function nextCursor(info: z.infer<typeof PageInfo>): string {
  if (!info.endCursor) {
    throw new Error("GitHub said there is more, but not where it starts.");
  }
  return info.endCursor;
}

/** Every branch of the repo: the first page is in `raw`, the rest is read. */
async function allBranches(
  reader: Reader,
  raw: RawRepo,
): Promise<Array<z.infer<typeof BranchSchema>>> {
  const byName = new Map<string, string>();
  let refs = raw.refs;
  while (true) {
    for (const n of refs.nodes) byName.set(n.name, n.target.oid);
    if (!refs.pageInfo.hasNextPage) break;
    const data = await reader.query(BRANCHES_QUERY, [
      ["id", raw.id],
      ["cursor", nextCursor(refs.pageInfo)],
    ]);
    refs = shaped(z.object({ node: z.object({ refs: RefsPage }) }), data)
      .node.refs;
  }
  return [...byName].map(([name, sha]) => ({ name, sha }));
}

/**
 * The date of each repo's first commit, by repo id. GitHub lists a history
 * newest first and only forwards, so this starts one before its end, with the
 * cursor GitHub itself gives: the head commit and a position. That form isn't
 * documented, so an answer that doesn't also say it is the end is refused.
 */
async function firstCommitDates(
  reader: Reader,
  repos: RawRepo[],
): Promise<Map<string, string>> {
  const dates = new Map<string, string>();
  const asked: Array<{ id: string; cursor: string }> = [];
  for (const r of repos) {
    const head = r.defaultBranchRef?.target;
    if (!head) continue;
    const count = head.history.totalCount;
    if (count === 1) dates.set(r.id, head.committedDate);
    else asked.push({ id: r.id, cursor: `${head.oid} ${count - 2}` });
  }
  if (asked.length === 0) return dates;
  const data = await reader.query(
    `query {\n${
      asked.map(({ id, cursor }, i) =>
        `r${i}: node(id: ${JSON.stringify(id)}) {
  ... on Repository {
    defaultBranchRef {
      target {
        ... on Commit {
          history(first: 1, after: ${JSON.stringify(cursor)}) {
            pageInfo { hasNextPage } nodes { committedDate }
          }
        }
      }
    }
  }
}`
      ).join("\n")
    }\n}`,
  );
  asked.forEach(({ id }, i) => {
    const found = FirstCommit.safeParse(
      (data as Record<string, unknown> | null)?.[`r${i}`],
    );
    if (!found.success) {
      const name = repos.find((r) => r.id === id)?.name;
      throw new Error(`GitHub did not give the first commit of ${name}.`);
    }
    dates.set(
      id,
      found.data.defaultBranchRef.target.history.nodes[0].committedDate,
    );
  });
  return dates;
}

/** The unchecked boxes of a Markdown text, outside its fenced code blocks. */
export function uncheckedItems(markdown: string): string[] {
  const items: string[] = [];
  let fence = "";
  let quoted = false;
  for (const line of markdown.split(/\r\n|\r|\n/)) {
    // A block in a quote ends with the quote, closed or not.
    if (fence !== "" && quoted && !/^\s*>/.test(line)) fence = "";
    if (fence !== "") {
      const close = line.match(/^[\s>]*(`{3,}|~{3,})\s*$/)?.[1] ?? "";
      if (close[0] === fence[0] && close.length >= fence.length) fence = "";
      continue;
    }
    // A block can start on a bullet's own line, or in a quote.
    const open = line.match(
      /^(?:[\s>]|[-*+]\s|\d{1,9}[.)]\s)*(`{3,}|~{3,})(.*)$/,
    );
    if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
      fence = open[1];
      quoted = /^\s*>/.test(line);
      continue;
    }
    const box = line.match(/^[\s>]*(?:[-*+]|\d{1,9}[.)])\s+\[ \]\s+(.*\S)/);
    if (box) items.push(oneLine(box[1]));
  }
  return items;
}

function todoOf(blob: RawRepo["todo"]): RepoSnapshot["todo"] {
  if (blob === null || Object.keys(blob).length === 0) {
    return { status: "none", unchecked: [] };
  }
  if (blob.isBinary || blob.isTruncated || typeof blob.text !== "string") {
    return { status: "unreadable", unchecked: [] };
  }
  return { status: "found", unchecked: uncheckedItems(blob.text) };
}

function ticketsOf(page: z.infer<typeof TicketsPage>): Tickets {
  return {
    count: page.totalCount,
    items: page.nodes.map((n) => ({ ...n, title: oneLine(n.title) })),
    cut: page.totalCount > page.nodes.length,
  };
}

function counted(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** The repo on one line. */
function line(r: Omit<RepoSnapshot, "text">, prefix: string): string {
  const branches = counted(r.branchCount, "branch", "branches") +
    (prefix === "" ? "" : `, ${r.branches.length} starting ${oneLine(prefix)}`);
  return [
    r.name,
    r.visibility,
    ...(r.archived ? ["archived"] : []),
    r.defaultBranch === null ? "no default branch" : oneLine(r.defaultBranch),
    branches,
    counted(r.openIssues.count, "open issue", "open issues"),
    counted(r.openPullRequests.count, "open PR", "open PRs"),
    r.commits === null
      ? "no commits"
      : `last commit ${r.commits.lastAt.slice(0, 10)}`,
  ].join(" · ");
}

/** Newest commit first, no commits last, then by name. */
function newestFirst(a: RepoSnapshot, b: RepoSnapshot): number {
  const at = (r: RepoSnapshot) =>
    r.commits === null ? -Infinity : Date.parse(r.commits.lastAt) || 0;
  const [ta, tb] = [at(a), at(b)];
  if (ta !== tb) return tb > ta ? 1 : -1;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/** Reads some repos in one call, and what is left of them in more. */
async function readRepos(
  reader: Reader,
  ids: string[],
  prefix: string,
): Promise<RepoSnapshot[]> {
  const { nodes: raws } = shaped(
    z.object({ nodes: z.array(RawRepo) }),
    await reader.query(
      DETAILS_QUERY,
      ids.map((id) => ["ids[]", id] as [string, string]),
    ),
  );
  if (raws.length !== ids.length || ids.some((id, i) => raws[i].id !== id)) {
    throw new Error("GitHub left out a repo that was asked for.");
  }
  const [dates, branches] = await Promise.all([
    firstCommitDates(reader, raws),
    Promise.all(raws.map((raw) => allBranches(reader, raw))),
  ]);
  return raws.map((raw, i) => {
    const head = raw.defaultBranchRef?.target;
    const repo: Omit<RepoSnapshot, "text"> = {
      owner: raw.owner.login,
      name: raw.name,
      visibility: raw.visibility,
      archived: raw.isArchived,
      description: oneLine(raw.description ?? "") || null,
      defaultBranch: raw.defaultBranchRef?.name ?? null,
      branchCount: branches[i].length,
      branches: branches[i].filter((b) => b.name.startsWith(prefix)),
      commits: head
        ? {
          count: head.history.totalCount,
          firstAt: dates.get(raw.id)!,
          lastAt: head.committedDate,
          recent: head.history.nodes.map((c) => ({
            sha: c.oid,
            message: oneLine(c.messageHeadline),
            committedAt: c.committedDate,
          })),
        }
        : null,
      openIssues: ticketsOf(raw.issues),
      openPullRequests: ticketsOf(raw.pullRequests),
      todo: todoOf(raw.todo),
    };
    return { ...repo, text: line(repo, prefix) };
  });
}

/**
 * Reads one repo (OWNER/NAME), or every repo the owner owns that the gh login
 * can see. Throws, with a message for the person, on an owner or repo GitHub
 * doesn't know, any gh call that fails, or the deadline.
 */
export async function takeSnapshot(
  args: SnapshotArgs,
  deps: SnapshotDeps = { gh: makeRealGh() },
): Promise<Snapshot> {
  const asked = target(args.owner);
  const reader = new Reader(deps.gh, deps.deadlineMs ?? DEADLINE_MS);
  const items: RepoSnapshot[] = [];
  try {
    const ids = await repoIds(reader, asked);
    const batches: string[][] = [];
    for (let i = 0; i < ids.length; i += REPOS_PER_CALL) {
      batches.push(ids.slice(i, i + REPOS_PER_CALL));
    }
    await each(batches, async (batch) => {
      items.push(...await readRepos(reader, batch, args.branchPrefix));
    });
  } finally {
    // On a failure, the other calls are of no use any more.
    reader.stop();
  }
  items.sort(newestFirst);
  const archivedCount = items.filter((r) => r.archived).length;
  // One repo asked for by name is shown even when it is archived.
  const shown = asked.name === null ? items.filter((r) => !r.archived) : items;
  const left = items.length - shown.length;
  const lines = shown.map((r) => r.text);
  if (left > 0) {
    lines.push(`${counted(left, "archived repo", "archived repos")} left out.`);
  }
  return {
    args,
    items,
    archivedCount,
    text: lines.join("\n") || NO_REPOS,
    takenAt: new Date().toISOString(),
  };
}

/**
 * The snapshot's record name. A whole owner is `snapshot-OWNER`, as asked for,
 * the name the recipe reads. One repo or a branch prefix is `part-` and a hash
 * of what was asked, so any prefix gives a name swamp takes and the owner's
 * full snapshot is never replaced. GitHub ignores case in owner and repo
 * names, but not in branch names.
 */
export async function snapshotName(args: SnapshotArgs): Promise<string> {
  const { login, name } = target(args.owner);
  if (name === null && args.branchPrefix === "") return `snapshot-${login}`;
  const key = JSON.stringify([
    login.toLowerCase(),
    name?.toLowerCase() ?? null,
    args.branchPrefix,
  ]);
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(key),
  );
  const hex = Array.from(
    new Uint8Array(hash),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
  return `part-${hex.slice(0, 32)}`;
}
