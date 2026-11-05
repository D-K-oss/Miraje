import { NextRequest, NextResponse } from "next/server";
import { requestChatStop } from "@/lib/miraje/agent-config";

export const dynamic = "force-dynamic";

/** The chat UI calls this to interrupt an in-flight agent loop (needed for
 *  "infinite" effort mode — aborting the fetch alone would leave the server
 *  loop running). */
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const sessionId = typeof body?.sessionId === "string" ? body.sessionId : "";
  if (!sessionId) {
    return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
  }
  requestChatStop(sessionId);
  return NextResponse.json({ ok: true });
}
