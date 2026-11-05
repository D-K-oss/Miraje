import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";

export async function GET() {
  const items = await db.document.findMany({ orderBy: [{ pinned: "desc" }, { updatedAt: "desc" }] });
  return NextResponse.json(items);
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  const doc = await db.document.create({
    data: {
      title: (body.title ?? "Untitled").slice(0, 200),
      content: body.content ?? "",
      tags: body.tags ?? "",
    },
  });
  return NextResponse.json(doc, { status: 201 });
}
