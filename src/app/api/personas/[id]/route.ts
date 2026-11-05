import { NextRequest, NextResponse } from "next/server";
import { PersonaError, deleteCustomPersona, updateCustomPersona } from "@/lib/miraje/personas";

export const dynamic = "force-dynamic";

function errorResponse(err: unknown) {
  const status = err instanceof PersonaError ? err.status : 500;
  const message = err instanceof Error ? err.message : "Unexpected error";
  return NextResponse.json({ error: message }, { status });
}

export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  try {
    const persona = await updateCustomPersona(id, {
      name: typeof body.name === "string" ? body.name : undefined,
      emoji: typeof body.emoji === "string" ? body.emoji : undefined,
      system: typeof body.system === "string" ? body.system : undefined,
    });
    return NextResponse.json({ persona });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function DELETE(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  try {
    await deleteCustomPersona(id);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return errorResponse(err);
  }
}
