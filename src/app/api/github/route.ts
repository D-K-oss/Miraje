import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getGithubAccount, isGithubConnected, maybeAutoSync } from "@/lib/miraje/github";

export const dynamic = "force-dynamic";

/** GET /api/github — connection status, repo list (with activity/task counts), recent AI activity. */
export async function GET() {
  await isGithubConnected(); // sandbox demo: auto-connects the local mock account
  maybeAutoSync();
  const account = await getGithubAccount();
  if (!account) {
    return NextResponse.json({ connected: false, account: null, repos: [], recentActivity: [] });
  }

  const repos = await db.githubRepo.findMany({
    where: { accountId: account.id },
    orderBy: { pushedAt: "desc" },
  });
  const activityCounts = await db.githubActivity.groupBy({
    by: ["repoId"],
    _count: { _all: true },
    where: { repoId: { in: repos.map((r) => r.id) } },
  });
  const counts = new Map(activityCounts.map((a) => [a.repoId, a._count._all]));
  const openTasks = await db.task.groupBy({
    by: ["list"],
    _count: { _all: true },
    where: { done: false, list: { startsWith: "github:" } },
  });
  const taskMap = new Map(openTasks.map((t) => [t.list, t._count._all]));

  const recentActivity = await db.githubActivity.findMany({
    orderBy: { createdAt: "desc" },
    take: 15,
  });

  return NextResponse.json({
    connected: true,
    account: {
      id: account.id,
      login: account.login,
      name: account.name,
      email: account.email,
      avatarUrl: account.avatarUrl,
      htmlUrl: account.htmlUrl,
      plan: account.plan,
      createdAt: account.createdAt.toISOString(),
    },
    repos: repos.map((r) => ({
      id: r.id,
      owner: r.owner,
      name: r.name,
      fullName: r.fullName,
      private: r.private,
      fork: r.fork,
      role: r.role,
      description: r.description,
      htmlUrl: r.htmlUrl,
      defaultBranch: r.defaultBranch,
      pushedAt: r.pushedAt,
      lastSyncedAt: r.lastSyncedAt.toISOString(),
      activityCount: counts.get(r.id) ?? 0,
      openTasks: taskMap.get(`github:${r.fullName}`) ?? 0,
    })),
    recentActivity: recentActivity.map(serializeActivity),
  });
}

export function serializeActivity(a: {
  id: string;
  repoId: string;
  kind: string;
  title: string;
  detail: string;
  status: string;
  refUrl: string;
  payload: string;
  sessionId: string;
  createdAt: Date;
}) {
  return {
    id: a.id,
    repoId: a.repoId,
    kind: a.kind,
    title: a.title,
    detail: a.detail,
    status: a.status,
    refUrl: a.refUrl,
    payload: a.payload,
    sessionId: a.sessionId,
    createdAt: a.createdAt.toISOString(),
  };
}

/** DELETE /api/github — disconnect (removes account, repos and activity). */
export async function DELETE() {
  const account = await getGithubAccount();
  if (account) {
    await db.githubAccount.delete({ where: { id: account.id } });
  }
  return NextResponse.json({ connected: false, account: null, repos: [], recentActivity: [] });
}
