/**
 * @puddleworks/repo-inventory — Repo portfolio inventory
 *
 * For one GitHub owner, organisation or user, list every repo the gh login
 * can see with its visibility, archived state, last push and description, and
 * the name and version from the manifest.yaml on its default branch when
 * there is one, newest push first.
 *
 * Output: one typed record per repo the owner owns that the gh login can see,
 * forks and archived repos included (for a user, not repos they only
 * collaborate on), and one result listing them newest push first with one
 * line of text each, which the recipe shows. manifest.yaml is read only at
 * the repo root on the default branch: a repo without one shows none; a file
 * that isn't valid YAML, or has no name or version, is marked unreadable. An
 * owner with no repos the login can see gives an empty list. An owner GitHub
 * does not know fails the run with "GitHub has no user or organisation named
 * OWNER."
 *
 * A second method, `snapshot`, records more of one repo or of every repo of an
 * owner: branches, recent commits, open issues and pull requests, and
 * unchecked TODO.md items.
 *
 * It only reads: every call is a read-only GraphQL query through gh, with
 * gh's own sign-in.
 *
 * Out of scope:
 * - Release, CI and registry status (see #99)
 * - Cloning repos
 * - Creating or changing repos, branches, issues or PRs
 *
 * @module
 */
import { z } from "npm:zod@4";
import { parse as parseYaml } from "jsr:@std/yaml@1.0.10";
import {
  DEFAULT_TIMEOUT_MS,
  type Gh,
  type GhResult,
  makeRealGh,
  MAX_OUTPUT,
} from "./_lib/gh.ts";
import {
  type SnapshotArgs,
  SnapshotArgsSchema,
  snapshotName,
  SnapshotSchema,
  takeSnapshot,
} from "./_lib/snapshot.ts";

/** Settings fixed once per model instance by the builder: none. */
export const GlobalArgsSchema = z.object({});
/** The settings, as the run method receives them. */
export type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/** Arguments for `run` — one per specification input. */
export const RunArgsSchema = z.object({
  owner: z.string().min(1).describe(
    "The GitHub organisation or user login whose repos to list (puddle-works, octo-org)",
  ),
});
/** The inputs of one run. */
export type RunArgs = z.infer<typeof RunArgsSchema>;

/** What a repo's root manifest.yaml says, if it has one. */
export const ManifestSchema = z.object({
  /** found: name and version read; none: no file; unreadable: not valid YAML, or name or version missing. */
  status: z.enum(["found", "none", "unreadable"]),
  name: z.string().nullable(),
  version: z.string().nullable(),
});
/** What a repo's root manifest.yaml says. */
export type Manifest = z.infer<typeof ManifestSchema>;

/** One repo of the owner. */
export const RepoSchema = z.object({
  owner: z.string(),
  name: z.string(),
  visibility: z.enum(["public", "private", "internal"]),
  archived: z.boolean(),
  /** When it was last pushed to, or null if never. */
  pushedAt: z.string().nullable(),
  description: z.string().nullable(),
  manifest: ManifestSchema,
  /** The repo on one line, which the recipe shows. */
  text: z.string(),
});
/** One repo of the owner. */
export type Repo = z.infer<typeof RepoSchema>;

/** One run's result: the owner's repos, newest push first; none when the login can see none. */
export const ResultSchema = z.object({
  args: RunArgsSchema,
  items: z.array(RepoSchema),
  /**
   * Every item's line, joined by newlines: the recipe's answer. The recipe
   * engine shows at most 20 lines of a list, and an owner has more repos.
   */
  text: z.string(),
  ranAt: z.iso.datetime(),
});
/** One run's result, as written to the result resource. */
export type Result = z.infer<typeof ResultSchema>;

/** What `run` reaches the world through. Tests pass a fake gh. */
export interface Deps {
  gh: Gh;
}

/**
 * What could be a GitHub login: letters, digits, hyphens and underscores, 39
 * at most. Older accounts may have double or trailing hyphens, and managed
 * (EMU) accounts underscores, so GitHub itself decides whether it exists.
 */
const LOGIN = /^[A-Za-z0-9_-]{1,39}$/;

/** Repos asked for per page, and the most pages read. */
const PAGE_SIZE = 100;
const MAX_PAGES = 30;

/**
 * The one query sent: read-only, the owner's own repos and each root
 * manifest.yaml. Pages follow the repo name, which a push during the run
 * can't move, so no repo is skipped between pages; run sorts by last push
 * itself.
 */
const QUERY = `query($owner: String!, $cursor: String) {
  repositoryOwner(login: $owner) {
    login
    repositories(first: ${PAGE_SIZE}, after: $cursor, ownerAffiliations: [OWNER],
                 orderBy: {field: NAME, direction: ASC}) {
      pageInfo { hasNextPage endCursor }
      nodes {
        name visibility isArchived pushedAt description
        manifest: object(expression: "HEAD:manifest.yaml") {
          ... on Blob { text isTruncated isBinary }
        }
      }
    }
  }
}`;

function noSuchOwner(owner: string): Error {
  return new Error(`GitHub has no user or organisation named ${owner}.`);
}

function firstLine(text: string): string {
  return text.trim().split("\n").map((l) => l.trim()).filter(Boolean)[0] ??
    "";
}

/** Runs the query once and returns its `data`, or throws with a plain message. */
async function query(
  gh: Gh,
  owner: string,
  cursor: string | null,
): Promise<Record<string, unknown>> {
  const args = [
    "api",
    "graphql",
    "-f",
    `query=${QUERY}`,
    "-f",
    `owner=${owner}`,
  ];
  if (cursor !== null) args.push("-f", `cursor=${cursor}`);
  const r: GhResult = await gh(args);
  if (r.timedOut) {
    throw new Error(
      `gh api graphql took longer than ${DEFAULT_TIMEOUT_MS / 1000} s.`,
    );
  }
  if (r.code === null) {
    throw new Error(firstLine(r.stderr) || "gh api graphql did not run.");
  }
  let answer: unknown;
  try {
    answer = JSON.parse(r.stdout);
  } catch {
    if (r.code !== 0) {
      throw new Error(
        `gh api graphql failed: ${
          firstLine(r.stderr) || `exit code ${r.code}`
        }`,
      );
    }
    if (new TextEncoder().encode(r.stdout).length >= MAX_OUTPUT) {
      throw new Error(
        `gh api graphql's answer was over ${
          MAX_OUTPUT / 1024 / 1024
        } MiB, more than repo-inventory reads.`,
      );
    }
    throw new Error("gh api graphql did not answer with JSON.");
  }
  const a = answer as { data?: unknown; errors?: Array<{ message?: unknown }> };
  if (Array.isArray(a.errors) && a.errors.length > 0) {
    const message = a.errors.map((e) => e?.message).find((m) =>
      typeof m === "string" && m !== ""
    );
    throw new Error(
      `GitHub answered with an error: ${message ?? "no message given"}`,
    );
  }
  if (r.code !== 0) {
    throw new Error(
      `gh api graphql failed: ${firstLine(r.stderr) || `exit code ${r.code}`}`,
    );
  }
  if (typeof a.data !== "object" || a.data === null) {
    throw new Error("gh api graphql did not answer with the repos expected.");
  }
  return a.data as Record<string, unknown>;
}

interface RawRepo {
  name: string;
  visibility: string;
  isArchived: boolean;
  pushedAt: string | null;
  description: string | null;
  manifest:
    | { text?: string | null; isTruncated?: boolean; isBinary?: boolean }
    | null;
}

function rawRepo(v: unknown): RawRepo {
  const o = v as Record<string, unknown> | null;
  if (
    typeof o !== "object" || o === null || typeof o.name !== "string" ||
    typeof o.visibility !== "string" || typeof o.isArchived !== "boolean" ||
    !(o.pushedAt === null || typeof o.pushedAt === "string") ||
    !(o.description === null || typeof o.description === "string") ||
    !(o.manifest === null || o.manifest === undefined ||
      typeof o.manifest === "object")
  ) {
    throw new Error("gh api graphql did not answer with the repos expected.");
  }
  return {
    name: o.name,
    visibility: o.visibility,
    isArchived: o.isArchived,
    pushedAt: o.pushedAt,
    description: o.description,
    manifest: (o.manifest ?? null) as RawRepo["manifest"],
  };
}

/** Reads name and version from a manifest.yaml blob. */
function readManifest(blob: RawRepo["manifest"]): Manifest {
  // A manifest.yaml that is a folder (a Tree) comes back as {}: no file.
  if (
    blob === null ||
    (!("text" in blob) && !("isBinary" in blob) && !("isTruncated" in blob))
  ) {
    return { status: "none", name: null, version: null };
  }
  const unreadable: Manifest = {
    status: "unreadable",
    name: null,
    version: null,
  };
  if (blob.isBinary || blob.isTruncated || typeof blob.text !== "string") {
    return unreadable;
  }
  let doc: unknown;
  try {
    // Every scalar as written, so a version such as 1.10 stays 1.10.
    doc = parseYaml(blob.text, { schema: "failsafe" });
  } catch {
    return unreadable;
  }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
    return unreadable;
  }
  const d = doc as Record<string, unknown>;
  const text = (v: unknown) =>
    typeof v === "string" && v.trim() !== "" ? v.trim() : null;
  const name = text(d.name);
  const version = text(d.version);
  return {
    status: name !== null && version !== null ? "found" : "unreadable",
    name,
    version,
  };
}

function visibility(v: string): Repo["visibility"] {
  const lower = v.toLowerCase();
  if (lower === "public" || lower === "private" || lower === "internal") {
    return lower;
  }
  throw new Error("gh api graphql did not answer with the repos expected.");
}

/** The repo on one line. */
function line(r: Omit<Repo, "text">): string {
  const parts = [r.name, r.visibility];
  if (r.archived) parts.push("archived");
  parts.push(r.pushedAt === null ? "never pushed" : `pushed ${r.pushedAt}`);
  parts.push(
    r.manifest.status === "found"
      ? `${r.manifest.name} ${r.manifest.version}`
      : r.manifest.status === "none"
      ? "manifest: none"
      : "manifest.yaml unreadable",
  );
  if (r.description) parts.push(r.description);
  return parts.join(" · ");
}

/** Newest push first, never pushed last, then by name. */
function newestFirst(a: Repo, b: Repo): number {
  const ta = a.pushedAt === null ? -Infinity : Date.parse(a.pushedAt) || 0;
  const tb = b.pushedAt === null ? -Infinity : Date.parse(b.pushedAt) || 0;
  if (ta !== tb) return tb > ta ? 1 : -1;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/**
 * For one GitHub owner, organisation or user, list every repo the gh login
 * can see with its visibility, archived state, last push and description, and
 * the name and version from the manifest.yaml on its default branch when
 * there is one, newest push first. Throws, with a message for the person, on
 * an owner GitHub doesn't know or any gh call that fails.
 */
export async function run(
  args: RunArgs,
  _settings: GlobalArgs,
  deps: Deps = { gh: makeRealGh() },
): Promise<Repo[]> {
  const owner = args.owner.trim();
  if (!LOGIN.test(owner)) throw noSuchOwner(owner);

  const repos: Repo[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (let pageNo = 0;; pageNo++) {
    if (pageNo === MAX_PAGES) {
      throw new Error(
        `${owner} has more than ${
          MAX_PAGES * PAGE_SIZE
        } repos; repo-inventory lists at most that many.`,
      );
    }
    const data = await query(deps.gh, owner, cursor);
    const ro = data.repositoryOwner as Record<string, unknown> | null;
    if (ro === null || ro === undefined) throw noSuchOwner(owner);
    const conn = ro.repositories as Record<string, unknown> | undefined;
    const info = conn?.pageInfo as Record<string, unknown> | undefined;
    if (
      typeof ro.login !== "string" || !conn || !Array.isArray(conn.nodes) ||
      !info || typeof info.hasNextPage !== "boolean"
    ) {
      throw new Error("gh api graphql did not answer with the repos expected.");
    }
    for (const n of conn.nodes) {
      const raw = rawRepo(n);
      if (seen.has(raw.name)) continue;
      seen.add(raw.name);
      const repo: Omit<Repo, "text"> = {
        owner: ro.login,
        name: raw.name,
        visibility: visibility(raw.visibility),
        archived: raw.isArchived,
        pushedAt: raw.pushedAt,
        description: raw.description === null
          ? null
          : raw.description.replace(/\s+/g, " ").trim() || null,
        manifest: readManifest(raw.manifest),
      };
      repos.push({ ...repo, text: line(repo) });
    }
    if (!info.hasNextPage) break;
    if (typeof info.endCursor !== "string" || info.endCursor === "") {
      throw new Error("gh api graphql did not answer with the repos expected.");
    }
    cursor = info.endCursor;
  }
  return repos.sort(newestFirst);
}

/**
 * The result's name: result-OWNER, with the owner as asked for, the name the
 * recipe reads (its dataName is result-{owner}). run has already checked the
 * owner is a login, so it is a valid instance name.
 */
export function resultName(owner: string): string {
  return `result-${owner}`;
}

/**
 * A repo's record name, `repo-OWNER.NAME`, with each dot in NAME written as
 * `~`. A login has no dot, so the first dot ends the owner, and a repo name
 * has no `~`, so no two repos share a name. swamp refuses `..` anywhere in a
 * name, which `.github` would otherwise give.
 */
export function recordName(repo: Pick<Repo, "owner" | "name">): string {
  return `repo-${repo.owner}.${repo.name.replaceAll(".", "~")}`;
}

/** What the methods call. Tests swap these to check the wiring without the real behaviour. */
export const behaviour = { run, takeSnapshot };

interface MethodContext {
  globalArgs: GlobalArgs;
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
  /** swamp's logger for this method; tests may leave it out. */
  logger?: {
    info: (message: string, properties: Record<string, unknown>) => void;
  };
}

/**
 * The `@puddleworks/repo-inventory` model. `run` writes the result and one
 * record per repo; `snapshot` writes one snapshot of an owner or a repo.
 */
export const model = {
  type: "@puddleworks/repo-inventory",
  version: "2026.12.22.2",
  upgrades: [
    {
      toVersion: "2026.12.22.1",
      description:
        "Adds snapshot. run and its records are unchanged. No data migration required.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.22.2",
      description:
        "The source moved to another repo. Nothing else changed. No data migration required.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  globalArguments: GlobalArgsSchema,
  resources: {
    result: {
      description:
        "The owner's repos the gh login can see, newest push first, each with " +
        "visibility, archived state, last push, description and the name and " +
        "version from its root manifest.yaml (or none, or unreadable), with one " +
        "line of text each, which the recipe shows. Empty when the login can see " +
        "none. One per owner, named result-OWNER with the owner as asked " +
        "for, so each owner keeps its own latest inventory.",
      schema: ResultSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
    repo: {
      description:
        "One repo of the owner, named repo-OWNER.NAME (dots in NAME as ~): visibility, archived " +
        "state, last push, description and its root manifest.yaml's name and " +
        "version. A repo deleted or renamed since an earlier run keeps its old " +
        "record but is not in the new result.",
      schema: RepoSchema,
      lifetime: "infinite" as const,
      garbageCollection: 5,
    },
    snapshot: {
      description:
        "One snapshot: each repo's branches and heads, 10 most recent commits, " +
        "commit count, first and last commit dates, open issue and PR counts " +
        "and lists, and unchecked TODO.md items, with one line of text each. " +
        "`text` is the recipe's answer. Named snapshot-OWNER for a whole " +
        "owner, with the owner as asked for; part-HASH for one repo or a " +
        "branch prefix. Written only when everything was read.",
      schema: SnapshotSchema,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
  },
  methods: {
    run: {
      description:
        "For one GitHub owner, organisation or user, list every repo the gh " +
        "login can see with its visibility, archived state, last push and " +
        "description, and the name and version from the manifest.yaml on its " +
        "default branch when there is one, newest push first.",
      arguments: RunArgsSchema,
      execute: async (args: RunArgs, context: MethodContext) => {
        context.logger?.info("Listing the repos of {owner}", {
          owner: args.owner,
        });
        const items = await behaviour.run(args, context.globalArgs);
        const result: Result = {
          args,
          items,
          text: items.map((i) => i.text).join("\n"),
          ranAt: new Date().toISOString(),
        };
        const handles = [
          await context.writeResource("result", resultName(args.owner), result),
        ];
        for (const repo of items) {
          handles.push(
            await context.writeResource(
              "repo",
              recordName(repo),
              repo,
            ),
          );
        }
        context.logger?.info("Wrote {count} repo records of {owner}", {
          count: items.length,
          owner: args.owner,
        });
        return { dataHandles: handles };
      },
    },
    snapshot: {
      description:
        "Record a snapshot of one GitHub repo, or of every repo an owner " +
        "owns that the gh login can see: branches, recent commits, commit " +
        "count and dates, open issues and PRs, and unchecked TODO.md items. " +
        "Reads GitHub each time, and stores nothing unless all of it was read.",
      arguments: SnapshotArgsSchema,
      execute: async (args: SnapshotArgs, context: MethodContext) => {
        context.logger?.info("Reading the repos of {owner}", {
          owner: args.owner,
        });
        const snapshot = await behaviour.takeSnapshot(args);
        const handle = await context.writeResource(
          "snapshot",
          await snapshotName(args),
          snapshot,
        );
        context.logger?.info("Wrote a snapshot of {count} repos of {owner}", {
          count: snapshot.items.length,
          owner: args.owner,
        });
        return { dataHandles: [handle] };
      },
    },
  },
};
