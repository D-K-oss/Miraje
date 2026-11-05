import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";

export async function GET(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const research = await db.research.findUnique({ where: { id } });
  if (!research) return NextResponse.json({ error: "Not found" }, { status: 404 });
  return NextResponse.json(research);
}

export async function DELETE(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  await db.research.delete({ where: { id } });
  return NextResponse.json({ ok: true });
}
