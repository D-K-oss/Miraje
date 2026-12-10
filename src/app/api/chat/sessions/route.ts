import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { normalizeChatEffort } from "@/lib/miraje/agent-config";

export const dynamic = "force-dynamic";

export async function GET() {
  const sessions = await db.chatSession.findMany({
    orderBy: [{ pinned: "desc" }, { updatedAt: "desc" }],
    include: { _count: { select: { messages: true } } },
  });
  return NextResponse.json(sessions);
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  const session = await db.chatSession.create({
    data: {
      title: typeof body.title === "string" && body.title.trim() ? body.title.trim() : "New chat",
      persona: body.persona ?? "assistant",
      systemPrompt: body.systemPrompt ?? "",
      model: body.model ?? "miraje-core",
      webSearch: Boolean(body.webSearch),
      effort: normalizeChatEffort(body.effort),
      deepSearch: Boolean(body.deepSearch),
    },
  });
  return NextResponse.json(session, { status: 201 });
}
