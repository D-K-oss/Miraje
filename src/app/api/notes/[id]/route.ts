import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";

export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const body = await req.json().catch(() => ({}));
  const data: Record<string, unknown> = {};
  for (const key of ["title", "content", "color"] as const) {
    if (typeof body[key] === "string") data[key] = body[key];
  }
  if (typeof body.pinned === "boolean") data.pinned = body.pinned;
  const note = await db.note.update({ where: { id }, data });
  return NextResponse.json(note);
}

export async function DELETE(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  await db.note.delete({ where: { id } });
  return NextResponse.json({ ok: true });
}
