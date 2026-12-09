import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import {
  getGithubAccount,
  listBranches,
  listCommits,
  listPulls,
  checkRuns,
  maybeAutoSync,
  GithubError,
} from "@/lib/miraje/github";
import { serializeActivity } from "../../route";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * GET /api/github/repos/[id] — one repository with everything the GitHub
 * section shows: AI activity, branches, recent commits, pull requests
 * (with CI check status = "verifications").
 */
export async function GET(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  maybeAutoSync();
  const account = await getGithubAccount();
  if (!account) return NextResponse.json({ error: "No GitHub account connected" }, { status: 400 });

  const repo = await db.githubRepo.findFirst({ where: { id, accountId: account.id } });
  if (!repo) return NextResponse.json({ error: "Repository not found" }, { status: 404 });

  const [activity, branches, commits, pulls] = await Promise.all([
    db.githubActivity.findMany({ where: { repoId: repo.id }, orderBy: { createdAt: "desc" }, take: 50 }),
    listBranches(repo.fullName, account.token).catch(() => []),
    listCommits(repo.fullName, account.token, undefined, 20).catch(() => []),
    listPulls(repo.fullName, account.token, "all").catch(() => []),
  ]);

  // CI checks for the open PRs (the "verifications" column).
  const openPulls = pulls.filter((p) => p.state === "open").slice(0, 10);
  const checkedPulls = await Promise.all(
    openPulls.map(async (p) => {
      try {
        const checks = await checkRuns(repo.fullName, account.token, p.head.ref);
        return { ...p, checks };
      } catch {
        return { ...p, checks: [] };
      }
    })
  );
  const closedPulls = pulls.filter((p) => p.state !== "open").slice(0, 10);
  const allPulls = [...checkedPulls, ...closedPulls];

  const tasks = await db.task.findMany({
    where: { list: `github:${repo.fullName}` },
    orderBy: [{ done: "asc" }, { createdAt: "desc" }],
  });

  return NextResponse.json({
    repo: {
      id: repo.id,
      owner: repo.owner,
      name: repo.name,
      fullName: repo.fullName,
      private: repo.private,
      fork: repo.fork,
      role: repo.role,
      description: repo.description,
      htmlUrl: repo.htmlUrl,
      defaultBranch: repo.defaultBranch,
      pushedAt: repo.pushedAt,
      lastSyncedAt: repo.lastSyncedAt.toISOString(),
      activityCount: activity.length,
      openTasks: tasks.filter((t) => !t.done).length,
    },
    activity: activity.map(serializeActivity),
    branches,
    commits: commits.map((c) => ({
      sha: c.sha,
      message: c.commit.message.split("\n")[0],
      author: c.commit.author?.name ?? "",
      date: c.commit.author?.date ?? "",
      url: c.html_url,
    })),
    pulls: allPulls.map((p) => ({
      number: p.number,
      title: p.title,
      state: p.state,
      user: p.user?.login ?? "",
      head: p.head.ref,
      base: p.base.ref,
      url: p.html_url,
      createdAt: p.created_at,
      draft: p.draft,
      merged: Boolean(p.merged),
      checks: "checks" in p ? ((p as { checks?: unknown }).checks as { name: string; status: string; conclusion: string | null }[]) : undefined,
    })),
    tasks,
  });
}

/** PATCH /api/github/repos/[id] — no-op reserved for future per-repo settings. */
export async function PATCH() {
  return NextResponse.json({ error: "Not implemented" }, { status: 405 });
}

export { GithubError };
