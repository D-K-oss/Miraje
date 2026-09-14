import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";

export async function GET() {
  const items = await db.note.findMany({ orderBy: [{ pinned: "desc" }, { updatedAt: "desc" }] });
  return NextResponse.json(items);
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  const note = await db.note.create({
    data: {
      title: (body.title ?? "").slice(0, 200),
      content: body.content ?? "",
      color: body.color ?? "default",
    },
  });
  return NextResponse.json(note, { status: 201 });
}
