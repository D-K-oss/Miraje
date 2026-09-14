import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";

export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const body = await req.json().catch(() => ({}));
  const data: Record<string, unknown> = {};
  if (typeof body.title === "string") data.title = body.title.trim().slice(0, 300);
  if (typeof body.done === "boolean") {
    data.done = body.done;
    data.completedAt = body.done ? new Date() : null;
  }
  if (["low", "medium", "high"].includes(body.priority)) data.priority = body.priority;
  if (typeof body.dueDate === "string") data.dueDate = body.dueDate;
  if (typeof body.list === "string") data.list = body.list;
  const task = await db.task.update({ where: { id }, data });
  return NextResponse.json(task);
}

export async function DELETE(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  await db.task.delete({ where: { id } });
  return NextResponse.json({ ok: true });
}
