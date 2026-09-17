import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";

export async function GET() {
  const items = await db.mailDraft.findMany({ orderBy: { updatedAt: "desc" } });
  return NextResponse.json(items);
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  const draft = await db.mailDraft.create({
    data: {
      to: body.to ?? "",
      subject: body.subject ?? "",
      body: body.body ?? "",
      folder: ["drafts", "sent", "archive"].includes(body.folder) ? body.folder : "drafts",
    },
  });
  return NextResponse.json(draft, { status: 201 });
}
