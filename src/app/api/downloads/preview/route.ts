import { NextRequest, NextResponse } from "next/server";
import fs from "node:fs";
import path from "node:path";
import { listDownloads } from "@/lib/miraje/download";
import { downloadsDir } from "@/lib/miraje/workspace";

export const dynamic = "force-dynamic";

const MIME: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
  webp: "image/webp", gif: "image/gif",
};

/**
 * GET ?id= — the preview image for a download card.
 * Either the og:image saved from the source page, or the downloaded image
 * itself. Binary responses only; paths are resolved inside the workspace.
 */
export async function GET(req: NextRequest) {
  const id = req.nextUrl.searchParams.get("id") ?? "";
  if (!/^[\w-]+$/.test(id)) return NextResponse.json({ error: "invalid id" }, { status: 400 });

  const entry = listDownloads().find((d) => d.id === id);
  if (!entry?.preview) return NextResponse.json({ error: "no preview" }, { status: 404 });

  let file = "";
  if (entry.preview === "self") {
    file = entry.savedPath ?? "";
  } else {
    file = path.join(downloadsDir(), ".previews", path.basename(entry.preview));
  }
  if (!file || !file.startsWith(downloadsDir()) || !fs.existsSync(file)) {
    return NextResponse.json({ error: "preview missing" }, { status: 404 });
  }
  const ext = path.extname(file).slice(1).toLowerCase();
  const buf = fs.readFileSync(file);
  return new NextResponse(buf, {
    headers: {
      "Content-Type": MIME[ext] ?? "image/jpeg",
      "Cache-Control": "public, max-age=86400, immutable",
    },
  });
}
