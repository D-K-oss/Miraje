import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";

export async function GET() {
  const items = await db.memoryFact.findMany({ orderBy: { createdAt: "desc" } });
  return NextResponse.json(items);
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  if (!body.content || !String(body.content).trim()) {
    return NextResponse.json({ error: "content is required" }, { status: 400 });
  }
  const fact = await db.memoryFact.create({
    data: {
      content: String(body.content).trim().slice(0, 1000),
      tags: body.tags ?? "",
      source: body.source ?? "manual",
    },
  });
  return NextResponse.json(fact, { status: 201 });
}
