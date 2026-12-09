import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import {
  getGithubAccount,
  listIssues,
  maybeAutoSync,
  reapStaleIssueTasks,
  serializeIssueTask,
  GithubError,
} from "@/lib/miraje/github";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * GET /api/github/issues?repoId=… — open issues of one repository plus the
 * "Assign to Miraje" task rows (newest attempt per issue), so the Issues tab
 * can show which issues the agent is working on and which pull requests it
 * opened. `?tasksOnly=1` skips the GitHub call (light polling while a task runs).
 */
export async function GET(req: NextRequest) {
  maybeAutoSync();
  const q = new URL(req.url).searchParams;
  const state = q.get("state");
  const issueState = state === "closed" || state === "all" ? state : "open";
  const repoId = q.get("repoId") ?? "";
  if (!repoId) return NextResponse.json({ error: "repoId is required" }, { status: 400 });
  const account = await getGithubAccount();
  if (!account) return NextResponse.json({ error: "No GitHub account connected" }, { status: 400 });
  const repo = await db.githubRepo.findFirst({ where: { id: repoId, accountId: account.id } });
  if (!repo) return NextResponse.json({ error: "Repository not found" }, { status: 404 });

  await reapStaleIssueTasks();
  const taskRows = await db.githubIssueTask.findMany({
    where: { repoId },
    orderBy: { startedAt: "desc" },
    take: 60,
  });
  // Newest attempt per issue number wins.
  const latest = new Map<number, (typeof taskRows)[number]>();
  for (const t of taskRows) if (!latest.has(t.number)) latest.set(t.number, t);

  if (q.get("tasksOnly") === "1") {
    return NextResponse.json({ issues: null, tasks: [...latest.values()].map(serializeIssueTask) });
  }

  try {
    const issues = await listIssues(repo.fullName, account.token, issueState);
    return NextResponse.json({
      issues: issues.map((i) => ({
        number: i.number,
        title: i.title,
        url: i.html_url,
        author: i.user?.login ?? "",
        comments: i.comments ?? 0,
        labels: (i.labels ?? []).map((l) => l.name),
        state: i.state,
      })),
      tasks: [...latest.values()].map(serializeIssueTask),
    });
  } catch (err) {
    const message = err instanceof GithubError ? err.message : "Could not load issues";
    return NextResponse.json({ error: message, issues: [], tasks: [...latest.values()].map(serializeIssueTask) }, { status: 502 });
  }
}
