import { NextRequest, NextResponse } from "next/server";
import { githubWorkLog } from "@/lib/miraje/github";

export const dynamic = "force-dynamic";

/**
 * GET /api/github/worklog?sessionId=… — every github_* tool call of a chat, in
 * order: what was read, what was written, branches and PRs. Backs the "GitHub
 * log" card in the chat (and survives reloads).
 */
export async function GET(req: NextRequest) {
  const sessionId = new URL(req.url).searchParams.get("sessionId") ?? "";
  if (!sessionId) return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
  try {
    const entries = await githubWorkLog(sessionId);
    return NextResponse.json({ entries });
  } catch {
    return NextResponse.json({ entries: [] });
  }
}
