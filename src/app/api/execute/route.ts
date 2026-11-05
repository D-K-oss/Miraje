import { NextRequest, NextResponse } from "next/server";
import { createExecution, executeCode } from "@/lib/miraje/execute";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/execute — run a snippet of chat code locally.
 * Body: { code: string, language: string, interactive?: boolean }
 * - blocking (default): 200 { ok: true,  result: { stdout, stderr, exitCode, durationMs, timedOut, runtime } }
 * - interactive: starts a live session (streaming output, stdin, kill)
 *   200 { ok: true, sessionId, runtime } — poll /api/execute/{sessionId}
 * 4xx/5xx { ok: false, error }
 */
export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => null)) as
      | { code?: unknown; language?: unknown; interactive?: unknown }
      | null;

    const code = typeof body?.code === "string" ? body.code : "";
    const language = typeof body?.language === "string" ? body.language : "";

    if (!code.trim()) {
      return NextResponse.json(
        { ok: false, error: "No code provided to execute." },
        { status: 400 }
      );
    }
    if (!language.trim()) {
      return NextResponse.json(
        {
          ok: false,
          error: "No language provided. Supported: python, javascript, typescript, bash/shell.",
        },
        { status: 400 }
      );
    }

    if (body?.interactive) {
      const created = await createExecution(code, language);
      if (!created.ok) {
        return NextResponse.json({ ok: false, error: created.error }, { status: created.status });
      }
      return NextResponse.json({ ok: true, sessionId: created.sessionId, runtime: created.runtime });
    }

    const outcome = await executeCode(code, language);
    if (!outcome.ok) {
      return NextResponse.json({ ok: false, error: outcome.error }, { status: outcome.status });
    }
    return NextResponse.json({ ok: true, result: outcome.result });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unexpected error";
    return NextResponse.json(
      { ok: false, error: `Execution failed: ${message}` },
      { status: 500 }
    );
  }
}
