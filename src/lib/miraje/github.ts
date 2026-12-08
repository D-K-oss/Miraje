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
  return Boolean(await getGithubAccount());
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

/** Render the cached map as a compact system-prompt block: files grouped by
 *  directory with sizes. Capped at ~7 kB — enough for the agent to pick
 *  exact paths, small enough to leave room for the actual work. */
export function renderRepoMap(map: RepoMap, maxBytes = 7000): string {
  const groups = new Map<string, RepoMapFile[]>();
  for (const f of map.files) {
    const dir = f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/")) : "";
    if (!groups.has(dir)) groups.set(dir, []);
    groups.get(dir)!.push(f);
  }
  const dirs = [...groups.keys()].sort((a, b) => (a === "" ? -1 : b === "" ? 1 : a.localeCompare(b)));
  const lines: string[] = [];
  let truncatedRender = false;
  for (const d of dirs) {
    if (lines.join("\n").length > maxBytes) {
      truncatedRender = true;
      break;
    }
    const label = d ? `${d}/` : "/";
    lines.push(`${label} — ${groups.get(d)!.map((f) => `${f.path} (${formatSize(f.size)})`).join(", ")}`);
  }
  const age = map.updatedAt ? `cached ${new Date(map.updatedAt).toISOString().slice(0, 16).replace("T", " ")}Z` : "cached";
  return (
    `REPO MAP — ${map.fullName} @ ${map.defaultBranch} (${map.files.length} files, ${age}${map.truncated ? ", very large repo — list truncated by GitHub" : ""})\n` +
    `This is the FULL file list of the default branch — it REPLACES listing/searching: pick the exact paths you need and read them directly (several at once with github_read_files). Files already read/modified in this conversation are listed in the GITHUB WORK LOG — do not re-read them.\n` +
    lines.join("\n") +
    (truncatedRender ? `\n(render capped — the cached map has ${map.files.length} files; github_list_files on a directory shows the rest)` : "")
  );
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
  if (!repo) return null;
  return { id: repo.id, mapUpdatedAt: repo.mapUpdatedAt, mapFiles: repo.mapFiles };
}

/** System-prompt block with the cached repo map for a GitHub-ish run.
 *  Empty string when there is nothing cached yet (the first github_* tool
 *  call triggers a background build, so the NEXT run has it). */
export async function repoMapContext(sessionId: string, lastUserContent = ""): Promise<string> {
  try {
    const target = await sessionRepo(sessionId, lastUserContent);
    if (!target) return "";
    // Map too old (the default branch moved since) — refresh in the
    // background but still serve the cached one this run: it beats nothing.
    maybeBuildRepoMap(target);
    const map = await getRepoMap(target.id);
    if (!map || !map.files.length) return "";
    return renderRepoMap(map);
  } catch {
    return "";
  }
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

export async function readFile(
  fullName: string,
  token: string,
  path: string,
  branch: string,
  maxBytes = 120_000
): Promise<{ content: string; size: number; truncated: boolean; htmlUrl: string }> {
  const clean = path.replace(/^\/+/, "");
  const f = await gh<{ content?: string; encoding?: string; size: number; html_url: string }>(
    token,
    `/repos/${fullName}/contents/${clean.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(branch)}`
  );
  if (typeof f.content !== "string") throw new GithubError(`"${clean}" is not a readable file`, 400);
  const text = f.encoding === "base64" ? Buffer.from(f.content, "base64").toString("utf8") : f.content;
  const truncated = text.length > maxBytes;
  return { content: text.slice(0, maxBytes), size: f.size, truncated, htmlUrl: f.html_url };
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
    `1. Understand the request and locate the relevant code (github_list_files, github_read_file, github_search_code). Read enough of the surrounding code to match its style and conventions.\n` +
    `2. COMMIT LIVE on branch "miraje/issue-${input.number}" (Claude-Code-style): push each file THE MOMENT its final content is ready — several github_commit_files calls on that same branch. The FIRST push must include a "pr_title" (short, starting with "Fix #${input.number}: " or "Add #${input.number}: ") and a "pr_body" that summarizes the change and ends with "Closes #${input.number}" — that opens the pull request immediately; every later push to the branch lands in it automatically, so the user watches the work grow on GitHub in real time. Never hold finished code back for one big final push, and never write a finished file only in chat.\n` +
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
  "github_list_repos", "github_list_files", "github_read_file", "github_search_code",
  "github_list_commits", "github_get_commit", "github_compare", "github_list_prs",
  "github_pr_diff", "github_pr_checks", "github_ci_logs", "github_verify_pr",
  "github_guide", "github_list_issues", "github_repo_info",
]);

function workLogKind(tool: string): string {
  if (GH_READ_TOOLS.has(tool)) return "read";
  if (tool === "github_write_file" || tool === "github_commit_files" || tool === "github_delete_file") return "write";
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

/** Park (or clear, on success) the file contents of a github write call. */
export async function recordPendingGithubFiles(
  sessionId: string,
  args: Record<string, unknown>,
  ok: boolean
): Promise<void> {
  try {
    const files: { path: string; content: string }[] = [];
    const arr = args.files ?? args.changes;
    if (Array.isArray(arr)) {
      for (const it of arr.slice(0, 16)) {
        if (!it || typeof it !== "object") continue;
        const p = (it as Record<string, unknown>);
        const path = [p.path, p.file, p.filename].map((v) => (typeof v === "string" ? v : "")).find(Boolean);
        const content = [p.content, p.text, p.code, p.body].map((v) => (typeof v === "string" ? v : "")).find(Boolean);
        if (path && content) files.push({ path, content });
      }
    }
    const singlePath = [args.path, args.file, args.filename].map((v) => (typeof v === "string" ? v : "")).find(Boolean) ?? "";
    const singleContent = [args.content, args.text, args.code].map((v) => (typeof v === "string" ? v : "")).find(Boolean) ?? "";
    if (!files.length && singlePath && singleContent) files.push({ path: singlePath, content: singleContent });
    if (!files.length) return;
    const repo =
      [args.repo, args.repository, args.full_name].map((v) => (typeof v === "string" ? v : "")).find(Boolean) ?? "";
    const message = [args.message, args.commit_message, args.msg].map((v) => (typeof v === "string" ? v : "")).find(Boolean) ?? "";
    if (ok) {
      // Landed on GitHub — no longer pending.
      await db.githubPendingFile.deleteMany({ where: { sessionId, path: { in: files.map((f) => f.path) } } });
      return;
    }
    if (!repo) return; // no repo to recover onto
    for (const f of files.slice(0, 16)) {
      if (f.content.length > 100_000) continue; // don't park giant blobs
      await db.githubPendingFile.upsert({
        where: { sessionId_path: { sessionId, path: f.path } },
        create: { sessionId, repo: repo.slice(0, 140), path: f.path.slice(0, 240), content: f.content, message: message.slice(0, 240) },
        update: { repo: repo.slice(0, 140), content: f.content, message: message.slice(0, 240) },
      });
    }
  } catch {
    /* pending files are a recovery nicety — never disturb the run */
  }
}

/** The session's parked drafts (files whose push never landed), oldest first. */
export async function pendingGithubFiles(sessionId: string): Promise<
  { id: string; repo: string; path: string; content: string; message: string; createdAt: Date }[]
> {
  try {
    return await db.githubPendingFile.findMany({ where: { sessionId }, orderBy: { createdAt: "asc" } });
  } catch {
    return [];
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
    // (a failed push parks its contents). Those are recoverable too.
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

/** Nothing landed on GitHub — but the session may still park DRAFTED file
 *  contents (failed pushes). Those can become a branch + PR too. */
async function pendingAnalysis(sessionId: string): Promise<ManualPrAnalysis> {
  const pending = await pendingGithubFiles(sessionId);
  if (!pending.length) {
    return { available: false, reason: "Nothing was committed or drafted — no work to turn into a pull request." };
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
  for (const f of pending) {
    const res = await writeFile({
      fullName: repo.fullName,
      token: account.token,
      path: f.path,
      content: f.content,
      message: f.message || `restore drafted change: ${f.path}`,
      branch,
    });
    shas.push(res.commitSha.slice(0, 7));
  }
  await recordActivity({
    repoId: repo.id,
    kind: "commit",
    title: `Restored ${pending.length} drafted file(s)`,
    detail: `${pending.map((f) => f.path).join(", ")} on ${branch}`,
    refUrl: `${repo.htmlUrl}/tree/${branch}`,
    payload: { branch, files: pending.map((f) => f.path), shas, manual: true },
  });
  await db.githubWorkLog.create({
    data: {
      sessionId,
      repo: repo.fullName,
      kind: "write",
      detail: `manual recovery · committed ${pending.map((f) => f.path).join(", ")} on ${branch}`,
      branch,
      ok: true,
    },
  }).catch(() => {});

  const reads = (await githubWorkLog(sessionId, 60).catch(() => []))
    .filter((w) => w.kind === "read" && w.path)
    .map((w) => w.path);
  const title = `WIP: recover ${pending.length} drafted file(s) (manual — task incomplete)`.slice(0, 90);
  const body = (
    `This pull request was created **manually from the Miraje workspace**: the automated task wrote the files below but its pushes never reached GitHub, so the user asked for a pull request with the drafted work.\n\n` +
    `**This PR is incomplete.**\n\n` +
    `## Files restored from the task's drafts\n${pending.map((f) => `- ${f.path}`).join("\n")}\n` +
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

  // The drafts are real commits now — clear the pending copies.
  await db.githubPendingFile.deleteMany({ where: { sessionId } }).catch(() => {});

  const logMessage = (
    `[GITHUB LOG] A pull request was created MANUALLY by the user because the previous task did not finish. ` +
    `Its pushes had NEVER reached GitHub, so Miraje committed the DRAFTED files itself.\n` +
    `Repository: ${repo.fullName} — PR #${pr.number}: ${pr.html_url}\n` +
    `Branch: ${branch} → ${repo.defaultBranch}\n\n` +
    `What was recovered:\n${pending.map((f) => `- ${f.path} (drafted in chat, committed as ${shas[pending.indexOf(f)] ?? "?"})`).join("\n")}\n` +
    `${reads.length ? `Files already read earlier: ${[...new Set(reads)].join(", ")}\n` : ""}\n` +
    `The task is NOT complete — do not treat it as done. When continuing this work: verify the PR's current state first (github_verify_pr), then complete the remaining steps by committing to the same branch "${branch}" (the pull request updates automatically). Do not re-read the files listed above and do not create a new branch.`
  ).slice(0, 8000);
  const msg = await db.message.create({
    data: { sessionId, role: "assistant", content: logMessage, model: "" },
  });
  await finishIssueTasksForSession(sessionId, "done").catch(() => {});
  return { pr: { number: pr.number, url: pr.html_url }, logMessage, branch, repo: repo.fullName, messageId: msg.id, alreadyExisted: false };
}
