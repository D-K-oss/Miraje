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

const API = "https://api.github.com";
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

export async function resolveRepo(nameOrFullName: string) {
  const account = await getGithubAccount();
  if (!account) throw new GithubError("No GitHub account connected — ask the user to connect one in the GitHub section first.", 400);
  const key = nameOrFullName.trim().toLowerCase();
  const byFull = await db.githubRepo.findFirst({ where: { fullName: { equals: nameOrFullName.trim() } } });
  if (byFull) return { account, repo: byFull };
  const all = await db.githubRepo.findMany({ where: { accountId: account.id } });
  const byName = all.filter((r) => r.name.toLowerCase() === key || r.fullName.toLowerCase() === key);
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
  head: { ref: string };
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
}

/** CI checks for a ref (commit sha / branch / PR number). */
export async function checkRuns(fullName: string, token: string, ref: string): Promise<CheckRun[]> {
  const checks = await gh<{ check_runs?: CheckRun[] }>(
    token,
    `/repos/${fullName}/commits/${encodeURIComponent(ref)}/check-runs`
  );
  return checks.check_runs ?? [];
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
