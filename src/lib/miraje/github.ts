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
    throw new GithubError(msg, res.status);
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
  if (byFull) return { account, repo: byFull };
  const byName = all.filter((r) => r.name.toLowerCase() === key);
  if (byName.length === 1) return { account, repo: byName[0] };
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
    `2. Implement the change with github_commit_files — it creates the branch (use "miraje/issue-${input.number}" as the branch name), commits every file and opens the pull request in one call. Give the PR a short, descriptive pr_title starting with "Fix #${input.number}: " or "Add #${input.number}: " and a pr_body that summarizes what changed and why, ending with "Closes #${input.number}".\n` +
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
