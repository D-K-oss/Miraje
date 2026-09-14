import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";

export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const body = await req.json().catch(() => ({}));
  const data: Record<string, unknown> = {};
  for (const key of ["title", "content", "tags"] as const) {
    if (typeof body[key] === "string") data[key] = body[key];
  }
  if (typeof body.pinned === "boolean") data.pinned = body.pinned;
  const doc = await db.document.update({ where: { id }, data });
  return NextResponse.json(doc);
}

export async function DELETE(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  await db.document.delete({ where: { id } });
  return NextResponse.json({ ok: true });
}
