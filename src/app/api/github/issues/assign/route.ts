import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import {
  buildIssueTaskPrompt,
  buildRepoMap,
  getGithubAccount,
  getIssue,
  GithubError,
  reapStaleIssueTasks,
  serializeIssueTask,
} from "@/lib/miraje/github";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * POST /api/github/issues/assign {repoId, number} — hand an issue to the
 * coding agent ("Assign to Miraje"). Creates the chat that will do the work
 * (so progress, the to-do plan and the transcript live where every task
 * lives), the task row that links issue → chat → pull request, and returns
 * the prompt the client starts the run with. A second click on an issue that
 * is already being worked on returns 409 with that chat's id instead of
 * starting a duplicate run.
 */
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as { repoId?: string; number?: number };
  const repoId = typeof body.repoId === "string" ? body.repoId : "";
  const number = Number(body.number);
  if (!repoId || !Number.isInteger(number) || number <= 0) {
    return NextResponse.json({ error: "repoId and number are required" }, { status: 400 });
  }
  const account = await getGithubAccount();
  if (!account) return NextResponse.json({ error: "No GitHub account connected" }, { status: 400 });
  const repo = await db.githubRepo.findFirst({ where: { id: repoId, accountId: account.id } });
  if (!repo) return NextResponse.json({ error: "Repository not found" }, { status: 404 });

  await reapStaleIssueTasks();
  const running = await db.githubIssueTask.findFirst({
    where: { repoId, number, status: "running" },
    orderBy: { startedAt: "desc" },
  });
  if (running) {
    return NextResponse.json(
      { error: "Miraje is already working on this issue", activeTask: serializeIssueTask(running), sessionId: running.sessionId },
      { status: 409 }
    );
  }

  let issue: Awaited<ReturnType<typeof getIssue>>;
  try {
    issue = await getIssue(repo.fullName, account.token, number);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof GithubError ? err.message : "Could not read the issue" },
      { status: 502 }
    );
  }
  if (issue.pull_request) return NextResponse.json({ error: `#${number} is a pull request, not an issue` }, { status: 400 });

  // Inspect the whole repo ONCE right here (one recursive git-trees call,
  // cached on the repo row): the agent's very first run on this issue then
  // starts with the full file map in context — it knows immediately which
  // files to work on instead of listing directories round after round.
  // Best-effort: an offline/rate-limited scan never blocks the assignment.
  await buildRepoMap(repo.id).catch(() => {});

  const title = `Issue #${number}: ${issue.title}`.slice(0, 120);
  const session = await db.chatSession.create({
    data: { title, persona: "assistant", systemPrompt: "", model: "miraje-core" },
  });
  const prompt = buildIssueTaskPrompt({
    fullName: repo.fullName,
    defaultBranch: repo.defaultBranch,
    number,
    title: issue.title,
    body: issue.body ?? "",
    labels: (issue.labels ?? []).map((l) => l.name),
    url: issue.html_url,
    author: issue.user?.login ?? "",
  });
  const task = await db.githubIssueTask.create({
    data: { repoId, number, title: issue.title, url: issue.html_url, sessionId: session.id },
  });

  return NextResponse.json({
    task: serializeIssueTask(task),
    sessionId: session.id,
    sessionTitle: title,
    prompt,
    repo: { fullName: repo.fullName, defaultBranch: repo.defaultBranch },
  });
}
