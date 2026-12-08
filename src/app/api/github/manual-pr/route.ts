import { NextRequest, NextResponse } from "next/server";
import { analyzeManualPr, createManualPr, GithubError } from "@/lib/miraje/github";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * The "task ended without a pull request" recovery:
 *
 * GET  /api/github/manual-pr?sessionId=… — can a PR be created from this
 *      conversation's work? (branch with commits, no PR yet). The chat shows
 *      the manual-PR card from this.
 * POST /api/github/manual-pr {sessionId} — create it: PR from the work branch
 *      (WIP title, body listing what was done so far), an activity row, a
 *      work-log row, and a [GITHUB LOG] chat message so the AI knows the PR
 *      exists, that it is INCOMPLETE, and what was already done.
 */
export async function GET(req: NextRequest) {
  const sessionId = new URL(req.url).searchParams.get("sessionId") ?? "";
  if (!sessionId) return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
  try {
    const analysis = await analyzeManualPr(sessionId);
    return NextResponse.json(analysis);
  } catch (err) {
    return NextResponse.json(
      { available: false, reason: err instanceof Error ? err.message : "Analysis failed" },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as { sessionId?: string };
  const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
  if (!sessionId) return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
  try {
    const result = await createManualPr(sessionId);
    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof GithubError ? err.message : err instanceof Error ? err.message : "Could not create the pull request" },
      { status: 400 }
    );
  }
}
