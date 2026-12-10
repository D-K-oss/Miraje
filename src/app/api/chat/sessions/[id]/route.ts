import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { normalizeChatEffort } from "@/lib/miraje/agent-config";

export const dynamic = "force-dynamic";

export async function GET(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const session = await db.chatSession.findUnique({
    where: { id },
    include: {
      messages: {
        orderBy: { createdAt: "asc" },
        include: {
          attachments: {
            select: { id: true, name: true, mime: true, kind: true, size: true },
          },
        },
      },
    },
  });
  if (!session) return NextResponse.json({ error: "Session not found" }, { status: 404 });
  return NextResponse.json(session);
}

export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const body = await req.json().catch(() => ({}));
  const data: Record<string, unknown> = {};
  for (const key of ["title", "persona", "systemPrompt", "model"] as const) {
    if (typeof body[key] === "string") data[key] = body[key];
  }
  if (typeof body.pinned === "boolean") data.pinned = body.pinned;
  if (typeof body.webSearch === "boolean") data.webSearch = body.webSearch;
  if (typeof body.deepSearch === "boolean") data.deepSearch = body.deepSearch;
  // Per-chat effort selector (default | none | medium | high).
  if (typeof body.effort === "string") data.effort = normalizeChatEffort(body.effort);
  const session = await db.chatSession.update({ where: { id }, data });
  return NextResponse.json(session);
}

export async function DELETE(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  await db.chatSession.delete({ where: { id } });
  return NextResponse.json({ ok: true });
}
