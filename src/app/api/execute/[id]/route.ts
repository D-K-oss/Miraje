import { NextRequest, NextResponse } from "next/server";
import { getExecution, killExecution, writeStdin } from "@/lib/miraje/execute";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/execute/{id} — snapshot of a live execution session
 * (poll while `running` for streaming stdout/stderr).
 * 200 ExecSnapshot | 404 { error }
 */
export async function GET(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const snapshot = getExecution(id);
  if (!snapshot) {
    return NextResponse.json({ error: "Execution not found or expired" }, { status: 404 });
  }
  return NextResponse.json(snapshot);
}

/**
 * POST /api/execute/{id} — feed a running program or stop it.
 * Body: { stdin?: string, kill?: boolean }
 * 200 { ok: true } | 404 { error } | 409 { ok: false, error }
 */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const body = (await req.json().catch(() => null)) as { stdin?: unknown; kill?: unknown } | null;

  if (body?.kill === true) {
    if (!getExecution(id)) {
      return NextResponse.json({ error: "Execution not found or expired" }, { status: 404 });
    }
    const result = killExecution(id);
    if (!result.ok) {
      return NextResponse.json({ ok: false, error: result.error ?? "Could not stop execution" }, { status: 409 });
    }
    return NextResponse.json({ ok: true });
  }

  if (typeof body?.stdin === "string") {
    if (!getExecution(id)) {
      return NextResponse.json({ error: "Execution not found or expired" }, { status: 404 });
    }
    const result = writeStdin(id, body.stdin);
    if (!result.ok) {
      return NextResponse.json(
        { ok: false, error: result.error ?? "Could not write to the program" },
        { status: 409 }
      );
    }
  }

  return NextResponse.json({ ok: true });
}
