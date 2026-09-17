import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";

export async function GET() {
  const rows = await db.setting.findMany();
  const settings: Record<string, string> = {};
  for (const row of rows) settings[row.key] = row.value;
  return NextResponse.json(settings);
}

export async function PUT(req: NextRequest) {
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "invalid body" }, { status: 400 });
  }
  const entries = Object.entries(body as Record<string, unknown>).filter(
    ( entry): entry is [string, string | number | boolean | null] =>
      ["string", "number", "boolean"].includes(typeof entry[1]) || entry[1] === null
  );
  for (const [key, value] of entries) {
    const serialized = value === null ? "" : String(value);
    await db.setting.upsert({
      where: { key },
      update: { value: serialized },
      create: { key, value: serialized },
    });
  }
  return NextResponse.json({ ok: true });
}
