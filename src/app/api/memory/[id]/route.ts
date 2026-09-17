import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";

export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const body = await req.json().catch(() => ({}));
  const data: Record<string, unknown> = {};
  for (const key of ["content", "tags"] as const) {
    if (typeof body[key] === "string") data[key] = body[key];
  }
  const fact = await db.memoryFact.update({ where: { id }, data });
  return NextResponse.json(fact);
}

export async function DELETE(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  await db.memoryFact.delete({ where: { id } });
  return NextResponse.json({ ok: true });
}
