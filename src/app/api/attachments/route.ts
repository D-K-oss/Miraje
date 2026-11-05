import { NextRequest, NextResponse } from "next/server";
import fsp from "node:fs/promises";
import path from "node:path";
import { db } from "@/lib/db";
import { ensureWorkspace, uploadsDir } from "@/lib/miraje/workspace";
import { extractText, isImageMime, safeUploadName } from "@/lib/miraje/extract";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

const MAX_FILE_BYTES = 64 * 1024 * 1024; // per file
const MAX_FILES = 8;

export interface UploadedAttachment {
  id: string;
  name: string;
  mime: string;
  kind: "image" | "document";
  size: number;
  hasText: boolean;
  note: string;
}

/**
 * Upload attachments for the chat composer (multipart/form-data, field "files").
 * Files land on disk under data/workspace/uploads; extracted text (or a vision
 * description for images) is stored on the Attachment row. The row is linked to
 * a message later, when the chat message is actually sent.
 */
export async function POST(req: NextRequest) {
  ensureWorkspace();
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return NextResponse.json({ error: "expected multipart/form-data with a 'files' field" }, { status: 400 });
  }
  const files = form.getAll("files").filter((f): f is File => f instanceof File);
  if (!files.length) return NextResponse.json({ error: "no files provided" }, { status: 400 });
  if (files.length > MAX_FILES) return NextResponse.json({ error: `at most ${MAX_FILES} files per message` }, { status: 400 });

  const dir = uploadsDir();
  const saved: UploadedAttachment[] = [];

  for (const file of files) {
    if (file.size > MAX_FILE_BYTES) {
      return NextResponse.json(
        { error: `"${file.name}" is ${(file.size / 1024 / 1024).toFixed(1)} MB — attachments are capped at 64 MB per file` },
        { status: 413 }
      );
    }
    const safe = safeUploadName(file.name || "file");
    const dest = path.join(dir, safe);
    const buf = Buffer.from(await file.arrayBuffer());
    await fsp.writeFile(dest, buf);

    const mime = file.type || "";
    const kind: "image" | "document" = isImageMime(mime, file.name) ? "image" : "document";
    const { text, note } = await extractText(dest, file.name, mime);

    const row = await db.attachment.create({
      data: {
        name: (file.name || "file").slice(0, 200),
        mime,
        kind,
        size: file.size,
        path: dest,
        text,
      },
    });
    saved.push({ id: row.id, name: row.name, mime: row.mime, kind, size: row.size, hasText: Boolean(text), note });
  }

  return NextResponse.json({ attachments: saved }, { status: 201 });
}
