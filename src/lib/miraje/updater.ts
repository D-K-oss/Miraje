import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { db } from "@/lib/db";

/* ------------------------------------------------------------------ */
/* Miraje software updater                                             */
/*                                                                     */
/* Check:   compare the running checkout (git HEAD, or a stored        */
/*          baseline when no .git is usable — e.g. Docker runners)     */
/*          against the GitHub commits API. Never throws: every        */
/*          failure surfaces as `{ error }` in the returned state.     */
/* Update:  singleton job (globalThis, mirrors the cookbook download   */
/*          manager) that git fetches, hard-resets to the target       */
/*          commit, reinstalls, regenerates the Prisma client and      */
/*          rebuilds. The route handler returns immediately; the       */
/*          client polls GET /api/updater for job state.               */
/* ------------------------------------------------------------------ */

export const REPO_URL = process.env.MIRAJE_REPO_URL ?? "https://github.com/Dark4331/Miraje";

const APP_ROOT = process.cwd();
const BASELINE_KEY = "updater.baseline";
const LOG_CAP = 500;
const SHA_RE = /^[0-9a-f]{40}$/i;

export interface UpdaterCommit {
  sha: string;
  date: string;
  message: string;
}

export interface UpdateCheck {
  upToDate: boolean;
  canSelfUpdate: boolean;
  local: UpdaterCommit | null;
  remote: UpdaterCommit | null;
  newCommits: UpdaterCommit[];
  checkedAt: string;
  error?: string;
}

export interface UpdateJobState {
  running: boolean;
  logs: string[];
  done: boolean;
  success: boolean;
  error: string | null;
  /** commit the job is updating to */
  targetSha: string | null;
  /** true when the runner will exit so the container restarts into the new build */
  willRestart: boolean;
  startedAt: number | null;
}

/* ------------------------------------------------------------------ */
/* GitHub commits API (30s in-memory cache to stay kind to rate limits)*/
/* ------------------------------------------------------------------ */

interface GhApiCommit {
  sha?: string;
  commit?: { message?: string; author?: { date?: string } };
}

function parseRepoSlug(url: string): { owner: string; name: string } | null {
  // Accepts https://github.com/owner/name(.git) and git@github.com:owner/name.git
  const m = url.match(/github\.com[/:]([^/:]+)\/([^/#?]+?)(?:\.git)?\/?$/i);
  if (!m) return null;
  return { owner: m[1], name: m[2] };
}

async function fetchRemoteCommits(): Promise<UpdaterCommit[]> {
  const g = globalThis as unknown as { __mirajeRemoteCache?: { at: number; commits: UpdaterCommit[] } };
  const cached = g.__mirajeRemoteCache;
  if (cached && Date.now() - cached.at < 30_000) return cached.commits;

  const slug = parseRepoSlug(REPO_URL);
  if (!slug) throw new Error(`Cannot parse the repository URL "${REPO_URL}"`);
  const res = await fetch(`https://api.github.com/repos/${slug.owner}/${slug.name}/commits?per_page=15`, {
    headers: { "User-Agent": "Miraje-Updater", Accept: "application/vnd.github+json" },
    signal: AbortSignal.timeout(12_000),
  });
  if (res.status === 403 || res.status === 429) {
    throw new Error("GitHub rate limit reached — try again in a little while (at most an hour).");
  }
  if (!res.ok) throw new Error(`GitHub API error (HTTP ${res.status})`);
  const data = (await res.json()) as GhApiCommit[];
  if (!Array.isArray(data)) throw new Error("Unexpected response from the GitHub API");
  const commits = data
    .map((c) => ({
      sha: c.sha ?? "",
      date: c.commit?.author?.date ?? "",
      message: (c.commit?.message ?? "").split("\n")[0].slice(0, 200),
    }))
    .filter((c) => SHA_RE.test(c.sha));
  g.__mirajeRemoteCache = { at: Date.now(), commits };
  return commits;
}

/* ------------------------------------------------------------------ */
/* Tool probes (git / bun on PATH) — cached for the process lifetime   */
/* ------------------------------------------------------------------ */

interface ToolInfo {
  git: boolean;
  bun: boolean;
  gitRepo: boolean;
}

function probe(bin: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: 5000 }, (err) => resolve(!err));
  });
}

export async function toolInfo(): Promise<ToolInfo> {
  const g = globalThis as unknown as { __mirajeTools?: ToolInfo };
  if (g.__mirajeTools) return g.__mirajeTools;
  const [git, bun] = await Promise.all([probe("git", ["--version"]), probe("bun", ["--version"])]);
  const info: ToolInfo = { git, bun, gitRepo: fs.existsSync(path.join(APP_ROOT, ".git")) };
  g.__mirajeTools = info;
  return info;
}

/* ------------------------------------------------------------------ */
/* Local commit: git HEAD first, stored baseline as fallback           */
/* ------------------------------------------------------------------ */

function revParse(ref: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("git", ["rev-parse", ref], { cwd: APP_ROOT, timeout: 5000, encoding: "utf8" }, (err, stdout) => {
      if (err) return resolve(null);
      const sha = (stdout ?? "").trim();
      resolve(SHA_RE.test(sha) ? sha : null);
    });
  });
}

export async function getLocalSha(): Promise<string | null> {
  return revParse("HEAD");
}

async function readBaseline(): Promise<string | null> {
  try {
    const row = await db.setting.findUnique({ where: { key: BASELINE_KEY } });
    const sha = (row?.value ?? "").trim();
    return SHA_RE.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

async function writeBaseline(sha: string): Promise<void> {
  try {
    await db.setting.upsert({
      where: { key: BASELINE_KEY },
      update: { value: sha },
      create: { key: BASELINE_KEY, value: sha },
    });
  } catch {
    // DB may not be migrated yet — non-fatal, retried on the next check.
  }
}

/* ------------------------------------------------------------------ */
/* checkForUpdates                                                     */
/* ------------------------------------------------------------------ */

export async function checkForUpdates(): Promise<UpdateCheck> {
  const checkedAt = new Date().toISOString();
  const tools = await toolInfo();
  const canSelfUpdate = tools.gitRepo && tools.git && (process.env.NODE_ENV === "production" ? tools.bun : true);

  // Where are we now? A real git checkout wins; otherwise the baseline
  // stored in the Setting table (Docker images without a usable .git).
  let localSha = tools.gitRepo ? await getLocalSha() : null;
  const fromBaseline = !localSha;
  if (!localSha) localSha = await readBaseline();

  let commits: UpdaterCommit[];
  try {
    commits = await fetchRemoteCommits();
  } catch (err) {
    return {
      upToDate: false,
      canSelfUpdate,
      local: localSha ? { sha: localSha, date: "", message: "" } : null,
      remote: null,
      newCommits: [],
      checkedAt,
      error: err instanceof Error ? err.message : "Could not reach GitHub",
    };
  }

  const remote = commits[0] ?? null;
  if (!remote) {
    return {
      upToDate: false,
      canSelfUpdate,
      local: localSha ? { sha: localSha, date: "", message: "" } : null,
      remote: null,
      newCommits: [],
      checkedAt,
      error: "GitHub returned no commits for this repository",
    };
  }

  // First run with no local commit and no baseline: adopt the remote HEAD
  // as baseline → first run reads "up to date" instead of a 15-commit diff.
  if (!localSha) {
    localSha = remote.sha;
    await writeBaseline(remote.sha);
  }

  const localFromList = commits.find((c) => c.sha === localSha);
  const local: UpdaterCommit | null = localFromList ?? (localSha
    ? { sha: localSha, date: "", message: fromBaseline ? "stored baseline" : "current build" }
    : null);

  // GitHub returns newest-first: everything above the local commit is new.
  // If the local sha is not in the returned window at all (more than 15
  // commits behind), all fetched commits count as new.
  const idx = commits.findIndex((c) => c.sha === localSha);
  const newCommits = idx === -1 ? commits : commits.slice(0, idx);

  return {
    upToDate: newCommits.length === 0,
    canSelfUpdate,
    local,
    remote,
    newCommits,
    checkedAt,
  };
}

/* ------------------------------------------------------------------ */
/* Update job — one at a time, state survives dev hot reload           */
/* ------------------------------------------------------------------ */

const g = globalThis as unknown as { __mirajeUpdateJob?: UpdateJobState };
const job: UpdateJobState = (g.__mirajeUpdateJob ??= {
  running: false,
  logs: [],
  done: true,
  success: false,
  error: null,
  targetSha: null,
  willRestart: false,
  startedAt: null,
});

export function currentJob(): UpdateJobState {
  return job;
}

// Active line sink installed by performUpdate(); every emitted line goes to
// the job's capped log AND through this sink.
let logSink: (line: string) => void = () => {};

function pushLog(line: string) {
  if (job.logs.length >= LOG_CAP) return;
  job.logs.push(line);
  if (job.logs.length === LOG_CAP) job.logs[LOG_CAP - 1] = "… (truncated)";
}

function emit(line: string) {
  pushLog(line);
  try {
    logSink(line);
  } catch {
    /* a broken sink must never kill the update */
  }
}

/** Spawn one step, stream its output lines into the job log, enforce a timeout. */
function runStep(cmd: string, args: string[], timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    emit(`$ ${cmd} ${args.join(" ")}`);

    const makeStreamer = () => {
      let buf = "";
      return (chunk: string) => {
        buf += chunk;
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? "";
        for (const l of lines) if (l.trim()) emit(l.trimEnd());
      };
    };
    const outLine = makeStreamer();
    const errLine = makeStreamer();

    const child = execFile(
      cmd,
      args,
      { cwd: APP_ROOT, timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024, encoding: "utf8" },
      (err, _stdout, stderr) => {
        if (!err) return resolve({ stdout: _stdout ?? "", stderr: stderr ?? "" });
        const reason = err.killed
          ? `${cmd} timed out after ${Math.round(timeoutMs / 1000)}s`
          : `${cmd} exited with code ${err.code ?? "unknown"}`;
        const e = new Error(reason) as Error & { stderr: string };
        e.stderr = stderr ?? "";
        reject(e);
      }
    );
    child.stdout?.on("data", (d: Buffer) => outLine(d.toString()));
    child.stderr?.on("data", (d: Buffer) => errLine(d.toString()));
  });
}

function dur(from: number): string {
  const s = (Date.now() - from) / 1000;
  return s < 10 ? `${s.toFixed(1)}s` : `${Math.round(s)}s`;
}

async function timedStep(label: string, cmd: string, args: string[], timeoutMs: number): Promise<void> {
  const t0 = Date.now();
  try {
    await runStep(cmd, args, timeoutMs);
    emit(`✓ ${label} (${dur(t0)})`);
  } catch (err) {
    emit(`✗ ${label} failed (${dur(t0)})`);
    throw err;
  }
}

/** Make sure the checkout has an `origin` remote (fresh clones do; bare app dirs may not). */
async function ensureOrigin(): Promise<void> {
  const hasOrigin = await new Promise<boolean>((resolve) => {
    execFile("git", ["remote", "get-url", "origin"], { cwd: APP_ROOT, timeout: 5000 }, (err) => resolve(!err));
  });
  if (hasOrigin) return;
  await timedStep("configure origin remote", "git", ["remote", "add", "origin", REPO_URL], 10_000);
}

function summarizeError(err: unknown): string {
  const e = err as (Error & { stderr?: string }) | undefined;
  const lines = (e?.stderr ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length) return lines.slice(-4).join(" · ");
  return e?.message ?? "Unknown error";
}

function startJob(targetSha: string): void {
  if (job.running) return;
  job.running = true;
  job.done = false;
  job.success = false;
  job.error = null;
  job.targetSha = targetSha;
  job.willRestart = false;
  job.startedAt = Date.now();
  job.logs = [];
  // Fire-and-forget: the API route must answer immediately; the client polls.
  void runUpdate(targetSha);
}

async function runUpdate(targetSha: string): Promise<void> {
  const production = process.env.NODE_ENV === "production";
  try {
    emit(`Updating Miraje → ${targetSha.slice(0, 7)}`);

    // (a) Fetch the latest main from GitHub.
    await ensureOrigin();
    await timedStep("fetch", "git", ["fetch", "origin", "main"], 120_000);

    // (b) Verify what we actually fetched. If GitHub announced a different
    //     sha than the fetch returns (new commits landed in between), trust the repo.
    const fetched = await revParse("FETCH_HEAD");
    let sha = targetSha;
    if (!fetched) throw new Error("Could not resolve FETCH_HEAD after git fetch");
    if (fetched !== targetSha) {
      emit(`! Remote HEAD is now ${fetched.slice(0, 7)} (announced: ${targetSha.slice(0, 7)}) — using the fetched commit.`);
      sha = fetched;
    }

    // (c) Hard-reset the tracked sources to the target commit.
    //     NEVER `git clean` here: user data lives in data/ and db/, which are
    //     gitignored and volume-mounted — reset only touches tracked files,
    //     leaving untracked user content strictly alone.
    await timedStep(`checkout ${sha.slice(0, 7)}`, "git", ["reset", "--hard", sha], 60_000);

    // (d) Reinstall dependencies (lockfile-exact).
    await timedStep("install dependencies", "bun", ["install", "--frozen-lockfile"], 600_000);

    // (e) Regenerate the Prisma client against the updated schema.
    await timedStep("prisma generate", "bunx", ["prisma", "generate"], 120_000);

    // (f) Rebuild the production bundle.
    if (production) {
      await timedStep("build", "bunx", ["next", "build"], 900_000);
    } else {
      emit("dev mode: skipping production build");
    }

    // (g) Done.
    job.success = true;
    emit("Update complete.");
    if (production) {
      job.willRestart = true;
      emit("Restarting — the app will come back in a few seconds. Refresh this page afterwards.");
      setTimeout(() => process.exit(0), 2000);
    } else {
      emit("Restart your dev server to finish updating.");
    }
  } catch (err) {
    job.success = false;
    job.error = summarizeError(err);
    emit(`Update failed: ${job.error}`);
  } finally {
    job.done = true;
    job.running = false;
  }
}

/**
 * Begin an update to `targetSha`. Returns immediately with the job state;
 * the caller polls `currentJob()` (GET /api/updater) for progress.
 * `log` receives every progress line for the duration of this run.
 */
export function performUpdate(targetSha: string, log: (line: string) => void): UpdateJobState {
  if (!job.running) {
    logSink = log;
    startJob(targetSha);
  }
  return job;
}
