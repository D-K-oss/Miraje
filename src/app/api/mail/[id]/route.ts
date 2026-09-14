import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";

export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const body = await req.json().catch(() => ({}));
  const data: Record<string, unknown> = {};
  for (const key of ["to", "subject", "body"] as const) {
    if (typeof body[key] === "string") data[key] = body[key];
  }
  if (["drafts", "sent", "archive"].includes(body.folder)) data.folder = body.folder;
  const draft = await db.mailDraft.update({ where: { id }, data });
  return NextResponse.json(draft);
}

export async function DELETE(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  await db.mailDraft.delete({ where: { id } });
  return NextResponse.json({ ok: true });
}
