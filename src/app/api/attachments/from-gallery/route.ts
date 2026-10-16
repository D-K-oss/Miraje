import { NextRequest, NextResponse } from "next/server";
import fsp from "node:fs/promises";
import fs from "node:fs";
import path from "node:path";
import { db } from "@/lib/db";
import { ensureWorkspace, resolveStoredPath, uploadsDir } from "@/lib/miraje/workspace";

export const dynamic = "force-dynamic";

/**
 * Turn a Gallery image into a chat attachment: the file is copied into the
 * uploads folder and an Attachment row is created (with the generation
 * prompt as context text), ready to be linked to the next chat message.
 */
export async function POST(req: NextRequest) {
  ensureWorkspace();
  const body = await req.json().catch(() => ({}));
  const id = String(body?.id ?? "");
  if (!/^[a-z0-9]+$/i.test(id)) {
    return NextResponse.json({ error: "A valid gallery image id is required" }, { status: 400 });
  }
  const item = await db.galleryImage.findUnique({ where: { id } });
  if (!item) return NextResponse.json({ error: "Image not found" }, { status: 404 });

  const src = resolveStoredPath(item.path);
  if (!item.path || !fs.existsSync(src)) {
    return NextResponse.json({ error: "The image file is missing on disk" }, { status: 404 });
  }

  const destName = `gallery-${id}.png`;
  const dest = path.join(uploadsDir(), destName);
  await fsp.copyFile(src, dest);

  const ctxBits = [
    `Generated with the Miraje Gallery (local image model: ${item.model || "unknown"}).`,
    `Prompt: ${item.prompt}`,
    item.negative ? `Negative prompt: ${item.negative}` : "",
    item.mode === "img2img" ? `Image-to-image edit (strength ${item.strength})` : "",
    `${item.size} · ${item.steps} steps · CFG ${item.cfgScale} · ${item.sampler}${Number.isFinite(item.seed) && item.seed >= 0 ? ` · seed ${item.seed}` : ""}`,
  ]
    .filter(Boolean)
    .join("\n");

  const size = fs.statSync(dest).size;
  const row = await db.attachment.create({
    data: {
      name: destName,
      mime: "image/png",
      kind: "image",
      size,
      path: dest,
      text: ctxBits,
    },
  });

  return NextResponse.json(
    {
      attachments: [
        { id: row.id, name: row.name, mime: row.mime, kind: "image" as const, size: row.size, hasText: true, note: "" },
      ],
    },
    { status: 201 }
  );
}
