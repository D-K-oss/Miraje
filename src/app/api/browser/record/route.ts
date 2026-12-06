import { NextRequest, NextResponse } from "next/server";
import { recordingStatus, setRecording, discardRecording, learnRecording } from "@/lib/miraje/remote-browser";

export const dynamic = "force-dynamic";

/** Current recording (the "AI learning" trace) — status + full events. */
export async function GET() {
  return NextResponse.json(recordingStatus());
}

/**
 * Recording control. Password fields are redacted at record time; the trace
 * lives in memory only until it is learned into a persistent skill.
 * op: "start" | "stop" | "discard" | "learn" (learn turns the trace into a
 * reusable skill via the LLM and clears it).
 */
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const op = typeof body?.op === "string" ? body.op : "";
  switch (op) {
    case "start":
      return NextResponse.json({ ok: true, ...setRecording(true) });
    case "stop":
      return NextResponse.json({ ok: true, ...setRecording(false) });
    case "discard":
      return NextResponse.json({ ok: true, ...discardRecording() });
    case "learn": {
      const name = typeof body.name === "string" ? body.name : undefined;
      const result = await learnRecording(name);
      if (!result.ok) {
        return NextResponse.json({ error: result.error ?? "learning failed" }, { status: 400 });
      }
      return NextResponse.json({ ...result, ok: true });
    }
    default:
      return NextResponse.json({ error: `Unknown op: ${op || "(none)"}` }, { status: 400 });
  }
}
