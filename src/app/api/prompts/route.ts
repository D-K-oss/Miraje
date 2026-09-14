import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";

export async function GET() {
  const items = await db.prompt.findMany({ orderBy: { createdAt: "desc" } });
  return NextResponse.json(items);
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  if (!body.title || !body.content) {
    return NextResponse.json({ error: "title and content are required" }, { status: 400 });
  }
  const prompt = await db.prompt.create({
    data: {
      title: String(body.title).slice(0, 200),
      content: String(body.content).slice(0, 5000),
      category: body.category ?? "general",
    },
  });
  return NextResponse.json(prompt, { status: 201 });
}
