import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";

export async function GET() {
  const items = await db.event.findMany({ orderBy: { date: "asc" } });
  return NextResponse.json(items);
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  if (!body.title || !body.date) {
    return NextResponse.json({ error: "title and date are required" }, { status: 400 });
  }
  const event = await db.event.create({
    data: {
      title: String(body.title).slice(0, 200),
      date: String(body.date),
      time: body.time ?? "",
      color: body.color ?? "default",
      location: body.location ?? "",
      notes: body.notes ?? "",
    },
  });
  return NextResponse.json(event, { status: 201 });
}
