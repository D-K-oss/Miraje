import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getZai } from "@/lib/miraje/zai-engine";
import fs from "fs";
import path from "path";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const SIZES = ["1024x1024", "768x1344", "864x1152", "1344x768", "1152x864", "1440x720", "720x1440"];

function outputDir(): string {
  const dir = path.join(process.cwd(), "db", "generated");
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export async function GET() {
  const items = await db.galleryImage.findMany({ orderBy: { createdAt: "desc" } });
  return NextResponse.json(items);
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const prompt = (body?.prompt as string | undefined)?.trim();
  const size = SIZES.includes(body?.size) ? body.size : "1024x1024";
  if (!prompt) return NextResponse.json({ error: "prompt is required" }, { status: 400 });

  try {
    const zai = await getZai();
    const response = await zai.images.generations.create({ prompt, size });
    const base64 = response.data?.[0]?.base64;
    if (!base64) throw new Error("Image generation returned no data");

    const record = await db.galleryImage.create({
      data: { prompt: prompt.slice(0, 500), size, path: "" },
    });
    const file = path.join(outputDir(), `${record.id}.png`);
    fs.writeFileSync(file, Buffer.from(base64, "base64"));
    const updated = await db.galleryImage.update({
      where: { id: record.id },
      data: { path: `db/generated/${record.id}.png` },
    });
    return NextResponse.json(updated, { status: 201 });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Image generation failed" },
      { status: 500 }
    );
  }
}
