/**
 * Miraje — GitHub integration.
 *
 * The AI manages real repositories over the GitHub REST API using the
 * connected account's Personal Access Token: reading/writing files, branches,
 * commits, pull requests, merges, forks and changelogs. Everything it does is
 * recorded in GithubActivity so the GitHub section shows the work per repo.
 *
 * NOTE ON AUTH: GitHub removed account password authentication in August 2021
 * and never offered Google sign-in — a Personal Access Token is the one real
 * connection path for self-hosted tools. The connect flow accepts the token
 * (plus optional name/email used for commit attribution) and validates it
 * against GET /user before anything is saved.
 */

import { db } from "@/lib/db";

/** GitHub REST base. GITHUB_API_URL points the integration at a GitHub
 *  Enterprise Server (e.g. https://github.company.com/api/v3); unset = github.com. */
const API = (process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, "");
const GH_HEADERS = {
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
};

export class GithubError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "GithubError";
    this.status = status;
  }
}

/** Low-level GitHub REST call. Returns parsed JSON (or null for 204). */
export async function gh<T = unknown>(
  token: string,
  path: string,
  init: RequestInit & { timeoutMs?: number } = {}
): Promise<T> {
  const { timeoutMs = 30_000, ...rest } = init;
  let res: Response;
  try {
    res = await fetch(path.startsWith("http") ? path : `${API}${path}`, {
      ...rest,
      headers: {
        ...GH_HEADERS,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(rest.headers ?? {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
      cache: "no-store",
    });
  } catch (err) {
    throw new GithubError(
      `GitHub request failed (${err instanceof Error ? err.message : "network error"})`,
      0
    );
  }
  if (res.status === 204) return null as T;
  const body = (await res.json().catch(() => null)) as
    | (Record<string, unknown> & { message?: string })
    | null;
  if (!res.ok) {
    const msg =
      (typeof body?.message === "string" && body.message) || `GitHub API error ${res.status}`;
    // GitHub 422s say just "Validation Failed" — the actual reason lives in
    // the errors[] array ("No commits between main and x", "A pull request
    // already exists for …"). Without it the user gets a useless message.
    const details = Array.isArray(body?.errors)
      ? body.errors
          .map((e) => (typeof e === "string" ? e : e && typeof e === "object" && "message" in e ? String((e as { message?: unknown }).message ?? "") : ""))
          .filter(Boolean)
          .join("; ")
          .slice(0, 300)
      : "";
    throw new GithubError(details ? `${msg}: ${details}` : msg, res.status);
  }
  return body as T;
}

/* ------------------------------- account -------------------------------- */

export async function getGithubAccount() {
  return db.githubAccount.findFirst();
}

export async function isGithubConnected(): Promise<boolean> {
  if (await getGithubAccount()) return true;
  // Sandbox demo: auto-connect the local mock account so the github_* tools
  // are available immediately (never happens against real github.com).
  await ensureGithubDemoAccount().catch(() => {});
  return Boolean(await getGithubAccount());
}

/* ------------------- sandbox demo auto-connection ------------------------ */
/* When GITHUB_API_URL points at a LOCAL server (the sandbox demo GitHub on
 * 127.0.0.1:3098) and no account is connected, the demo account connects
 * itself so the whole app — GitHub tab, agent tools, live commits — works
 * out of the box. NEVER runs against real github.com: a localhost API is
 * the only trigger. */

const DEMO_TOKEN = "ghp_demo_mock_0000000000000000000000";
let demoEnsureAt = 0;
let demoEnsureIn: Promise<void> | null = null;

/** Connect the demo account when the API is a local mock. Safe to call
 *  anywhere; no-op when an account already exists, when the API is remote,
 *  or within the 60s cooldown after a failed attempt. */
export async function ensureGithubDemoAccount(): Promise<void> {
  const api = process.env.GITHUB_API_URL || "";
  if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\/?/i.test(api)) return;
  if (Date.now() - demoEnsureAt < 60_000) return;
  try {
    if (await db.githubAccount.findFirst()) return;
  } catch {
    return;
  }
  demoEnsureAt = Date.now();
  if (demoEnsureIn) return demoEnsureIn;
  demoEnsureIn = (async () => {
    try {
      const user = await verifyGithubToken(DEMO_TOKEN); // the local mock accepts it
      if (await db.githubAccount.findFirst()) return; // someone connected meanwhile
      await db.githubAccount.create({
        data: {
          login: user.login,
          name: user.name ?? "",
          email: "",
          avatarUrl: user.avatar_url ?? "",
          htmlUrl: user.html_url ?? "",
          plan: user.plan?.name ?? "",
          token: DEMO_TOKEN,
        },
      });
      // First repo sync with a short leash so a hung mock can't stall a request.
      await Promise.race([
        syncGithubRepos().catch(() => {}),
        new Promise((r) => setTimeout(r, 6000)),
      ]);
    } catch {
      demoEnsureAt = Date.now(); // cooldown — retry in ~1 min
    } finally {
      demoEnsureIn = null;
    }
  })();
  return demoEnsureIn;
}

export interface GithubUser {
  login: string;
  name: string | null;
  email: string | null;
  avatar_url: string | null;
  html_url: string | null;
  plan?: { name?: string } | null;
}

/** Validate a PAT and return the user it belongs to. */
export async function verifyGithubToken(token: string): Promise<GithubUser> {
  if (!/^gh[po]_[A-Za-z0-9_]{20,}$|^github_pat_[A-Za-z0-9_]{20,}$/.test(token.trim())) {
    throw new GithubError(
      "That doesn't look like a GitHub token. Create one at github.com/settings/tokens (classic ghp_… with the repo scope, or fine-grained github_pat_… with Contents/Pull requests read+write).",
      400
    );
  }
  return gh<GithubUser>(token.trim(), "/user");
}

/* ------------------------------ repo sync ------------------------------- */

interface GhRepo {
  id: number;
  name: string;
  full_name: string;
  owner: { login: string };
  private: boolean;
  fork: boolean;
  description: string | null;
  html_url: string;
  default_branch: string;
  pushed_at: string | null;
  permissions?: { admin?: boolean; maintain?: boolean; push?: boolean; pull?: boolean };
  role_name?: string;
}

/** Fetch every repo the account can act on (owned + collaborator + org). */
async function fetchAllRepos(token: string): Promise<GhRepo[]> {
  const out: GhRepo[] = [];
  for (let page = 1; page <= 5; page++) {
    const batch = await gh<GhRepo[]>(
      token,
      `/user/repos?affiliation=owner,collaborator,organization_member&sort=pushed&per_page=100&page=${page}`
    );
    out.push(...batch);
    if (batch.length < 100) break;
  }
  return out;
}

/** Sync repos into the DB (upsert by fullName, drop rows that vanished). */
export async function syncGithubRepos(): Promise<{ count: number; added: number }> {
  const account = await getGithubAccount();
  if (!account) throw new GithubError("No GitHub account connected", 400);
  const repos = await fetchAllRepos(account.token);
  const seen = new Set<string>();
  let added = 0;
  for (const r of repos) {
    seen.add(r.full_name);
    const existing = await db.githubRepo.findUnique({ where: { fullName: r.full_name } });
    // owner → the account owns it; collaborator → write access (invited);
    // read → visible but the token cannot push.
    const role =
      r.owner.login.toLowerCase() === account.login.toLowerCase()
        ? "owner"
        : r.permissions?.push
          ? "collaborator"
          : "read";
    const data = {
      owner: r.owner.login,
      name: r.name,
      fullName: r.full_name,
      private: r.private,
      fork: r.fork,
      role,
      description: r.description ?? "",
      htmlUrl: r.html_url,
      defaultBranch: r.default_branch || "main",
      pushedAt: r.pushed_at ?? "",
      lastSyncedAt: new Date(),
    };
    if (existing) {
      await db.githubRepo.update({ where: { id: existing.id }, data });
    } else {
      await db.githubRepo.create({ data: { ...data, accountId: account.id } });
      added++;
    }
  }
  // Repos that disappeared (access revoked / deleted) — drop them.
  const all = await db.githubRepo.findMany({ select: { id: true, fullName: true } });
  for (const row of all) {
    if (!seen.has(row.fullName)) await db.githubRepo.delete({ where: { id: row.id } });
  }
  return { count: seen.size, added };
}

/* ----------------------- always-in-sync (auto sync) ---------------------- */
/* The GitHub section must never show stale data: every status/detail/issues
 * read nudges a background repo re-sync when the last one is older than a
 * minute. Fire-and-forget — the request never waits for it. */
const AUTO_SYNC_MIN_MS = 60_000;
let lastAutoSync = 0;
let autoSyncInFlight = false;

/** Background auto-sync of the repo list — call from the GitHub read routes. */
export function maybeAutoSync(): void {
  void (async () => {
    try {
      if (autoSyncInFlight || Date.now() - lastAutoSync < AUTO_SYNC_MIN_MS) return;
      if (!(await db.githubAccount.findFirst())) return;
      lastAutoSync = Date.now();
      autoSyncInFlight = true;
      await syncGithubRepos().catch(() => {});
    } catch {
      /* auto-sync is best-effort */
    } finally {
      autoSyncInFlight = false;
    }
  })();
}

/* ------------------------- activity bookkeeping ------------------------- */

/** Chat session that triggered the current tool calls (best-effort link). */
let chatContextSessionId = "";

export function setGithubChatContext(sessionId: string) {
  chatContextSessionId = sessionId;
}

export async function recordActivity(input: {
  repoId: string;
  kind: string;
  title: string;
  detail?: string;
  status?: "pending" | "running" | "done" | "failed";
  refUrl?: string;
  payload?: Record<string, unknown>;
}) {
  try {
    return await db.githubActivity.create({
      data: {
        repoId: input.repoId,
        kind: input.kind,
        title: input.title.slice(0, 200),
        detail: (input.detail ?? "").slice(0, 500),
        status: input.status ?? "done",
        refUrl: input.refUrl ?? "",
        payload: JSON.stringify(input.payload ?? {}),
        sessionId: chatContextSessionId,
      },
    });
  } catch {
    return null;
  }
}

/* ------------------------------ repo lookup ----------------------------- */

/**
 * Normalize whatever the model passes as "repo" into a clean owner/name:
 * accepts "owner/name", github.com URLs (with /tree/branch suffixes),
 * git@github.com:owner/name.git — and rejects garbage early so a bad
 * argument fails in milliseconds with a helpful message instead of
 * producing a confusing 404 (or worse, an ambiguous lookup).
 */
export function normalizeRepoRef(raw: string): string {
  let s = (raw ?? "").trim();
  const url = s.match(/github\.com\/([^/\s?#]+)\/([^/\s?#]+)/i);
  if (url) s = `${url[1]}/${url[2]}`;
  else {
    const scp = s.match(/git@github\.com:([^/\s]+)\/([^/\s]+)/i);
    if (scp) s = `${scp[1]}/${scp[2]}`;
  }
  s = s.replace(/\.git$/i, "").replace(/\/+$/, "").replace(/\s+/g, "");
  if (!/^[\w.-]+\/[\w.-]+$/.test(s)) {
    throw new GithubError(
      `"${raw.trim().slice(0, 60)}" is not a valid repository reference. Pass repo exactly as "owner/name" (e.g. "octocat/hello-world") — the same fullName github_list_repos shows. github.com URLs are also accepted.`,
      400
    );
  }
  return s;
}

export async function resolveRepo(nameOrFullName: string) {
  const account = await getGithubAccount();
  if (!account) throw new GithubError("No GitHub account connected — ask the user to connect one in the GitHub section first.", 400);
  const clean = normalizeRepoRef(nameOrFullName);
  const key = clean.toLowerCase();
  const all = await db.githubRepo.findMany({ where: { accountId: account.id } });
  const byFull = all.find((r) => r.fullName.toLowerCase() === key);
  if (byFull) {
    // First touch of a repo (or a >6h-old map) → inspect the whole repo in
    // the background; the NEXT github task starts with the full file map.
    maybeBuildRepoMap(byFull);
    return { account, repo: byFull };
  }
  const byName = all.filter((r) => r.name.toLowerCase() === key);
  if (byName.length === 1) {
    maybeBuildRepoMap(byName[0]);
    return { account, repo: byName[0] };
  }
  if (byName.length > 1) {
    throw new GithubError(
      `Ambiguous repository "${nameOrFullName}" — matched ${byName.map((r) => r.fullName).join(", ")}. Use the full owner/name.`,
      400
    );
  }
  // Not in the synced set: maybe a public repo the user asked to work with.
  throw new GithubError(
    `Repository "${nameOrFullName}" is not in the connected account's repositories (synced: ${all.length}). If it should be accessible, ask the user to check the token's access or press Sync in the GitHub section.`,
    404
  );
}

/* ------------------------------ repo map -------------------------------- */

export interface RepoMapFile {
  path: string;
  size: number;
}

export interface RepoMap {
  repoId: string;
  fullName: string;
  defaultBranch: string;
  files: RepoMapFile[];
  truncated: boolean;
  treeSha: string;
  updatedAt: string | null;
}

/** Repos currently being scanned (one build at a time per repo). */
const buildingMaps = new Set<string>();

/** Inspect the WHOLE repository once — one recursive git-trees call — and
 *  cache every file + size on the repo row. Every later GitHub task starts
 *  with this map already in context: the agent knows immediately which
 *  files exist and which to work on, instead of listing directories round
 *  after round. */
export async function buildRepoMap(repoId: string): Promise<RepoMap> {
  const account = await getGithubAccount();
  if (!account) throw new GithubError("No GitHub account connected.", 400);
  const repo = await db.githubRepo.findFirst({ where: { id: repoId, accountId: account.id } });
  if (!repo) throw new GithubError("Repository not found.", 404);
  const res = await gh<{ sha: string; truncated?: boolean; tree?: Array<{ path: string; type: string; size?: number }> }>(
    account.token,
    `/repos/${repo.fullName}/git/trees/${encodeURIComponent(repo.defaultBranch)}?recursive=1`,
    { timeoutMs: 45_000 }
  );
  const files = (res.tree ?? [])
    .filter((e) => e.type === "blob")
    .map((e) => ({ path: e.path, size: e.size ?? 0 }))
    .slice(0, 6000);
  const map: RepoMap = {
    repoId: repo.id,
    fullName: repo.fullName,
    defaultBranch: repo.defaultBranch,
    files,
    truncated: Boolean(res.truncated) || files.length >= 6000,
    treeSha: res.sha ?? "",
    updatedAt: new Date().toISOString(),
  };
  await db.githubRepo.update({
    where: { id: repo.id },
    data: {
      mapSha: map.treeSha,
      mapJson: JSON.stringify(files),
      mapFiles: files.length,
      mapTruncated: map.truncated,
      mapUpdatedAt: new Date(),
    },
  });
  return map;
}

/** Read the cached map (no API calls) — the repo detail "map" panel and the
 *  model context both use this. Null when the repo was never inspected. */
export async function getRepoMap(repoId: string): Promise<RepoMap | null> {
  const repo = await db.githubRepo.findUnique({ where: { id: repoId } });
  if (!repo || !repo.mapJson) return null;
  let files: RepoMapFile[] = [];
  try {
    const parsed = JSON.parse(repo.mapJson) as RepoMapFile[];
    if (Array.isArray(parsed)) files = parsed.filter((f) => f && typeof f.path === "string");
  } catch {
    return null;
  }
  return {
    repoId: repo.id,
    fullName: repo.fullName,
    defaultBranch: repo.defaultBranch,
    files,
    truncated: repo.mapTruncated,
    treeSha: repo.mapSha,
    updatedAt: repo.mapUpdatedAt ? repo.mapUpdatedAt.toISOString() : null,
  };
}

/** Lazily (re)build a repo's map in the background: when it is missing, or
 *  older than the TTL. Fire-and-forget by design — the caller never waits. */
export function maybeBuildRepoMap(
  repo: { id: string; mapUpdatedAt: Date | null; mapFiles: number },
  force = false
): void {
  if (buildingMaps.has(repo.id)) return;
  const stale =
    !repo.mapUpdatedAt || repo.mapFiles <= 0 || Date.now() - repo.mapUpdatedAt.getTime() > 6 * 60 * 60 * 1000;
  if (!force && !stale) return;
  buildingMaps.add(repo.id);
  void buildRepoMap(repo.id)
    .catch(() => {
      /* offline / rate limit — the cached map (if any) stays; next task retries */
    })
    .finally(() => buildingMaps.delete(repo.id));
}

function formatSize(bytes: number): string {
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)}MB`;
  if (bytes >= 1000) return `${(bytes / 1000).toFixed(1)}kB`;
  return `${bytes}B`;
}

/** Words too generic to be worth matching repo paths against ("fix the auth
 *  flow in the repo" must match auth/, not "the"). */
const MAP_STOPWORDS = new Set([
  "this", "that", "with", "from", "into", "please", "make", "also", "them", "then", "when", "will", "just", "have",
  "open", "pull", "request", "requests", "repository", "repositories", "repo", "repos", "github", "branch", "commit",
  "commits", "push", "merge", "file", "files", "code", "want", "need", "needs", "update", "change", "changes",
  "create", "implement", "add", "fix", "using", "should", "would", "could", "there", "their", "about", "after",
  "before", "which", "while", "where", "some", "task", "user", "issue", "feature", "small", "little", "thing",
]);

function keywordsOf(text: string): string[] {
  const words = (text.toLowerCase().match(/[a-z][a-z0-9_-]{3,}/g) ?? []).filter((w) => !MAP_STOPWORDS.has(w));
  return [...new Set(words)].slice(0, 14);
}

/** Render the cached map as a compact system-prompt block. For big repos the
 *  flat listing is useless past a few kB, so the render is layered:
 *    1. TASK-RELEVANT paths first (keyword match on the user's request)
 *    2. a top-level LAYOUT summary (dirs + file counts)
 *    3. the flat per-directory listing for the remaining budget
 *  Heavy repos additionally get the do-not-read-everything protocol. */
export function renderRepoMap(map: RepoMap, maxBytes = 9000, focus = ""): string {
  const heavy = map.files.length >= 250 || map.truncated;
  const age = map.updatedAt ? `cached ${new Date(map.updatedAt).toISOString().slice(0, 16).replace("T", " ")}Z` : "cached";
  const head =
    `REPO MAP — ${map.fullName} @ ${map.defaultBranch} (${map.files.length} files, ${age}${map.truncated ? ", very large repo — GitHub truncated the list" : ""})\n` +
    (heavy
      ? `HEAVY REPO — do NOT explore broadly and do NOT try to read the codebase. ` +
        `Pick the 1-5 files this task touches (TASK-RELEVANT list first, then the layout), read ONLY the ranges you will change ` +
        `(github_search_code finds a symbol; github_read_file with "start"/"end" reads a numbered range of a big file), ` +
        `then COMMIT EARLY with github_edit_file (small {"old","new"} edits — never rewrite a big file) or github_commit_files (new files) — the first push opens the PR and later pushes grow it. Reading more does not improve a change you already have the lines for.\n`
      : `This is the FULL file list of the default branch — it REPLACES listing/searching: pick the exact paths you need and read them directly (several at once with github_read_files). `) +
    `Files already read/modified in this conversation are listed in the GITHUB WORK LOG — do not re-read them.\n`;

  const budget = Math.max(0, maxBytes - head.length);
  const kw = keywordsOf(focus);

  // 1) task-relevant paths first — the model usually needs nothing else.
  const matched = kw.length
    ? map.files.filter((f) => {
        const p = f.path.toLowerCase();
        return kw.some((k) => p.includes(k));
      })
    : [];
  const sections: string[] = [];
  let used = 0;
  if (matched.length) {
    const lines = matched.slice(0, 40).map((f) => `- ${f.path} (${formatSize(f.size)})`);
    sections.push(`TASK-RELEVANT (matched your request — start here):\n${lines.join("\n")}`);
    used += sections[0].length;
  }

  // 2) top-level layout: root files + first-level dirs with counts.
  if (used < budget * 0.9) {
    const top = new Map<string, { count: number; bytes: number }>();
    for (const f of map.files) {
      const seg = f.path.includes("/") ? f.path.slice(0, f.path.indexOf("/")) : "";
      const entry = top.get(seg) ?? { count: 0, bytes: 0 };
      entry.count++;
      entry.bytes += f.size;
      top.set(seg, entry);
    }
    const roots = [...top.entries()]
      .filter(([seg]) => seg !== "")
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 30)
      .map(([seg, s]) => `${seg}/ (${s.count} files, ${formatSize(s.bytes)})`);
    const rootFiles = map.files.filter((f) => !f.path.includes("/")).slice(0, 30);
    const body =
      (roots.length ? roots.join(", ") : "") +
      (rootFiles.length ? `${roots.length ? "\n" : ""}root: ${rootFiles.map((f) => `${f.path} (${formatSize(f.size)})`).join(", ")}` : "");
    if (body) {
      sections.push(`LAYOUT (top-level):\n${body}`);
      used += sections[sections.length - 1].length;
    }
  }

  // 3) flat per-directory listing for the rest of the budget — dirs that
  //    contain task-relevant files first, then alphabetical. A directory
  //    with more files than fit is SUMMARIZED (first 15 + a pointer) so one
  //    giant line can never eat the whole budget; the budget check counts
  //    the line being pushed, not just what was pushed before it.
  const groups = new Map<string, RepoMapFile[]>();
  for (const f of map.files) {
    const dir = f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/")) : "";
    if (!groups.has(dir)) groups.set(dir, []);
    groups.get(dir)!.push(f);
  }
  const focusDirs = new Set(matched.map((f) => f.path.slice(0, f.path.lastIndexOf("/"))));
  const dirs = [...groups.keys()].sort((a, b) => {
    const fa = focusDirs.has(a) ? 0 : 1;
    const fb = focusDirs.has(b) ? 0 : 1;
    return fa !== fb ? fa - fb : a === "" ? -1 : b === "" ? 1 : a.localeCompare(b);
  });
  let flatLines = 0;
  let truncatedRender = false;
  const flat: string[] = [];
  for (const d of dirs) {
    const label = d ? `${d}/` : "/";
    const entries = groups.get(d)!;
    const shown = entries.slice(0, 15).map((f) => `${f.path} (${formatSize(f.size)})`).join(", ");
    const more =
      entries.length > 15
        ? ` …(+${entries.length - 15} more — github_list_files {"repo":"${map.fullName}","path":"${d}"} lists them)`
        : "";
    const line = `${label} — ${shown}${more}`;
    if (used + flat.join("\n").length + line.length > budget) {
      truncatedRender = true;
      break;
    }
    flat.push(line);
    flatLines++;
  }

  const tailNote = truncatedRender
    ? `\n(render capped after ${flatLines} dirs — the cached map has ${map.files.length} files; github_list_files on a directory shows the rest, but prefer github_search_code)`
    : "";
  return head + sections.join("\n\n") + (sections.length && flat.length ? "\n\n" : "") + flat.join("\n") + tailNote;
}

/** The repo this conversation is working on, best-effort: newest GitHub
 *  activity → assigned issue task → repo mentioned in the user's message. */
export async function sessionRepo(sessionId: string, lastUserContent = ""): Promise<{ id: string; mapUpdatedAt: Date | null; mapFiles: number } | null> {
  const act = await db.githubActivity.findFirst({
    where: { sessionId },
    orderBy: { createdAt: "desc" },
    select: { repoId: true },
  });
  let repo = act ? await db.githubRepo.findUnique({ where: { id: act.repoId } }) : null;
  if (!repo) {
    const task = await db.githubIssueTask.findFirst({
      where: { sessionId },
      orderBy: { startedAt: "desc" },
    });
    if (task) repo = await db.githubRepo.findUnique({ where: { id: task.repoId } });
  }
  if (!repo && lastUserContent) {
    const lower = lastUserContent.toLowerCase();
    const all = await db.githubRepo.findMany({ select: { id: true, fullName: true } });
    const hit = all.find((r) => lower.includes(r.fullName.toLowerCase()));
    if (hit) repo = await db.githubRepo.findUnique({ where: { id: hit.id } });
  }
  if (!repo) {
    // The run already touched a repo through the work log (reads create no
    // activity row) — the map must follow the repo the model is working on.
    const last = await db.githubWorkLog.findFirst({ where: { sessionId, NOT: { repo: "" } }, orderBy: { createdAt: "desc" } });
    if (last) {
      try {
        repo = await db.githubRepo.findFirst({ where: { fullName: normalizeRepoRef(last.repo) } });
      } catch {
        repo = null;
      }
    }
  }
  if (!repo) return null;
  return { id: repo.id, mapUpdatedAt: repo.mapUpdatedAt, mapFiles: repo.mapFiles };
}

export interface RepoHeft {
  /** cached map file count (0 when no map could be built). */
  files: number;
  /** GitHub truncated the recursive tree (thousands of files). */
  truncated: boolean;
  /** heavy-repo mode: the agent loop scales its budgets for repos like this. */
  heavy: boolean;
}

/** System-prompt block + repo heft for a GitHub-ish run. On the FIRST task
 *  for a repo the cached map does not exist yet — building it inline (one
 *  recursive git-trees call) means THIS run, not just the next one, gets the
 *  full file list AND the loop can size its read/round budgets for heavy
 *  repos immediately (the "heavy repo never finishes its PR" failure:
 *  budgets stayed sized for a README-only repo on the first run). */
export async function prepareRepoContext(
  sessionId: string,
  lastUserContent = ""
): Promise<{ mapContext: string; heft: RepoHeft | null }> {
  try {
    const target = await sessionRepo(sessionId, lastUserContent);
    if (!target) return { mapContext: "", heft: null };
    let map = await getRepoMap(target.id);
    if (!map || !map.files.length) {
      try {
        map = await buildRepoMap(target.id);
      } catch {
        map = null; // offline / not connected — this run continues without a map
      }
    } else {
      maybeBuildRepoMap(target); // stale → refresh in the background
    }
    if (!map || !map.files.length) return { mapContext: "", heft: null };
    const heft: RepoHeft = {
      files: map.files.length,
      truncated: map.truncated,
      heavy: map.files.length >= 250 || map.truncated,
    };
    return { mapContext: renderRepoMap(map, 9000, lastUserContent), heft };
  } catch {
    return { mapContext: "", heft: null };
  }
}

/** System-prompt block with the cached repo map for a GitHub-ish run.
 *  Empty string when there is nothing cached yet. */
export async function repoMapContext(sessionId: string, lastUserContent = ""): Promise<string> {
  return (await prepareRepoContext(sessionId, lastUserContent)).mapContext;
}

/* --------------------------- git data helpers --------------------------- */

export async function listBranches(fullName: string, token: string) {
  const branches = await gh<Array<{ name: string; protected: boolean }>>(
    token,
    `/repos/${fullName}/branches?per_page=100`
  );
  return branches.map((b) => ({ name: b.name, protected: b.protected }));
}

export async function listTree(
  fullName: string,
  token: string,
  branch: string,
  dirPath: string
): Promise<Array<{ name: string; path: string; type: "file" | "dir"; size: number }>> {
  const clean = dirPath.replace(/^\/+|\/+$/g, "");
  const dir = await gh<Array<{ name: string; path: string; type: string; size?: number }>>(
    token,
    `/repos/${fullName}/contents/${clean ? encodeURIComponent(clean) : ""}?ref=${encodeURIComponent(branch)}`
  );
  if (!Array.isArray(dir)) return [];
  return dir
    .filter((e) => e.type === "file" || e.type === "dir")
    .map((e) => ({ name: e.name, path: e.path, type: e.type as "file" | "dir", size: e.size ?? 0 }))
    .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1));
}

export interface ReadFileResult {
  content: string;
  size: number;
  truncated: boolean;
  htmlUrl: string;
  /** total line count of the WHOLE file (even when a range is returned). */
  totalLines: number;
  /** 1-based line range actually returned (start=1, end=totalLines when whole). */
  startLine: number;
  endLine: number;
  /** a "start"/"end" range was explicitly requested (content is numbered). */
  rangeRequested: boolean;
}

/** Byte-cap a list of lines from `from` (1-based) without splitting a line.
 *  Returns the slice + the 1-based end line it stops at. */
function capLines(lines: string[], from: number, maxBytes: number): { slice: string[]; endLine: number } {
  let used = 0;
  const slice: string[] = [];
  for (let i = from - 1; i < lines.length; i++) {
    if (used + lines[i].length + 1 > maxBytes) break;
    used += lines[i].length + 1;
    slice.push(lines[i]);
  }
  return { slice, endLine: from - 1 + slice.length };
}

/** Read one file. Whole-file reads are byte-capped AT A LINE BOUNDARY (the
 *  caller is told the line range + total so it can continue). A `range`
 *  ({start,end}, 1-based, inclusive) returns ONLY those lines, numbered
 *  "N| …" — the agent stitches big files from ranged reads without ever
 *  needing the whole thing in context (the heavy-repo workflow). */
export async function readFile(
  fullName: string,
  token: string,
  path: string,
  branch: string,
  maxBytes = 120_000,
  range?: { start?: number; end?: number }
): Promise<ReadFileResult> {
  const clean = path.replace(/^\/+/, "");
  const f = await gh<{ content?: string; encoding?: string; size: number; html_url: string }>(
    token,
    `/repos/${fullName}/contents/${clean.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(branch)}`
  );
  if (typeof f.content !== "string") throw new GithubError(`"${clean}" is not a readable file`, 400);
  const text = f.encoding === "base64" ? Buffer.from(f.content, "base64").toString("utf8") : f.content;
  const lines = text.split("\n");
  const totalLines = lines.length;

  // Explicit range request → numbered lines (the model cites/stitches by number).
  if (range && (range.start || range.end)) {
    const start = Math.max(1, Math.min(Math.floor(range.start ?? 1), totalLines));
    const hardEnd = range.end ? Math.max(start, Math.min(Math.floor(range.end), totalLines)) : totalLines;
    const { slice, endLine } = capLines(lines.slice(0, hardEnd), start, maxBytes);
    const numbered = slice.map((l, i) => `${start + i}| ${l}`).join("\n");
    return {
      content: numbered,
      size: f.size,
      truncated: endLine < hardEnd,
      htmlUrl: f.html_url,
      totalLines,
      startLine: start,
      endLine,
      rangeRequested: true,
    };
  }

  const truncated = text.length > maxBytes;
  if (!truncated) {
    return { content: text, size: f.size, truncated, htmlUrl: f.html_url, totalLines, startLine: 1, endLine: totalLines, rangeRequested: false };
  }
  // Whole file too big → cut at a line boundary (never mid-line).
  const { slice, endLine } = capLines(lines, 1, maxBytes);
  return {
    content: slice.join("\n"),
    size: f.size,
    truncated,
    htmlUrl: f.html_url,
    totalLines,
    startLine: 1,
    endLine,
    rangeRequested: false,
  };
}

/** Read the WHOLE file (server-side) — the edit engine needs the complete
 *  content to apply a small change; the model never has to carry it. */
export async function readFileFull(
  fullName: string,
  token: string,
  path: string,
  branch: string
): Promise<{ content: string; htmlUrl: string; size: number }> {
  const clean = path.replace(/^\/+/, "");
  const f = await gh<{ content?: string; encoding?: string; size: number; html_url: string }>(
    token,
    `/repos/${fullName}/contents/${clean.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(branch)}`,
    { timeoutMs: 45_000 }
  );
  if (typeof f.content !== "string") throw new GithubError(`"${clean}" is not a readable file`, 400);
  const text = f.encoding === "base64" ? Buffer.from(f.content, "base64").toString("utf8") : f.content;
  if (text.length > 2_000_000) {
    throw new GithubError(`"${clean}" is ${formatSize(text.length)} — too large for the edit tool (2MB limit).`, 413);
  }
  return { content: text.replace(/\r\n/g, "\n"), htmlUrl: f.html_url, size: f.size };
}

/* --------------------- surgical edits (the heavy-repo write) ------------------- */
/* The model reads a RANGE of a big file and sends back only the few lines
 * that change (a search/replace pair, like a diff). The server applies the
 * edit to the FULL file content and commits — the model never has to
 * reproduce a 5,000-line file token by token (which is what made heavy
 * repos impossible: the full-file tool call was cut off by the output
 * limit every time, so no branch, no commit, no PR ever happened). */

export interface FileEdit {
  /** Text to replace — copied exactly from the file (whitespace-tolerant). */
  old?: string;
  /** Replacement text; with no "old" it is INSERTED (see after/before/append). */
  new?: string;
  /** Insert `new` right after the first line containing this text. */
  after?: string;
  /** Insert `new` right before the first line containing this text. */
  before?: string;
  /** Replace every occurrence instead of refusing an ambiguous match. */
  all?: boolean;
}

/** Numbered reads print "N| code" — a model copying that into an edit would
 *  never match. Strip the prefixes. */
function stripLineNumbers(s: string): string {
  return s
    .split("\n")
    .map((l) => l.replace(/^\s*\d+\|\s?/, ""))
    .join("\n");
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** "a  b\n c" → /a\s+b\s+\n\s*c/ — runs of whitespace match any whitespace. */
function whitespaceTolerantRe(old: string): RegExp {
  const parts = old.split(/(\s+)/).filter((p) => p !== "");
  return new RegExp(parts.map((p) => (/^\s+$/.test(p) ? "\\s+" : escapeRe(p))).join(""), "g");
}

function countMatches(text: string, re: RegExp): number {
  re.lastIndex = 0;
  let n = 0;
  while (re.exec(text)) n++;
  return n;
}

/** Apply small edits to a full file content — ATOMIC per file (either all
 *  edits land or the caller gets an error and nothing is written).
 *  Matching ladder: exact → whitespace-tolerant → line-trimmed. */
export function applyEdits(content: string, edits: FileEdit[]): { content: string; notes: string[] } {
  let text = content.replace(/\r\n/g, "\n");
  const notes: string[] = [];
  edits.forEach((raw, i) => {
    const e = raw && typeof raw === "object" ? raw : ({} as FileEdit);
    const old = typeof e.old === "string" ? stripLineNumbers(e.old) : "";
    const replacement = typeof e.new === "string" ? stripLineNumbers(e.new) : "";
    const label = `edit #${i + 1}`;
    if (old.trim()) {
      // 1) exact
      let count = text.split(old).length - 1;
      if (count === 1 || (count > 1 && e.all)) {
        text = text.split(old).join(replacement);
        notes.push(`${label}: replaced ${count} occurrence${count === 1 ? "" : "s"} (exact)`);
        return;
      }
      if (count > 1) {
        throw new GithubError(
          `${label}: the text to replace appears ${count} times — include one or two more surrounding lines so it is unique, or set "all": true to replace every occurrence.`,
          422
        );
      }
      // 2) whitespace-tolerant (runs of spaces/tabs/newlines match loosely)
      const re = whitespaceTolerantRe(old);
      const wsCount = countMatches(text, re);
      if (wsCount === 1 || (wsCount > 1 && e.all)) {
        // A function replacement keeps "$" sequences in `replacement` literal.
        text = text.replace(re, () => replacement);
        notes.push(`${label}: replaced ${wsCount} occurrence${wsCount === 1 ? "" : "s"} (whitespace-tolerant)`);
        return;
      }
      if (wsCount > 1) {
        throw new GithubError(
          `${label}: the text to replace appears ${wsCount} times — include one or two more surrounding lines so it is unique, or set "all": true.`,
          422
        );
      }
      // 3) line-trimmed: every line compared without leading/trailing spaces
      const oldLines = old.split("\n").map((l) => l.trim());
      if (oldLines.length && oldLines.some((l) => l)) {
        const lines = text.split("\n");
        const hits: number[] = [];
        for (let s = 0; s + oldLines.length <= lines.length; s++) {
          let ok = true;
          for (let k = 0; k < oldLines.length; k++) {
            if (lines[s + k].trim() !== oldLines[k]) {
              ok = false;
              break;
            }
          }
          if (ok) hits.push(s);
        }
        if (hits.length === 1 || (hits.length > 1 && e.all)) {
          const replLines = replacement.split("\n");
          if (hits.length === 1) {
            const s = hits[0];
            const indent = (lines[s].match(/^\s*/) ?? [""])[0];
            // Keep the block's original indentation on the first new line.
            if (indent && replLines.length && !/^\s/.test(replLines[0])) replLines[0] = indent + replLines[0];
            lines.splice(s, oldLines.length, ...replLines);
            text = lines.join("\n");
          } else {
            // all: replace from the last hit backwards so indexes stay valid
            for (const s of [...hits].reverse()) {
              const indent = (lines[s].match(/^\s*/) ?? [""])[0];
              const rl = replLines.slice();
              if (indent && rl.length && !/^\s/.test(rl[0])) rl[0] = indent + rl[0];
              lines.splice(s, oldLines.length, ...rl);
            }
            text = lines.join("\n");
          }
          notes.push(`${label}: replaced ${hits.length} occurrence${hits.length === 1 ? "" : "s"} (line-trimmed)`);
          return;
        }
        if (hits.length > 1) {
          throw new GithubError(
            `${label}: the lines to replace appear ${hits.length} times — include more surrounding lines so the match is unique, or set "all": true.`,
            422
          );
        }
      }
      throw new GithubError(
        `${label}: the text to replace was NOT found in the file. Copy "old" EXACTLY from a fresh github_read_file range ` +
          `(a few consecutive lines, WITHOUT the "N| " numbers, same indentation) and include enough surrounding lines to be unique. ` +
          `Re-read the range you want to change, then call github_edit_file again.`,
        422
      );
    }
    // Insertion modes (no "old").
    if (!replacement.trim()) {
      throw new GithubError(`${label}: needs either "old" (text to replace) or "new" (text to insert).`, 400);
    }
    const lines = text.split("\n");
    const anchor = typeof e.after === "string" && e.after.trim() ? e.after.trim() : typeof e.before === "string" && e.before.trim() ? e.before.trim() : "";
    if (anchor) {
      const idx = lines.findIndex((l) => l.includes(anchor));
      if (idx < 0) {
        throw new GithubError(`${label}: the ${e.after ? '"after"' : '"before"'} anchor "${anchor.slice(0, 80)}" was not found in the file.`, 422);
      }
      const at = e.after ? idx + 1 : idx;
      lines.splice(at, 0, ...replacement.split("\n"));
      text = lines.join("\n");
      notes.push(`${label}: inserted ${replacement.split("\n").length} line(s) ${e.after ? "after" : "before"} the "${anchor.slice(0, 40)}" line`);
      return;
    }
    // Append at the end of the file (keep the file newline-terminated).
    const tail = text.endsWith("\n") ? replacement : `\n${replacement}`;
    text = text + tail + (replacement.endsWith("\n") ? "" : "\n");
    notes.push(`${label}: appended ${replacement.split("\n").length} line(s) at the end of the file`);
  });
  return { content: text, notes };
}

/** Validate a model-supplied edit list into clean FileEdits (also accepts a
 *  single {"old","new"} pair spread on the file object). */
export function coerceEdits(input: unknown, single?: { old?: unknown; new?: unknown }): FileEdit[] {
  const out: FileEdit[] = [];
  if (Array.isArray(input)) {
    for (const it of input.slice(0, 20)) {
      if (!it || typeof it !== "object") continue;
      const e = it as Record<string, unknown>;
      if (typeof e.old === "string" && e.old.length && typeof e.new !== "string") continue;
      if (typeof e.old !== "string" && typeof e.new !== "string" && typeof e.after !== "string" && typeof e.before !== "string") continue;
      out.push({
        old: typeof e.old === "string" ? e.old : undefined,
        new: typeof e.new === "string" ? e.new : "",
        after: typeof e.after === "string" ? e.after : undefined,
        before: typeof e.before === "string" ? e.before : undefined,
        all: e.all === true,
      });
    }
  }
  if (!out.length && single && typeof single.old === "string" && single.old && typeof single.new === "string") {
    out.push({ old: single.old, new: single.new });
  }
  return out;
}

/* -------------- interrupted GitHub work: deterministic recovery ------------ */
/* A run that dies (provider failures, rate limits, the time ceiling, a closed
 * tab) must never leave the user guessing: (1) any branch that received
 * commits but no pull request gets a WIP PR opened automatically — the "it
 * stopped without a PR" case; (2) a [RUN INTERRUPTED] message lists every
 * GitHub call of the run (what was read, what was written, which branch/PR)
 * and the concrete next steps — the AI receives it as context on the next
 * turn, the user sees exactly where to continue. No LLM involved. */

/** Open a WIP pull request for every branch of this run that carries commits
 *  but has no open PR. Returns how many were opened. */
export async function autoOpenPrsForBranches(
  sessionId: string,
  branches: string[],
  repoHint: string,
  why: string
): Promise<number> {
  let repoName = "";
  try {
    repoName = normalizeRepoRef(repoHint || "");
  } catch {
    return 0;
  }
  const account = await getGithubAccount();
  if (!account) return 0;
  const repo = await db.githubRepo.findFirst({ where: { fullName: repoName } });
  if (!repo) return 0;
  let opened = 0;
  for (const branch of [...new Set(branches.filter(Boolean))].slice(0, 3)) {
    if (branch === repo.defaultBranch) continue;
    try {
      const open = await listPulls(repo.fullName, account.token, "open");
      if (open.some((p) => p.head?.ref === branch)) continue;
      const cmp = await compareRefs(repo.fullName, account.token, repo.defaultBranch, branch);
      if (cmp.aheadBy <= 0) continue;
      const first = cmp.commits[0]?.message ?? "work in progress";
      const pr = await createPull({
        fullName: repo.fullName,
        token: account.token,
        title: `WIP: ${first.slice(0, 72)}`,
        head: branch,
        base: repo.defaultBranch,
        body:
          `${why}\n\n**This PR is incomplete.**\n\nCommits on the branch:\n${cmp.commits.map((c) => `- ${c.message} (${c.sha.slice(0, 7)})`).join("\n")}\n`,
      });
      setGithubChatContext(sessionId);
      await recordActivity({
        repoId: repo.id,
        kind: "pull_request",
        title: `Auto-opened WIP PR #${pr.number}: ${first.slice(0, 60)}`,
        detail: `${branch} → ${repo.defaultBranch} (${why})`,
        refUrl: pr.html_url,
        payload: { number: pr.number, head: branch, base: repo.defaultBranch, autoOpened: true },
      });
      await db.githubWorkLog.create({
        data: { sessionId, repo: repo.fullName, kind: "pr", detail: `auto pr · #${pr.number} ${branch} → ${repo.defaultBranch} (${why})`, branch, ok: true },
      }).catch(() => {});
      await db.message.create({
        data: {
          sessionId,
          role: "assistant",
          model: "",
          content:
            `[GITHUB LOG] A WIP pull request #${pr.number} was opened AUTOMATICALLY because ${why}.\n` +
            `Repository: ${repo.fullName} — PR #${pr.number}: ${pr.html_url}\n` +
            `Branch: ${branch} → ${repo.defaultBranch}\n` +
            `The task is NOT complete — do not treat it as done. When continuing: verify the PR first (github_verify_pr), then finish the remaining steps by committing to the same branch "${branch}" (the PR updates automatically). Do not create a new branch.`,
        },
      });
      opened++;
    } catch {
      /* offline / branch gone — the manual-PR card still covers it */
    }
  }
  return opened;
}

/** The [RUN INTERRUPTED] log: every GitHub call of the run + next steps. */
export async function interruptionLog(sessionId: string, reason: string): Promise<string> {
  const work = await githubWorkLog(sessionId, 120).catch(() => []);
  const rows = await db.githubActivity.findMany({ where: { sessionId }, orderBy: { createdAt: "asc" } }).catch(() => []);
  const branches = new Set<string>();
  for (const r of rows) {
    if (r.kind === "commit") {
      const p = parsePayload<{ branch?: string }>(r.payload);
      if (p.branch) branches.add(p.branch);
    } else if (r.kind === "branch") {
      const b = r.refUrl.match(/\/tree\/(.+)$/)?.[1];
      if (b) branches.add(b);
    }
  }
  const prRow = [...rows].reverse().find((r) => r.kind === "pull_request");
  const writes = rows.filter((r) => r.kind === "commit" || r.kind === "branch" || r.kind === "pull_request");
  const lines = work.slice(-40).map((e) => `- [${e.kind}]${e.ok ? "" : " FAILED"} ${e.repo || "?"} · ${e.detail}`);
  const next: string[] = [];
  if (!writes.length) {
    next.push(
      "Push the change NOW: github_edit_file with small {\"old\",\"new\"} edits (or github_commit_files for a new file) — the files listed as read are already known, do not re-read them."
    );
  } else if (!prRow) {
    next.push(`Open the pull request for branch "${[...branches][0] ?? "<branch>"}" (github_create_pr) — or use the manual pull request button below.`);
  } else {
    next.push(
      `Verify the PR first (github_verify_pr), then finish the remaining steps with github_edit_file on the same branch "${[...branches][0] ?? "<branch>"}" (the PR updates automatically). Do not create a new branch.`
    );
  }
  if (!work.length) next.push("Nothing was read yet — start by reading the range of the file to change (github_read_file with start/end).");
  const text =
    `[RUN INTERRUPTED — ${reason.slice(0, 160)}]\n\n` +
    `GitHub work log (oldest first):\n${lines.join("\n") || "(no GitHub tool calls were made yet)"}\n\n` +
    `${branches.size ? `Branches touched: ${[...branches].join(", ")}\n` : ""}` +
    `${prRow ? `Pull request: ${prRow.refUrl}\n` : ""}` +
    `Next steps:\n${next.map((n) => `- ${n}`).join("\n")}\n\n` +
    `(Continue the task in chat — the AI receives this log as context; "Continue task" resumes the interrupted transcript.)`;
  await db.message.create({ data: { sessionId, role: "assistant", content: text.slice(0, 8000), model: "" } }).catch(() => {});
  return text;
}

/** Everything a dead run leaves behind, handled deterministically: open the
 *  missing PR for committed branches, then write the interruption log. */
export async function recoverInterruptedGithubWork(
  sessionId: string,
  reason: string,
  repoHint = ""
): Promise<void> {
  try {
    const rows = await db.githubActivity.findMany({ where: { sessionId }, orderBy: { createdAt: "asc" } });
    if (!rows.length) {
      // No GitHub activity — drafted code may sit in the chat; park it so
      // the manual-PR card appears, and still leave the log.
      await parkChatDraftedFiles(sessionId, repoHint);
      await interruptionLog(sessionId, reason);
      return;
    }
    const branches: string[] = [];
    for (const r of rows) {
      if (r.kind === "commit") {
        const p = parsePayload<{ branch?: string }>(r.payload);
        if (p.branch) branches.push(p.branch);
      } else if (r.kind === "branch") {
        const b = r.refUrl.match(/\/tree\/(.+)$/)?.[1];
        if (b) branches.push(b);
      }
    }
    const hasPr = rows.some((r) => r.kind === "pull_request");
    let repoName = repoHint;
    if (!repoName) {
      const lastRepo = await db.githubRepo.findUnique({ where: { id: rows[rows.length - 1].repoId } });
      repoName = lastRepo?.fullName ?? "";
    }
    if (branches.length && !hasPr) {
      await autoOpenPrsForBranches(sessionId, branches, repoName, "the run was interrupted before it could open the pull request");
    }
    // The log is written in EVERY case — with or without a PR: it is the
    // user's record of what the run did and of the exact next step.
    await interruptionLog(sessionId, reason);
  } catch {
    /* recovery is best-effort — never disturb the error path */
  }
}

/** Get the sha a branch points at. */
async function branchSha(fullName: string, token: string, branch: string): Promise<string> {
  const ref = await gh<{ object: { sha: string } }>(
    token,
    `/repos/${fullName}/git/ref/heads/${encodeURIComponent(branch)}`
  );
  return ref.object.sha;
}

export async function createBranch(
  fullName: string,
  token: string,
  branch: string,
  from: string
): Promise<string> {
  const sha = await branchSha(fullName, token, from);
  await gh(token, `/repos/${fullName}/git/refs`, {
    method: "POST",
    body: JSON.stringify({ ref: `refs/heads/${branch}`, sha }),
  });
  return sha;
}

/** Create or update a file via the Contents API (one commit). */
export async function writeFile(opts: {
  fullName: string;
  token: string;
  path: string;
  content: string;
  message: string;
  branch: string;
}): Promise<{ commitSha: string; url: string }> {
  const clean = opts.path.replace(/^\/+/, "");
  const apiPath = `/repos/${opts.fullName}/contents/${clean.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(opts.branch)}`;
  let sha: string | undefined;
  try {
    const existing = await gh<{ sha?: string }>(opts.token, apiPath);
    if (existing && typeof existing.sha === "string") sha = existing.sha;
  } catch (err) {
    if (!(err instanceof GithubError) || err.status !== 404) throw err;
  }
  const res = await gh<{ commit: { sha: string; html_url?: string } }>(
    opts.token,
    `/repos/${opts.fullName}/contents/${clean.split("/").map(encodeURIComponent).join("/")}`,
    {
      method: "PUT",
      body: JSON.stringify({
        message: opts.message,
        content: Buffer.from(opts.content, "utf8").toString("base64"),
        branch: opts.branch,
        ...(sha ? { sha } : {}),
      }),
    }
  );
  return { commitSha: res.commit.sha, url: res.commit.html_url ?? "" };
}

export interface GhPull {
  number: number;
  title: string;
  state: string;
  draft: boolean;
  merged: boolean;
  merged_at: string | null;
  user: { login: string } | null;
  head: { ref: string; sha?: string };
  base: { ref: string };
  html_url: string;
  created_at: string;
  additions?: number;
  deletions?: number;
  changed_files?: number;
  mergeable?: boolean | null;
}

export async function listPulls(fullName: string, token: string, state: "open" | "closed" | "all" = "open") {
  const pulls = await gh<GhPull[]>(
    token,
    `/repos/${fullName}/pulls?state=${state}&per_page=30&sort=updated&direction=desc`
  );
  return pulls;
}

export async function getPull(fullName: string, token: string, number: number): Promise<GhPull> {
  return gh<GhPull>(token, `/repos/${fullName}/pulls/${number}`);
}

export async function createPull(opts: {
  fullName: string;
  token: string;
  title: string;
  head: string;
  base: string;
  body: string;
}): Promise<GhPull> {
  return gh<GhPull>(opts.token, `/repos/${opts.fullName}/pulls`, {
    method: "POST",
    body: JSON.stringify({ title: opts.title, head: opts.head, base: opts.base, body: opts.body }),
  });
}

export async function mergePull(opts: {
  fullName: string;
  token: string;
  number: number;
  method?: "merge" | "squash" | "rebase";
}): Promise<boolean> {
  const res = await gh<{ merged?: boolean }>(
    opts.token,
    `/repos/${opts.fullName}/pulls/${opts.number}/merge`,
    { method: "PUT", body: JSON.stringify({ merge_method: opts.method ?? "squash" }) }
  );
  return Boolean(res.merged);
}

export interface CheckRun {
  name: string;
  status: string;
  conclusion: string | null;
  html_url?: string;
  details_url?: string;
  id?: number;
  output?: { title?: string | null; summary?: string | null } | null;
}

/** CI checks for a ref (commit sha / branch / PR number). */
export async function checkRuns(fullName: string, token: string, ref: string): Promise<CheckRun[]> {
  const checks = await gh<{ check_runs?: CheckRun[] }>(
    token,
    `/repos/${fullName}/commits/${encodeURIComponent(ref)}/check-runs`
  );
  return checks.check_runs ?? [];
}

/** Raw-text GitHub GET (follows redirects, returns "" on any failure). */
async function ghText(token: string, path: string, maxBytes = 16_000, timeoutMs = 20_000): Promise<string> {
  try {
    const res = await fetch(`${API}${path}`, {
      headers: { ...GH_HEADERS, Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(timeoutMs),
      cache: "no-store",
    });
    if (!res.ok) return "";
    const text = await res.text();
    // Logs grow chronologically — the interesting part (the error) is the END.
    return text.length > maxBytes ? text.slice(-maxBytes) : text;
  } catch {
    return "";
  }
}

export interface GhJob {
  id: number;
  name: string;
  conclusion: string | null;
  html_url?: string;
  steps?: Array<{ name: string; conclusion: string | null }> | null;
}

/**
 * Fetch the useful tail of a failing CI check's log. Ladder:
 * 1. GitHub Actions checks → details_url carries the run id → jobs API →
 *    first failed job's plain-text log (no zip handling needed).
 * 2. Checks-API apps (Travis, Circle, …) → check-run logs endpoint (302 → text).
 * 3. Neither works → the check's output.summary digest still helps.
 */
export async function tailCheckLog(
  fullName: string,
  token: string,
  check: CheckRun
): Promise<string> {
  // 1) GitHub Actions run → per-job logs.
  const runId = check.details_url?.match(/\/actions\/runs\/(\d+)/)?.[1];
  if (runId) {
    try {
      const jobs = await gh<{ jobs?: GhJob[] }>(
        token,
        `/repos/${fullName}/actions/runs/${runId}/jobs?per_page=20`,
        { timeoutMs: 20_000 }
      );
      const list = jobs.jobs ?? [];
      const failed =
        list.find(
          (j) => j.conclusion === "failure" || j.conclusion === "timed_out" || j.conclusion === "cancelled"
        ) ?? list[0];
      if (failed) {
        const log = await ghText(token, `/repos/${fullName}/actions/jobs/${failed.id}/logs`, 16_000);
        const steps = (failed.steps ?? [])
          .filter((s) => s.conclusion && s.conclusion !== "success" && s.conclusion !== "skipped")
          .map((s) => `${s.name}: ${s.conclusion}`)
          .join(", ");
        if (log) {
          return `[Actions job ${failed.name}${steps ? ` — failed step: ${steps}` : ""}]\n${log}`;
        }
        if (steps) return `[Actions job ${failed.name}] failed steps: ${steps} (raw log not available — the token may need the Actions:read permission)`;
      }
    } catch {
      /* fall through to check-run logs */
    }
  }
  // 2) Checks-API log endpoint (302 → signed plain-text URL).
  if (check.id) {
    const log = await ghText(token, `/repos/${fullName}/check-runs/${check.id}/logs`, 16_000);
    if (log) return log;
  }
  // 3) Digest only.
  const digest = [check.output?.title, check.output?.summary].filter(Boolean).join(" — ");
  return digest
    ? `[${check.name}] ${digest.slice(0, 600)} (no raw log available — see ${check.html_url ?? "the check on GitHub"})`
    : "";
}

/* ------------------------ compare / diff / commits ----------------------- */

export interface GhCompareFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
}
export interface GhCompareResult {
  status: string;
  aheadBy: number;
  behindBy: number;
  totalCommits: number;
  commits: Array<{ sha: string; message: string; date: string; author: string }>;
  files: GhCompareFile[];
}

/** Compare two refs (branches / shas) — the diff between them. */
export async function compareRefs(
  fullName: string,
  token: string,
  base: string,
  head: string
): Promise<GhCompareResult> {
  const res = await gh<{
    status: string;
    ahead_by: number;
    behind_by: number;
    total_commits: number;
    commits?: Array<{ sha: string; commit: { message: string; author?: { name?: string; date?: string } | null } }>;
    files?: GhCompareFile[];
  }>(
    token,
    `/repos/${fullName}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`,
    { timeoutMs: 30_000 }
  );
  return {
    status: res.status,
    aheadBy: res.ahead_by ?? 0,
    behindBy: res.behind_by ?? 0,
    totalCommits: res.total_commits ?? 0,
    commits: (res.commits ?? []).map((c) => ({
      sha: c.sha,
      message: c.commit.message.split("\n")[0],
      date: c.commit.author?.date ?? "",
      author: c.commit.author?.name ?? "?",
    })),
    files: res.files ?? [],
  };
}

export interface GhCommitDetail {
  sha: string;
  message: string;
  author: string;
  date: string;
  htmlUrl: string;
  stats?: { additions?: number; deletions?: number; total?: number } | null;
  files: GhCompareFile[];
}

/** One commit with its diff (files + patches). */
export async function getCommit(
  fullName: string,
  token: string,
  sha: string
): Promise<GhCommitDetail> {
  const res = await gh<{
    sha: string;
    html_url: string;
    commit: { message: string; author?: { name?: string; date?: string } | null };
    stats?: { additions?: number; deletions?: number; total?: number } | null;
    files?: GhCompareFile[];
  }>(token, `/repos/${fullName}/commits/${encodeURIComponent(sha)}`);
  return {
    sha: res.sha,
    message: res.commit.message,
    author: res.commit.author?.name ?? "?",
    date: res.commit.author?.date ?? "",
    htmlUrl: res.html_url,
    stats: res.stats ?? null,
    files: res.files ?? [],
  };
}

/** Files (with patches) of a pull request. */
export async function pullFiles(
  fullName: string,
  token: string,
  number: number,
  perPage = 30
): Promise<GhCompareFile[]> {
  return gh<GhCompareFile[]>(
    token,
    `/repos/${fullName}/pulls/${number}/files?per_page=${perPage}`
  );
}

/* --------------------------- delete / close / issues --------------------------- */

/** Delete a file via the Contents API (one commit, needs the file's sha). */
export async function deleteFile(opts: {
  fullName: string;
  token: string;
  path: string;
  branch: string;
  message: string;
}): Promise<{ commitSha: string }> {
  const clean = opts.path.replace(/^\/+/, "");
  const apiPath = `/repos/${opts.fullName}/contents/${clean.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(opts.branch)}`;
  const existing = await gh<{ sha?: string }>(opts.token, apiPath);
  if (!existing || typeof existing.sha !== "string") {
    throw new GithubError(`"${clean}" was not found on ${opts.branch} — nothing to delete.`, 404);
  }
  const res = await gh<{ commit: { sha: string } }>(
    opts.token,
    `/repos/${opts.fullName}/contents/${clean.split("/").map(encodeURIComponent).join("/")}`,
    {
      method: "DELETE",
      body: JSON.stringify({
        message: opts.message,
        sha: existing.sha,
        branch: opts.branch,
      }),
    }
  );
  return { commitSha: res.commit.sha };
}

/** Close a pull request without merging. */
export async function closePull(fullName: string, token: string, number: number): Promise<GhPull> {
  return gh<GhPull>(token, `/repos/${fullName}/pulls/${number}`, {
    method: "PATCH",
    body: JSON.stringify({ state: "closed" }),
  });
}

export interface GhIssue {
  number: number;
  title: string;
  state: string;
  html_url: string;
  user: { login: string } | null;
  comments?: number;
  labels?: Array<{ name: string }>;
  pull_request?: unknown;
}

/** List repository issues (PRs excluded). */
export async function listIssues(
  fullName: string,
  token: string,
  state: "open" | "closed" | "all" = "open"
): Promise<GhIssue[]> {
  const issues = await gh<GhIssue[]>(
    token,
    `/repos/${fullName}/issues?state=${state}&per_page=30&sort=updated&direction=desc`
  );
  return issues.filter((i) => !i.pull_request);
}

export async function createIssue(opts: {
  fullName: string;
  token: string;
  title: string;
  body?: string;
  labels?: string[];
}): Promise<{ number: number; htmlUrl: string }> {
  const res = await gh<{ number: number; html_url: string }>(
    opts.token,
    `/repos/${opts.fullName}/issues`,
    {
      method: "POST",
      body: JSON.stringify({
        title: opts.title,
        body: opts.body ?? "",
        ...(opts.labels?.length ? { labels: opts.labels } : {}),
      }),
    }
  );
  return { number: res.number, htmlUrl: res.html_url };
}

/** Comment on an issue OR pull request (same API). */
export async function commentOnIssue(
  fullName: string,
  token: string,
  number: number,
  body: string
): Promise<{ htmlUrl: string }> {
  const res = await gh<{ html_url: string }>(
    token,
    `/repos/${fullName}/issues/${number}/comments`,
    { method: "POST", body: JSON.stringify({ body }) }
  );
  return { htmlUrl: res.html_url };
}

/** Delete a branch (ref). Refuses to be used on the default branch at the call site. */
export async function deleteBranch(fullName: string, token: string, branch: string): Promise<void> {
  await gh(token, `/repos/${fullName}/git/refs/heads/${encodeURIComponent(branch)}`, {
    method: "DELETE",
  });
}

export interface GhCodeMatch {
  path: string;
  htmlUrl: string;
  fragments: string[];
}

/** Search code inside one repository (names + content). */
export async function searchCode(
  fullName: string,
  token: string,
  query: string
): Promise<GhCodeMatch[]> {
  const q = encodeURIComponent(`repo:${fullName} ${query.trim()}`);
  const res = await gh<{ items?: Array<{ path: string; html_url: string; text_matches?: Array<{ fragment?: string }> }> }>(
    token,
    `/search/code?q=${q}&per_page=20`,
    { headers: { Accept: "application/vnd.github.text-match+json" }, timeoutMs: 25_000 }
  );
  return (res.items ?? []).map((i) => ({
    path: i.path,
    htmlUrl: i.html_url,
    fragments: (i.text_matches ?? []).map((m) => m.fragment ?? "").filter(Boolean),
  }));
}

export interface GhCommit {
  sha: string;
  html_url: string;
  commit: { message: string; author: { name: string; date: string } | null };
}

export async function listCommits(fullName: string, token: string, branch?: string, limit = 30) {
  const q = branch ? `?sha=${encodeURIComponent(branch)}&per_page=${limit}` : `?per_page=${limit}`;
  return gh<GhCommit[]>(token, `/repos/${fullName}/commits${q}`);
}

export async function forkRepo(fullName: string, token: string): Promise<{ fullName: string; url: string }> {
  const res = await gh<{ full_name: string; html_url: string }>(token, `/repos/${fullName}/forks`, {
    method: "POST",
    body: JSON.stringify({ default_branch_only: true }),
  });
  return { fullName: res.full_name, url: res.html_url };
}

/* ------------------------------ changelog ------------------------------- */

/**
 * Regenerate CHANGELOG.md from recent commits. The AI (llmCompleteUnified)
 * composes the entry, then it is committed to the repo.
 */
export async function updateChangelog(fullName: string, token: string, branch: string) {
  const commits = await listCommits(fullName, token, branch, 60);
  let existing = "";
  try {
    existing = (await readFile(fullName, token, "CHANGELOG.md", branch, 20_000)).content;
  } catch {
    /* no changelog yet */
  }
  const { llmCompleteUnified } = await import("./providers");
  const lines = commits
    .slice(0, 60)
    .map((c) => `- ${c.commit.message.split("\n")[0]} (${c.sha.slice(0, 7)})`)
    .join("\n");
  const today = new Date().toISOString().slice(0, 10);
  let entry: string;
  try {
    entry = await llmCompleteUnified(
      [
        {
          role: "system",
          content:
            "You maintain a project's CHANGELOG.md (Keep a Changelog style). Write ONLY the new markdown section for the entries given: a '## [date]' heading followed by grouped bullets (Added / Changed / Fixed / Removed where applicable). Group related commits, drop noise (merge commits, typos in messages). No preamble, no code fences.",
        },
        {
          role: "user",
          content: `Today: ${today}\nRecent commits:\n${lines}\n\nExisting CHANGELOG.md (for style, do not repeat old entries):\n${existing.slice(0, 4000)}`,
        },
      ],
      { maxTokens: 900 }
    );
  } catch {
    // Deterministic fallback — still a useful changelog.
    entry = `## [${today}]\n\n${lines}`;
  }
  const next = `# Changelog\n\n${entry.trim()}\n\n${existing.replace(/^#\s*Changelog\s*/i, "").trim()}`.trim() + "\n";
  const res = await writeFile({
    fullName,
    token,
    path: "CHANGELOG.md",
    content: next,
    message: `docs: update changelog (${today})`,
    branch,
  });
  return { entry: entry.trim(), commitSha: res.commitSha, url: res.url };
}

/* ------------------------- issue → pull request ------------------------- */
/* "Assign to Miraje" — the Copilot-style coding agent flow: a GitHub issue
 * is handed to the agent, which explores the repository, implements the
 * change on a branch, commits, and opens a pull request that closes the
 * issue. The chat that does the work is a normal agent run (live activity,
 * to-do plan, transcript, Continue task); the GithubIssueTask row links the
 * issue to that chat and, once the run ends, to the pull request. */

/** One issue with its body (the list endpoint omits nothing we need, but the
 *  single-issue endpoint is the honest source for the task prompt). */
export async function getIssue(fullName: string, token: string, number: number): Promise<GhIssue & { body?: string; created_at?: string; updated_at?: string }> {
  return gh<GhIssue & { body?: string; created_at?: string; updated_at?: string }>(
    token,
    `/repos/${fullName}/issues/${number}`,
    { timeoutMs: 20_000 }
  );
}

/** The task prompt handed to the agent. Plain, ordered, and explicit about the
 *  deliverable (a pull request) so the loop's write/PR verification gates
 *  engage — the model may not end with a tutorial. */
export function buildIssueTaskPrompt(input: {
  fullName: string;
  defaultBranch: string;
  number: number;
  title: string;
  body: string;
  labels: string[];
  url: string;
  author: string;
}): string {
  const body = (input.body || "").trim().slice(0, 6000) || "(no description provided)";
  return (
    `Resolve GitHub issue #${input.number} in ${input.fullName} and open a pull request for it.\n\n` +
    `ISSUE #${input.number}: ${input.title}\n` +
    `${input.author ? `Opened by @${input.author}. ` : ""}${input.labels.length ? `Labels: ${input.labels.join(", ")}. ` : ""}${input.url}\n\n` +
    `--- Issue description ---\n${body}\n--- End of description ---\n\n` +
    `Work on the default branch "${input.defaultBranch}" as the base. Steps:\n` +
    `1. Locate the relevant code (the REPO MAP in your context lists the files; github_search_code finds a symbol) and read ONLY the ranges you will change (github_read_files / github_read_file with "start"/"end") — enough to match the style and conventions around the change.\n` +
    `2. COMMIT LIVE on branch "miraje/issue-${input.number}" (Claude-Code-style): push each change THE MOMENT it is ready — several github_edit_file / github_commit_files calls on that same branch. EXISTING files → github_edit_file with small {"old","new"} edits (2-5 lines copied from your ranged read); NEW files → github_commit_files with the full content. NEVER rewrite a whole big file (the call gets cut off and nothing lands). The FIRST push must include a "pr_title" (short, starting with "Fix #${input.number}:") — the pull request opens automatically and every later push to the same branch lands in it.\n` +
    `3. Verify your work: github_verify_pr / github_list_prs, and if the repository runs checks, github_pr_checks — fix anything that fails and push again to the same branch.\n` +
    `4. Finish with a short report: what you changed, the pull request number and link, and anything a maintainer should review.\n\n` +
    `Rules: change only what the issue needs — no unrelated refactors or formatting sweeps. Never force-push, delete branches or merge. If the issue is ambiguous in a way that changes the scope significantly, implement the most reasonable interpretation and state the assumption in the PR body. Do not stop at a plan: the deliverable is the pull request.`
  );
}

export interface IssueTaskRow {
  id: string;
  repoId: string;
  number: number;
  title: string;
  url: string;
  sessionId: string;
  status: string;
  prUrl: string;
  prNumber: number;
  error: string;
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export function serializeIssueTask(t: {
  id: string;
  repoId: string;
  number: number;
  title: string;
  url: string;
  sessionId: string;
  status: string;
  prUrl: string;
  prNumber: number;
  error: string;
  startedAt: Date;
  updatedAt: Date;
  finishedAt: Date | null;
}): IssueTaskRow {
  return {
    id: t.id,
    repoId: t.repoId,
    number: t.number,
    title: t.title,
    url: t.url,
    sessionId: t.sessionId,
    status: t.status,
    prUrl: t.prUrl,
    prNumber: t.prNumber,
    error: t.error,
    startedAt: t.startedAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
    finishedAt: t.finishedAt ? t.finishedAt.toISOString() : null,
  };
}

/** The agent run for a chat ended — close its issue tasks and attach the
 *  pull request the run opened (found through the GitHub activity log the
 *  tools write). Fire-and-forget from the chat route; never throws. */
export async function finishIssueTasksForSession(
  sessionId: string,
  status: "done" | "stopped" | "failed",
  error = ""
): Promise<void> {
  try {
    // "stopped" rows are included: a task reaped as never-started (queued
    // longer than the reap window) can still run to completion later.
    const tasks = await db.githubIssueTask.findMany({ where: { sessionId, status: { in: ["running", "stopped"] } } });
    if (!tasks.length) return;
    const pr = await db.githubActivity.findFirst({
      where: { sessionId, kind: "pull_request", refUrl: { contains: "/pull/" } },
      orderBy: { createdAt: "desc" },
    });
    const prUrl = pr?.refUrl ?? "";
    const prNumber = Number(prUrl.match(/\/pull\/(\d+)/)?.[1] ?? 0);
    await db.githubIssueTask.updateMany({
      where: { id: { in: tasks.map((t) => t.id) } },
      data: {
        status: prUrl && status !== "failed" ? "done" : status,
        prUrl,
        prNumber,
        error: error.slice(0, 500),
        finishedAt: new Date(),
      },
    });
  } catch {
    /* bookkeeping only — the chat result is unaffected */
  }
}

/** A task row is created when the issue is assigned, before the client starts
 *  the run. If that never happens (tab closed in between, request lost) the
 *  row would stay "running" forever and block re-assigning the issue. A row
 *  whose chat has no live server-side run (registry heartbeat) and is older
 *  than a minute is a corpse → "stopped", which the UI offers to continue. */
export async function reapStaleIssueTasks(): Promise<number> {
  try {
    const { getActiveRun } = await import("./agent-config");
    const cutoff = new Date(Date.now() - 60_000);
    const rows = await db.githubIssueTask.findMany({ where: { status: "running", startedAt: { lt: cutoff } } });
    let reaped = 0;
    for (const row of rows) {
      if (getActiveRun(row.sessionId)) continue;
      await db.githubIssueTask.update({
        where: { id: row.id },
        data: { status: "stopped", error: "The task never started or the server restarted — continue it in chat", finishedAt: new Date() },
      });
      reaped++;
    }
    return reaped;
  } catch {
    return 0;
  }
}

/* --------------------------- GitHub work log ---------------------------- */
/* Every github_* tool call of a chat is recorded in order — what was done,
 * which files were read and which were modified. The block is injected into
 * the model context on follow-up runs so the agent never repeats completed
 * work (the "it re-reads everything and re-plans from zero" failure), and the
 * chat shows it live as the "GitHub log" card. */

export interface WorkLogEntry {
  id: string;
  repo: string;
  kind: string;
  detail: string;
  path: string;
  branch: string;
  ok: boolean;
  createdAt: string;
}

const GH_READ_TOOLS = new Set([
  "github_list_repos", "github_list_files", "github_read_file", "github_read_files", "github_search_code",
  "github_list_commits", "github_get_commit", "github_compare", "github_list_prs",
  "github_pr_diff", "github_pr_checks", "github_ci_logs", "github_verify_pr",
  "github_guide", "github_list_issues", "github_repo_info",
]);

function workLogKind(tool: string): string {
  if (GH_READ_TOOLS.has(tool)) return "read";
  if (tool === "github_write_file" || tool === "github_commit_files" || tool === "github_edit_file" || tool === "github_delete_file") return "write";
  if (tool === "github_create_branch") return "branch";
  if (tool === "github_create_pr" || tool === "github_pr_comment" || tool === "github_close_pr") return "pr";
  if (tool === "github_merge_pr") return "merge";
  if (tool === "github_create_issue") return "issue";
  return "other";
}

/** Record one executed github_* call (called from the chat send route). */
export async function recordGithubWork(
  sessionId: string,
  tool: string,
  args: Record<string, unknown>,
  ok: boolean,
  summary: string
): Promise<void> {
  try {
    const repo =
      [args?.repo, args?.repository, args?.full_name]
        .map((v) => (typeof v === "string" ? v : ""))
        .find(Boolean) ?? "";
    // Multi-file reads carry the list in "paths" — keep every file visible.
    const pathList = Array.isArray(args?.paths)
      ? (args!.paths as unknown[]).filter((p): p is string => typeof p === "string").slice(0, 8)
      : [];
    const path = typeof args?.path === "string" ? args.path : pathList.join(", ");
    const branch = typeof args?.branch === "string" ? args.branch : "";
    const num = [args?.pr, args?.number, args?.issue]
      .map((v) => (typeof v === "number" ? `#${v}` : ""))
      .find(Boolean) ?? "";
    const query = typeof args?.query === "string" ? `"${args.query.slice(0, 60)}"` : "";
    const bits = [num, query, path, branch && `on ${branch}`].filter(Boolean).join(" ");
    const kind = workLogKind(tool);
    await db.githubWorkLog.create({
      data: {
        sessionId,
        repo: repo.slice(0, 140),
        kind,
        detail: `${tool.replace(/^github_/, "").replace(/_/g, " ")}${bits ? ` · ${bits}` : ""}${ok ? "" : ` · failed: ${summary.slice(0, 90)}`}`.slice(0, 240),
        path: path.slice(0, 240),
        branch: branch.slice(0, 140),
        ok,
      },
    });
  } catch {
    /* the log is bookkeeping — never disturb the run */
  }
}

/** The session's GitHub work log, newest last (what the card and the model
 *  context use). */
export async function githubWorkLog(sessionId: string, take = 80): Promise<WorkLogEntry[]> {
  const rows = await db.githubWorkLog.findMany({ where: { sessionId }, orderBy: { createdAt: "asc" }, take });
  return rows.map((r) => ({
    id: r.id,
    repo: r.repo,
    kind: r.kind,
    detail: r.detail,
    path: r.path,
    branch: r.branch,
    ok: r.ok,
    createdAt: r.createdAt.toISOString(),
  }));
}

/** Context block for the model: what this conversation already did on GitHub.
 *  Injected on follow-up runs (and Continue) so the agent builds on its own
 *  work instead of repeating it. */
export async function githubWorkLogContext(sessionId: string): Promise<string> {
  const entries = await githubWorkLog(sessionId, 80).catch(() => []);
  if (!entries.length) return "";
  const lines = entries.map(
    (e) => `- [${e.kind}]${e.ok ? "" : " FAILED"} ${e.repo || "?"}${e.detail ? ` · ${e.detail}` : ""}`
  );
  // Cap from the front (keep the newest work): ~80 lines / 6 KB.
  let text = lines.join("\n");
  if (text.length > 6000) text = "…(older steps trimmed)…\n" + lines.slice(-50).join("\n");
  return (
    `GITHUB WORK LOG — what was ALREADY done with the GitHub tools in this conversation (oldest first). Do NOT repeat completed steps: files listed as read are already known (re-read only when you need the CURRENT content after a change); branches/PRs listed already exist — never recreate THAT work, continue on the SAME branch and PR instead. A NEW task, however, gets a NEW branch and its own pull request.\n${text}`
  );
}

/* --------------------- pending GitHub files (recovery) -------------------- */
/* A github_commit_files / github_write_file call that FAILED left its drafted
 * file contents nowhere but the chat — until now. The send route parks every
 * failed write's {path, content} here; the manual-PR card can then turn them
 * into a real branch + commits + pull request ("the task wrote code but never
 * pushed it"). A successful write clears its paths (they landed for real). */

/** One drafted change of a push call: the FULL new content of a file, or a
 *  set of surgical edits to apply server-side (the heavy-repo workflow). */
export interface PushSpec {
  path: string;
  content?: string;
  edits?: FileEdit[];
}

/** Read the file specs out of a github_commit_files / github_write_file /
 *  github_edit_file argument object — tolerant of every spelling models use
 *  (files|changes, path|file|filename, content|text|code, edits|old+new). */
export function extractPushSpecs(args: Record<string, unknown>): PushSpec[] {
  const out: PushSpec[] = [];
  const pick = (o: Record<string, unknown>, keys: string[]) =>
    keys.map((k) => (typeof o[k] === "string" && (o[k] as string).length ? (o[k] as string) : "")).find(Boolean) ?? "";
  const pushSpec = (o: Record<string, unknown>) => {
    const path = pick(o, ["path", "file", "filename", "filepath"]);
    if (!path) return;
    const content = pick(o, ["content", "text", "code", "body", "new_content", "newContent"]);
    const edits = coerceEdits(o.edits, { old: o.old, new: o.new });
    if (content || edits.length) out.push({ path, ...(content ? { content } : {}), ...(edits.length ? { edits } : {}) });
  };
  const arr = args.files ?? args.changes;
  if (Array.isArray(arr)) for (const it of arr.slice(0, 16)) if (it && typeof it === "object") pushSpec(it as Record<string, unknown>);
  if (!out.length) pushSpec(args);
  return out;
}

/** Parse every COMPLETE top-level object inside the JSON array that follows
 *  `"key": [` in a (possibly cut-off) tool-call text. Stops at the first
 *  unbalanced object — the cut always happens at the end. */
function completeObjectsAfter(text: string, key: string): { objs: Record<string, unknown>[]; openCut: boolean } {
  const at = text.search(new RegExp(`"${key}"\\s*:\\s*\\[`));
  if (at < 0) return { objs: [], openCut: false };
  let i = text.indexOf("[", at) + 1;
  const out: Record<string, unknown>[] = [];
  let openCut = false;
  for (;;) {
    while (i < text.length && /[\s,]/.test(text[i])) i++;
    if (text[i] !== "{") break;
    const start = i;
    let depth = 0;
    let inStr = false;
    let closed = false;
    for (; i < text.length; i++) {
      const c = text[i];
      if (inStr) {
        if (c === "\\") i++;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === "{") depth++;
      else if (c === "}") {
        depth--;
        if (depth === 0) {
          closed = true;
          i++;
          break;
        }
      }
    }
    if (!closed) {
      openCut = true; // the text ends inside this object — the cut
      break;
    }
    try {
      out.push(JSON.parse(text.slice(start, i)) as Record<string, unknown>);
    } catch {
      break;
    }
  }
  return { objs: out, openCut };
}

/** A closed JSON string value for "key" in a cut-off text (unescaped). */
function closedString(text: string, key: string): string {
  const m = text.match(new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`));
  if (!m) return "";
  try {
    return JSON.parse(`"${m[1]}"`) as string;
  } catch {
    return "";
  }
}

/** A github push call CUT OFF mid-JSON by the output limit still carries
 *  complete file/edit entries before the cut. Lift them so the loop can land
 *  the finished part instead of asking for a full re-emit that gets cut at
 *  the same place again (the heavy-repo "nothing at all" failure: the model
 *  tried to write a big file, the call was truncated every time). */
export function salvageCutOffPush(
  text: string
): { name: string; args: Record<string, unknown>; complete: PushSpec[]; dropped: string } | null {
  const at = text.lastIndexOf("```tool");
  const body = at >= 0 ? text.slice(at) : text;
  const name = closedString(body, "name") || closedString(body, "tool");
  if (!/^github_(commit_files|edit_file|write_file)$/.test(name)) return null;
  const scalars: Record<string, unknown> = {};
  for (const k of ["repo", "branch", "message", "commit_message", "pr_title", "pr_body", "path", "file", "filename"]) {
    const v = closedString(body, k);
    if (v) scalars[k] = v;
  }
  const complete: PushSpec[] = [];
  let droppedHint = "";
  if (name === "github_commit_files") {
    const filesArr = completeObjectsAfter(body, "files");
    const changesArr = completeObjectsAfter(body, "changes");
    for (const o of [...filesArr.objs, ...changesArr.objs]) {
      const spec = extractPushSpecs({ files: [o] })[0];
      if (spec) complete.push(spec);
    }
    if (filesArr.openCut || changesArr.openCut) droppedHint = "a file entry was cut off";
  } else {
    const path = (scalars.path || scalars.file || scalars.filename) as string | undefined;
    if (path) {
      const editArr = completeObjectsAfter(body, "edits");
      const edits = coerceEdits(editArr.objs);
      const old = closedString(body, "old");
      const nw = closedString(body, "new");
      const content = closedString(body, "content") || closedString(body, "text") || closedString(body, "code");
      if (edits.length) complete.push({ path, edits });
      else if (old && nw) complete.push({ path, edits: [{ old, new: nw }] });
      else if (content) complete.push({ path, content });
      if (editArr.openCut) droppedHint = "an edit was cut off";
      if (!complete.length && /"(?:edits|content|old)"\s*:/.test(body)) droppedHint = droppedHint || "the edit/content was cut off";
    }
  }
  if (!complete.length) return null;
  const args: Record<string, unknown> = { ...scalars };
  if (name === "github_commit_files") {
    args.files = complete.map((s) => ({ path: s.path, ...(s.content !== undefined ? { content: s.content } : { edits: s.edits }) }));
  } else {
    const s = complete[0];
    args.path = s.path;
    if (s.content !== undefined) args.content = s.content;
    else args.edits = s.edits;
  }
  return { name, args, complete, dropped: droppedHint };
}

/** Park (or clear, on success) the drafted changes of a github write call. */
export async function recordPendingGithubFiles(
  sessionId: string,
  args: Record<string, unknown>,
  ok: boolean
): Promise<void> {
  try {
    const specs = extractPushSpecs(args);
    if (!specs.length) return;
    const repo = [args.repo, args.repository, args.full_name].map((v) => (typeof v === "string" ? v : "")).find(Boolean) ?? "";
    const message = [args.message, args.commit_message, args.msg].map((v) => (typeof v === "string" ? v : "")).find(Boolean) ?? "";
    if (ok) {
      // Landed on GitHub — no longer pending.
      await db.githubPendingFile.deleteMany({ where: { sessionId, path: { in: specs.map((f) => f.path) } } });
      return;
    }
    if (!repo) return; // no repo to recover onto
    for (const f of specs.slice(0, 16)) {
      if ((f.content ?? "").length > 100_000) continue; // don't park giant blobs
      const editsJson = f.edits?.length ? JSON.stringify(f.edits) : "";
      await db.githubPendingFile.upsert({
        where: { sessionId_path: { sessionId, path: f.path } },
        create: {
          sessionId, repo: repo.slice(0, 140), path: f.path.slice(0, 240),
          content: f.content ?? "", edits: editsJson, message: message.slice(0, 240), source: "tool",
        },
        update: { repo: repo.slice(0, 140), content: f.content ?? "", edits: editsJson, message: message.slice(0, 240), source: "tool" },
      });
    }
  } catch {
    /* pending files are a recovery nicety — never disturb the run */
  }
}

export interface PendingDraft {
  id: string;
  repo: string;
  path: string;
  content: string;
  edits: FileEdit[];
  message: string;
  source: string;
  createdAt: Date;
}

function parseEdits(json: string): FileEdit[] {
  try {
    const v = JSON.parse(json || "[]") as unknown;
    return Array.isArray(v) ? coerceEdits(v) : [];
  } catch {
    return [];
  }
}

/** The session's parked drafts (changes whose push never landed), oldest first. */
export async function pendingGithubFiles(sessionId: string): Promise<PendingDraft[]> {
  try {
    const rows = await db.githubPendingFile.findMany({ where: { sessionId }, orderBy: { createdAt: "asc" } });
    return rows.map((r) => ({
      id: r.id, repo: r.repo, path: r.path, content: r.content, edits: parseEdits(r.edits),
      message: r.message, source: r.source, createdAt: r.createdAt,
    }));
  } catch {
    return [];
  }
}

/* -------------------- drafts recovered from the chat ------------------- */
/* The weakest failure mode: the AI wrote the fixed code IN THE CHAT ("here
 * is the updated src/auth/login.ts: ``` … ```") and never called a write
 * tool — so no activity row and no parked draft existed and the manual-PR
 * button said "no GitHub work". The code is right there in the message;
 * these helpers lift file-path-labelled code blocks out of the AI's own
 * messages and park them as drafts, so the manual PR can still land them. */

const CODE_EXT_RE = /\.(tsx?|jsx?|mjs|cjs|py|rb|go|rs|java|kt|swift|c|h|cpp|hpp|cs|php|sh|bash|zsh|ps1|sql|html|css|scss|json|ya?ml|toml|ini|cfg|xml|svg|vue|svelte|dockerfile|makefile|gradle|properties|env|md|txt|lock)$/i;

/** File paths the AI labelled right before a fenced code block. */
export function chatDraftedFiles(texts: string[]): { path: string; content: string }[] {
  const out: { path: string; content: string }[] = [];
  const seen = new Set<string>();
  const fence = /```[a-zA-Z0-9+-]*[^\n]*\n([\s\S]*?)```/g;
  for (const text of texts) {
    let m: RegExpExecArray | null;
    while ((m = fence.exec(text))) {
      const code = m[1];
      if (code.trim().length < 20) continue;
      // Diffs, tool JSON and prose are not files.
      if (/^\s*(diff --git|\+\+\+ |@@ -)/.test(code) || /^\s*\{\s*"(?:name|tool|args|arguments)"\s*:/.test(code)) continue;
      const before = text.slice(Math.max(0, m.index - 260), m.index);
      let path = "";
      // A path comment on the first line of the block: "// src/x.ts", "# src/x.py".
      const headM = code.match(/^\s*(?:\/\/|#|<!--)[ \t]*([\w./-]+\.[a-z0-9]{1,8})[ \t]*(?:--?>)?[^\n]*\n/i);
      const head = headM?.[1] ?? "";
      if (head && CODE_EXT_RE.test(head)) path = head;
      const body = head ? code.slice(headM![0].length) : code;
      if (!path) {
        // The nearest path-like token before the fence (in backticks, quotes, bold, parens or bare).
        const tokens = [...before.matchAll(/([\w@./-]*[\w-]+(?:\/[\w.-]+)*\.[a-zA-Z0-9]{1,8})\b/g)].map((t) => t[1]).filter((p) => CODE_EXT_RE.test(p));
        if (tokens.length) path = tokens[tokens.length - 1];
      }
      if (!path) continue;
      path = path.replace(/^\.?\//, "");
      if (seen.has(path)) continue;
      seen.add(path);
      out.push({ path, content: body.replace(/\s+$/, "") + "\n" });
    }
  }
  return out;
}

/** Lift code blocks out of the AI's latest messages of a session and park
 *  them as drafts. Returns how many were parked. */
export async function parkChatDraftedFiles(sessionId: string, repoHint = ""): Promise<number> {
  try {
    if (!repoHint) {
      const last = await db.githubWorkLog.findFirst({ where: { sessionId, NOT: { repo: "" } }, orderBy: { createdAt: "desc" } });
      repoHint = last?.repo ?? "";
    }
    if (!repoHint) return 0;
    const repoRow = await db.githubRepo.findFirst({ where: { fullName: repoHint } });
    if (!repoRow) return 0;
    const msgs = await db.message.findMany({
      where: { sessionId, role: "assistant" },
      orderBy: { createdAt: "desc" },
      take: 6,
      select: { content: true },
    });
    const drafts = chatDraftedFiles(msgs.map((m) => m.content));
    for (const d of drafts.slice(0, 16)) {
      if (d.content.length > 100_000) continue;
      await db.githubPendingFile.upsert({
        where: { sessionId_path: { sessionId, path: d.path } },
        create: { sessionId, repo: repoRow.fullName, path: d.path, content: d.content, message: `restore ${d.path} (drafted in chat)`, source: "chat" },
        update: { repo: repoRow.fullName, content: d.content, message: `restore ${d.path} (drafted in chat)`, source: "chat" },
      });
    }
    return drafts.length;
  } catch {
    return 0;
  }
}

/* ----------------------- manual PR for unfinished work ------------------- */
/* When a GitHub task ends WITHOUT the pull request it was supposed to open,
 * the chat offers to create it manually from whatever was committed — and a
 * log message lands in the conversation so the AI knows the PR exists, that
 * it is INCOMPLETE, and what was done so far. */

export interface ManualPrAnalysis {
  available: boolean;
  reason: string;
  /** commits = recover from the work branch; pending = nothing ever landed on
   *  GitHub, but the session parks drafted file contents — create branch +
   *  commits + PR from THOSE. */
  mode?: "commits" | "pending";
  /** the drafts were lifted from the AI's chat code blocks (nothing was
   *  ever sent to a write tool). */
  fromChat?: boolean;
  repo?: { id: string; fullName: string; defaultBranch: string; htmlUrl: string };
  branch?: string;
  files?: string[];
  commits?: string[];
  aheadBy?: number;
  existingPr?: { number: number; url: string };
}

interface ActivityLike {
  kind: string;
  title: string;
  detail: string;
  refUrl: string;
  payload: string;
  repoId: string;
  createdAt: Date;
}

function parsePayload<T = Record<string, unknown>>(payload: string): T {
  try {
    return JSON.parse(payload) as T;
  } catch {
    return {} as T;
  }
}

/** What did this session commit, on which branch — and is a manual PR possible? */
export async function analyzeManualPr(sessionId: string): Promise<ManualPrAnalysis> {
  const rows = (await db.githubActivity.findMany({
    where: { sessionId },
    orderBy: { createdAt: "asc" },
  })) as ActivityLike[];
  if (!rows.length) {
    // No SUCCESSFUL GitHub action — but drafted files may still be parked
    // (a failed push parks its contents), or sit in the AI's chat messages
    // ("here is the fixed file: …" without any tool call). Both are
    // recoverable — pendingAnalysis looks for them.
    const pending = await pendingAnalysis(sessionId);
    if (pending.available) return pending;
    return { available: false, reason: "No GitHub work in this conversation yet." };
  }

  // A PR this session already produced → the flow completed; nothing to add.
  const prRow = [...rows].reverse().find((r) => r.kind === "pull_request");
  if (prRow) {
    const p = parsePayload<{ number?: number }>(prRow.payload);
    return {
      available: false,
      reason: "A pull request was already opened.",
      existingPr: { number: p.number ?? 0, url: prRow.refUrl },
    };
  }

  // Branches with commits, newest activity first. Commits carry payload.branch;
  // bare branch rows carry the name in refUrl (…/tree/<branch>).
  const branchFiles = new Map<string, Set<string>>();
  const branchCommits = new Map<string, string[]>();
  const repoOfBranch = new Map<string, string>();
  for (const r of rows) {
    if (r.kind === "commit") {
      const p = parsePayload<{ branch?: string; files?: string[] }>(r.payload);
      const branch = (p.branch || "").trim() || (r.refUrl.match(/\/tree\/(.+)$/)?.[1] ?? "");
      if (!branch) continue;
      if (!branchFiles.has(branch)) branchFiles.set(branch, new Set());
      for (const f of p.files ?? []) branchFiles.get(branch)!.add(f);
      branchCommits.set(branch, [...(branchCommits.get(branch) ?? []), r.title]);
      repoOfBranch.set(branch, r.repoId);
    } else if (r.kind === "branch") {
      const branch = r.refUrl.match(/\/tree\/(.+)$/)?.[1] ?? "";
      if (branch && !repoOfBranch.has(branch)) {
        repoOfBranch.set(branch, r.repoId);
        branchFiles.set(branch, branchFiles.get(branch) ?? new Set());
      }
    }
  }
  if (!branchFiles.size) return pendingAnalysis(sessionId);

  const account = await getGithubAccount();
  if (!account) return { available: false, reason: "No GitHub account connected." };

  // Prefer the newest branch that is NOT a default branch and actually has files.
  const candidates = [...branchFiles.keys()].reverse();
  let skipReason = "";
  for (const branch of candidates) {
    const repo = await db.githubRepo.findUnique({ where: { id: repoOfBranch.get(branch) ?? "" } });
    if (!repo) continue;
    if (branch === repo.defaultBranch) continue;
    // Already has an open PR? Then the work is visible — offer the link, not a duplicate.
    try {
      const open = await listPulls(repo.fullName, account.token, "open");
      const match = open.find((pr) => pr.head?.ref === branch);
      if (match) {
        return {
          available: false,
          reason: `Branch ${branch} already has an open pull request.`,
          existingPr: { number: match.number, url: match.html_url },
          repo: { id: repo.id, fullName: repo.fullName, defaultBranch: repo.defaultBranch, htmlUrl: repo.htmlUrl },
          branch,
        };
      }
    } catch {
      /* offline — still allow creating the PR */
    }
    // REALITY CHECK — the activity log says commits exist, but GitHub is the
    // source of truth: a branch deleted after a merge, or one with no changes
    // ahead of the default branch, makes PR creation fail with a bare
    // "Validation Failed". Only offer branches that verifiably carry work.
    try {
      const cmp = await compareRefs(repo.fullName, account.token, repo.defaultBranch, branch);
      if (cmp.aheadBy <= 0) {
        skipReason = `"${branch}" has no changes ahead of ${repo.defaultBranch} on GitHub anymore (the work may already be merged)`;
        continue;
      }
      return {
        available: true,
        reason: "",
        repo: { id: repo.id, fullName: repo.fullName, defaultBranch: repo.defaultBranch, htmlUrl: repo.htmlUrl },
        branch,
        files: [...(branchFiles.get(branch) ?? [])],
        commits: branchCommits.get(branch) ?? [],
        aheadBy: cmp.aheadBy,
      };
    } catch (err) {
      if (err instanceof GithubError && err.status >= 400 && err.status < 500) {
        // 404/422 — the branch (or the base) genuinely does not exist anymore.
        skipReason = `"${branch}" no longer exists on GitHub (it may have been merged and deleted)`;
        continue;
      }
      // Network / GitHub trouble: stay optimistic, createPull will report.
      return {
        available: true,
        reason: "",
        repo: { id: repo.id, fullName: repo.fullName, defaultBranch: repo.defaultBranch, htmlUrl: repo.htmlUrl },
        branch,
        files: [...(branchFiles.get(branch) ?? [])],
        commits: branchCommits.get(branch) ?? [],
      };
    }
  }
  return (
    skipReason
      ? { available: false, reason: skipReason }
      : // The only committed branch is the default branch (or none verified) —
        // drafted-but-never-pushed files may still be recoverable.
        await pendingAnalysis(sessionId)
  );
}

/** Nothing landed on GitHub — but the session may still park DRAFTED changes
 *  (failed pushes, cut-off calls), or the code may sit in the AI's own chat
 *  messages. Both become a branch + PR. */
async function pendingAnalysis(sessionId: string): Promise<ManualPrAnalysis> {
  let pending = await pendingGithubFiles(sessionId);
  if (!pending.length) {
    // Last resort: lift path-labelled code blocks out of the AI's messages.
    await parkChatDraftedFiles(sessionId);
    pending = await pendingGithubFiles(sessionId);
  }
  const fromChat = pending.some((p) => p.source === "chat");
  if (!pending.length) {
    return {
      available: false,
      reason:
        "Nothing was committed or drafted — the AI only planned or explained, so there is no code to push. Ask it to push the change with github_edit_file / github_commit_files.",
    };
  }
  const repoName = pending[pending.length - 1].repo;
  const repo = await db.githubRepo.findFirst({ where: { fullName: repoName } });
  if (!repo) {
    return { available: false, reason: `Repository "${repoName}" is not connected — connect it in the GitHub tab first.` };
  }
  return {
    available: true,
    mode: "pending",
    reason: "",
    fromChat,
    repo: { id: repo.id, fullName: repo.fullName, defaultBranch: repo.defaultBranch, htmlUrl: repo.htmlUrl },
    files: pending.map((p) => p.path),
  };
}

/** Create the manual PR + the chat log message the AI will see on its next
 *  turn (the PR is incomplete; here is exactly what was done so far). */
export async function createManualPr(sessionId: string): Promise<{ pr: { number: number; url: string }; logMessage: string; branch: string; repo: string; messageId: string; alreadyExisted: boolean }> {
  const analysis = await analyzeManualPr(sessionId);
  if (!analysis.available || !analysis.repo) {
    throw new GithubError(analysis.reason || "No pull request can be created from this task's work.", 400);
  }
  if (analysis.mode === "pending") return createPendingPr(sessionId);
  if (!analysis.branch) {
    throw new GithubError(analysis.reason || "No pull request can be created from this task's work.", 400);
  }
  const account = await getGithubAccount();
  if (!account) throw new GithubError("No GitHub account connected.", 400);
  const repo = await db.githubRepo.findUnique({ where: { id: analysis.repo!.id } });
  if (!repo) throw new GithubError("Repository not found.", 404);

  // FINAL REALITY CHECK — the analysis ran seconds ago, but the branch may
  // have been merged or deleted in between. Fail with a clear, actionable
  // reason instead of GitHub's bare "Validation Failed".
  try {
    const cmp = await compareRefs(repo.fullName, account.token, analysis.repo.defaultBranch, analysis.branch);
    if (cmp.aheadBy <= 0) {
      throw new GithubError(
        `Branch "${analysis.branch}" no longer has changes ahead of ${analysis.repo.defaultBranch} on GitHub — the work may already be merged. Ask Miraje in chat to continue the task instead.`,
        400
      );
    }
  } catch (err) {
    if (err instanceof GithubError && err.status === 400) throw err;
    if (err instanceof GithubError && (err.status === 404 || err.status === 422)) {
      throw new GithubError(
        `Branch "${analysis.branch}" (or base "${analysis.repo.defaultBranch}") no longer exists on GitHub — it may have been merged and its branch deleted. Nothing to turn into a pull request.`,
        400
      );
    }
    /* network/5xx — attempt the creation; createPull reports if it fails */
  }

  const work = await githubWorkLog(sessionId, 60).catch(() => []);
  const reads = work.filter((w) => w.kind === "read" && w.path).map((w) => w.path);
  // Remaining steps from the last run's to-do list (unchecked ones), if any.
  let remainingNote = "";
  try {
    const lastRun = await db.agentRun.findFirst({ where: { sessionId }, orderBy: { createdAt: "desc" } });
    const steps = JSON.parse(lastRun?.steps || "[]") as { label?: string; kind?: string; status?: string }[];
    const open = steps.filter((s) => s.kind === "todo" && s.status !== "done").map((s) => s.label).filter(Boolean);
    if (open.length) remainingNote = `\n\nSteps that were still open when the task ended:\n${open.map((s) => `- ${s}`).join("\n")}`;
  } catch {
    /* steps are decoration */
  }

  const filesList = analysis.files ?? [];
  const commitsList = analysis.commits ?? [];
  const title = `WIP: ${commitsList[0] ?? "Manual pull request"} (manual — task incomplete)`.slice(0, 90);
  const body = (
    `This pull request was created **manually from the Miraje workspace**: the automated task ended before it could open a pull request, and the user asked for one with the work done so far.\n\n` +
    `**This PR is incomplete.**\n\n` +
    `## What was done so far\n` +
    `${commitsList.length ? commitsList.map((c) => `- commit: ${c}`).join("\n") + "\n" : ""}` +
    `${filesList.length ? `- files modified: ${filesList.join(", ")}` : ""}\n` +
    `${reads.length ? `- files read: ${[...new Set(reads)].join(", ")}` : ""}${remainingNote}`
  ).slice(0, 6000);

  let pr: GhPull;
  let alreadyExisted = false;
  try {
    pr = await createPull({
      fullName: repo.fullName,
      token: account.token,
      head: analysis.branch,
      base: analysis.repo.defaultBranch,
      title,
      body,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Someone (or a parallel run) opened the PR between the analysis and
    // this call — GitHub 422s. Adopt the existing PR instead of failing.
    if (/already exists/i.test(msg)) {
      const open = await listPulls(repo.fullName, account.token, "open").catch(() => []);
      const match = open.find((x) => x.head?.ref === analysis.branch);
      if (!match) throw err;
      pr = match;
      alreadyExisted = true;
    } else if (/no commits between|head sha/i.test(msg)) {
      throw new GithubError(
        `GitHub refused the pull request: "${analysis.branch}" has no changes ahead of ${analysis.repo.defaultBranch} (its commits may already be merged). Continue the task in chat instead.`,
        400
      );
    } else {
      throw err;
    }
  }
  const prUrl = pr.html_url;

  // The PR shows up in the repo's AI activity, attributed to this chat.
  setGithubChatContext(sessionId);
  await recordActivity({
    repoId: repo.id,
    kind: "pull_request",
    title: `${alreadyExisted ? "Linked existing" : "Manual"} PR #${pr.number}: ${commitsList[0] ?? "task work"}`,
    detail: `${analysis.branch} → ${analysis.repo.defaultBranch} (${alreadyExisted ? "already existed — linked" : "created manually"}, task incomplete)`,
    refUrl: prUrl,
    payload: { number: pr.number, head: analysis.branch, base: analysis.repo.defaultBranch, manual: true, alreadyExisted },
  });
  await db.githubWorkLog.create({
    data: {
      sessionId,
      repo: repo.fullName,
      kind: "pr",
      detail: `manual pr · #${pr.number} ${analysis.branch} → ${analysis.repo.defaultBranch} (${alreadyExisted ? "already existed — linked" : "task incomplete"})`,
      branch: analysis.branch,
      ok: true,
    },
  }).catch(() => {});

  const logMessage = (
    (alreadyExisted
      ? `[GITHUB LOG] The user linked this task's branch to an ALREADY-OPEN pull request on GitHub (it was created outside this task).\n`
      : `[GITHUB LOG] A pull request was created MANUALLY by the user because the previous task did not finish.\n`) +
    `Repository: ${repo.fullName} — PR #${pr.number}: ${prUrl}\n` +
    `Branch: ${analysis.branch} → ${analysis.repo.defaultBranch}\n\n` +
    `What was done so far:\n` +
    `${commitsList.length ? commitsList.map((c) => `- committed: ${c}`).join("\n") + "\n" : ""}` +
    `${filesList.length ? `- files modified: ${filesList.join(", ")}\n` : ""}` +
    `${reads.length ? `- files already read: ${[...new Set(reads)].join(", ")}\n` : ""}` +
    `${remainingNote.trim() ? remainingNote.trim() + "\n" : ""}\n` +
    `The task is NOT complete — do not treat it as done. When continuing this work: verify the PR's current state first (github_verify_pr / github_list_prs), then complete the remaining steps by committing to the same branch "${analysis.branch}" (the pull request updates automatically). Do not re-read the files listed above and do not create a new branch.`
  ).slice(0, 8000);
  const msg = await db.message.create({
    data: { sessionId, role: "assistant", content: logMessage, model: "" },
  });

  // An "Assign to Miraje" issue task on this chat gets its PR link too.
  await finishIssueTasksForSession(sessionId, "done").catch(() => {});

  return { pr: { number: pr.number, url: prUrl }, logMessage, branch: analysis.branch, repo: repo.fullName, messageId: msg.id, alreadyExisted };
}

/** Manual-PR recovery, PENDING mode: the task DRAFTED files (their pushes
 *  failed or never happened — e.g. the model tried to write the default
 *  branch, or its commit call was refused). Create the branch + one commit
 *  per drafted file + the pull request from those parked contents, then the
 *  standard [GITHUB LOG] message so the AI can continue the task on that
 *  branch. This is the "the manual button never appeared" case fixed: the
 *  card now appears whenever ANY recoverable work exists. */
async function createPendingPr(
  sessionId: string
): Promise<{ pr: { number: number; url: string }; logMessage: string; branch: string; repo: string; messageId: string; alreadyExisted: boolean }> {
  const analysis = await analyzeManualPr(sessionId);
  if (!analysis.available || analysis.mode !== "pending" || !analysis.repo) {
    throw new GithubError(analysis.reason || "No drafted files to recover.", 400);
  }
  const account = await getGithubAccount();
  if (!account) throw new GithubError("No GitHub account connected.", 400);
  const repo = await db.githubRepo.findUnique({ where: { id: analysis.repo.id } });
  if (!repo) throw new GithubError("Repository not found.", 404);

  const pending = await pendingGithubFiles(sessionId);
  if (!pending.length) throw new GithubError("The drafted files were already pushed — nothing to recover.", 400);

  // Fresh recovery branch from the default branch (name mirrors the manual
  // commits flow so the AI recognizes it as "this task's work branch").
  const branch = `miraje/manual-${new Date().toISOString().slice(2, 10).replace(/-/g, "")}`;
  try {
    await createBranch(repo.fullName, account.token, branch, repo.defaultBranch);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/already exists/i.test(msg)) throw err;
  }
  setGithubChatContext(sessionId);
  await recordActivity({
    repoId: repo.id,
    kind: "branch",
    title: `Created recovery branch ${branch} from ${repo.defaultBranch}`,
    refUrl: `${repo.htmlUrl}/tree/${branch}`,
  });

  const shas: string[] = [];
  const failed: { path: string; error: string }[] = [];
  const landed: typeof pending = [];
  for (const f of pending) {
    try {
      let content = f.content;
      if (!content && f.edits?.length) {
        // A drafted EDIT (heavy-repo workflow): apply it to the file as it is
        // on the default branch — the recovery branch was just cut from it.
        const cur = await readFileFull(repo.fullName, account.token, f.path, repo.defaultBranch);
        content = applyEdits(cur.content, f.edits).content;
      }
      if (!content) throw new GithubError("no content or edits", 400);
      const res = await writeFile({
        fullName: repo.fullName,
        token: account.token,
        path: f.path,
        content,
        message: f.message || `restore drafted change: ${f.path}`,
        branch,
      });
      shas.push(res.commitSha.slice(0, 7));
      landed.push(f);
    } catch (err) {
      failed.push({ path: f.path, error: err instanceof Error ? err.message.split("\n")[0].slice(0, 160) : String(err) });
    }
  }
  if (!landed.length) {
    throw new GithubError(
      `None of the ${pending.length} drafted change(s) could be applied: ${failed.map((f) => `${f.path}: ${f.error}`).join("; ")}. Continue the task in chat instead.`,
      400
    );
  }
  await recordActivity({
    repoId: repo.id,
    kind: "commit",
    title: `Restored ${landed.length} drafted change(s)`,
    detail: `${landed.map((f) => f.path).join(", ")} on ${branch}`,
    refUrl: `${repo.htmlUrl}/tree/${branch}`,
    payload: { branch, files: landed.map((f) => f.path), shas, manual: true },
  });
  await db.githubWorkLog.create({
    data: {
      sessionId,
      repo: repo.fullName,
      kind: "write",
      detail: `manual recovery · committed ${landed.map((f) => f.path).join(", ")} on ${branch}`,
      branch,
      ok: true,
    },
  }).catch(() => {});

  const reads = (await githubWorkLog(sessionId, 60).catch(() => []))
    .filter((w) => w.kind === "read" && w.path)
    .map((w) => w.path);
  const fromChat = landed.some((p) => p.source === "chat");
  const title = `WIP: recover ${landed.length} drafted change(s) (manual — task incomplete)`.slice(0, 90);
  const body = (
    `This pull request was created **manually from the Miraje workspace**: the automated task ${fromChat ? "wrote the code in the chat but never pushed it" : "wrote the files below but its pushes never reached GitHub"}, so the user asked for a pull request with the drafted work.\n\n` +
    `**This PR is incomplete.**\n\n` +
    `## Changes restored from the task's drafts\n${landed.map((f) => `- ${f.path}${f.edits?.length ? " (edits applied)" : ""}`).join("\n")}\n` +
    (failed.length ? `\nDrafts that could NOT be applied (the AI must redo them):\n${failed.map((f) => `- ${f.path}: ${f.error}`).join("\n")}\n` : "") +
    `${reads.length ? `\nFiles the task had already read: ${[...new Set(reads)].join(", ")}\n` : ""}`
  ).slice(0, 6000);

  let pr: GhPull;
  try {
    pr = await createPull({ fullName: repo.fullName, token: account.token, head: branch, base: repo.defaultBranch, title, body });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/already exists/i.test(msg)) {
      const open = await listPulls(repo.fullName, account.token, "open").catch(() => []);
      const match = open.find((x) => x.head?.ref === branch);
      if (!match) throw err;
      pr = match;
    } else if (/no commits between|head sha/i.test(msg)) {
      throw new GithubError(
        `GitHub refused the pull request: "${branch}" has no changes ahead of ${repo.defaultBranch}. Continue the task in chat instead.`,
        400
      );
    } else {
      throw err;
    }
  }
  await recordActivity({
    repoId: repo.id,
    kind: "pull_request",
    title: `Manual PR #${pr.number}: ${title}`,
    detail: `${branch} → ${repo.defaultBranch} (recovered from drafted files, task incomplete)`,
    refUrl: pr.html_url,
    payload: { number: pr.number, head: branch, base: repo.defaultBranch, manual: true, fromDrafts: true },
  });
  await db.githubWorkLog.create({
    data: {
      sessionId,
      repo: repo.fullName,
      kind: "pr",
      detail: `manual pr · #${pr.number} ${branch} → ${repo.defaultBranch} (from drafted files, task incomplete)`,
      branch,
      ok: true,
    },
  }).catch(() => {});

  // The landed drafts are real commits now — clear the pending copies that
  // made it (a failed edit draft stays parked for a retry).
  await db.githubPendingFile.deleteMany({ where: { sessionId, path: { in: landed.map((f) => f.path) } } }).catch(() => {});

  const logMessage = (
    `[GITHUB LOG] A pull request was created MANUALLY by the user because the previous task did not finish. ` +
    (fromChat
      ? `The AI had written the code IN THE CHAT but never pushed it, so Miraje committed those drafted blocks itself.\n`
      : `Its pushes had NEVER reached GitHub, so Miraje committed the DRAFTED files itself.\n`) +
    `Repository: ${repo.fullName} — PR #${pr.number}: ${pr.html_url}\n` +
    `Branch: ${branch} → ${repo.defaultBranch}\n\n` +
    `What was recovered:\n${landed.map((f, i) => `- ${f.path} (${f.edits?.length ? "edits applied" : "drafted"}, committed as ${shas[i] ?? "?"})`).join("\n")}\n` +
    (failed.length ? `Drafts that could NOT be applied (redo them with github_edit_file):\n${failed.map((f) => `- ${f.path}: ${f.error}`).join("\n")}\n` : "") +
    `${reads.length ? `Files already read earlier: ${[...new Set(reads)].join(", ")}\n` : ""}\n` +
    `The task is NOT complete — do not treat it as done. When continuing this work: verify the PR's current state first (github_verify_pr), then complete the remaining steps by committing to the same branch "${branch}" (the pull request updates automatically). Do not re-read the files listed above and do not create a new branch.`
  ).slice(0, 8000);
  const msg = await db.message.create({
    data: { sessionId, role: "assistant", content: logMessage, model: "" },
  });
  await finishIssueTasksForSession(sessionId, "done").catch(() => {});
  return { pr: { number: pr.number, url: pr.html_url }, logMessage, branch, repo: repo.fullName, messageId: msg.id, alreadyExisted: false };
}
