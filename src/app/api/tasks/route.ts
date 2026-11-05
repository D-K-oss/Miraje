import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";

export async function GET() {
  const items = await db.task.findMany({
    orderBy: [{ done: "asc" }, { createdAt: "desc" }],
  });
  return NextResponse.json(items);
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  if (!body.title || !String(body.title).trim()) {
    return NextResponse.json({ error: "title is required" }, { status: 400 });
  }
  const task = await db.task.create({
    data: {
      title: String(body.title).trim().slice(0, 300),
      priority: ["low", "medium", "high"].includes(body.priority) ? body.priority : "medium",
      dueDate: body.dueDate ?? "",
      list: body.list ?? "inbox",
    },
  });
  return NextResponse.json(task, { status: 201 });
}
