import { NextRequest, NextResponse } from "next/server";
import fsp from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import {
  avatarAbsolutePath,
  getAllPersonas,
  getPersonaAvatar,
  removePersonaAvatar,
  setPersonaAvatar,
  PersonaError,
} from "@/lib/miraje/personas";
import { avatarsDir, ensureDir } from "@/lib/miraje/workspace";

export const dynamic = "force-dynamic";

const MAX_AVATAR_BYTES = 8 * 1024 * 1024; // 8 MB

const MIME_TO_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

function extOf(mime: string, name: string): string {
  const byMime = MIME_TO_EXT[mime.toLowerCase()];
  if (byMime) return byMime;
  const dot = name.lastIndexOf(".");
  if (dot >= 0 && dot < name.length - 1) {
    const ext = name.slice(dot + 1).toLowerCase();
    if (["png", "jpg", "jpeg", "webp", "gif"].includes(ext)) return ext === "jpeg" ? "jpg" : ext;
  }
  return "png";
}

/**
 * GET /api/personas/[id]/avatar — serve the persona's profile picture.
 * The URL carries ?v=<token> which changes on every re-upload, so responses
 * are cacheable immutably.
 */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const meta = await getPersonaAvatar(id);
  if (!meta) return new NextResponse("Not found", { status: 404 });
  try {
    const buf = await fsp.readFile(avatarAbsolutePath(meta));
    const ext = meta.file.split(".").pop()?.toLowerCase() ?? "png";
    const mime = ext === "jpg" ? "image/jpeg" : `image/${ext}`;
    return new NextResponse(new Uint8Array(buf), {
      headers: {
        "Content-Type": mime,
        "Cache-Control": "public, max-age=31536000, immutable",
      },
    });
  } catch {
    return new NextResponse("Not found", { status: 404 });
  }
}

/**
 * POST /api/personas/[id]/avatar — multipart/form-data with an image "file"
 * field. Saves the picture under <data>/avatars and (re)binds it to the
 * persona. Works for built-in and custom personas alike.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    const all = await getAllPersonas();
    if (!all.some((p) => p.id === id)) throw new PersonaError("Persona not found", 404);

    let form: FormData;
    try {
      form = await req.formData();
    } catch {
      return NextResponse.json({ error: "expected multipart/form-data with a 'file' image field" }, { status: 400 });
    }
    const file = form.get("file");
    if (!(file instanceof File)) {
      return NextResponse.json({ error: "expected multipart/form-data with a 'file' image field" }, { status: 400 });
    }
    const mime = (file.type || "").toLowerCase();
    if (mime && !mime.startsWith("image/")) {
      return NextResponse.json({ error: "Profile pictures must be images (PNG, JPG, WebP, GIF)" }, { status: 400 });
    }
    if (!file.name && !mime) {
      return NextResponse.json({ error: "could not determine the image type" }, { status: 400 });
    }
    if (file.size === 0) return NextResponse.json({ error: "the file is empty" }, { status: 400 });
    if (file.size > MAX_AVATAR_BYTES) {
      return NextResponse.json(
        { error: `"${file.name}" is ${(file.size / 1024 / 1024).toFixed(1)} MB — profile pictures are capped at 8 MB` },
        { status: 413 }
      );
    }

    ensureDir(avatarsDir());
    const token = randomBytes(8).toString("hex");
    const fileName = `${id.slice(0, 40).replace(/[^\w-]+/g, "_")}-${token}.${extOf(mime, file.name || "")}`;
    const abs = path.join(avatarsDir(), fileName);
    await fsp.writeFile(abs, Buffer.from(await file.arrayBuffer()));

    const rel = `avatars/${fileName}`;
    await setPersonaAvatar(id, rel, token);
    return NextResponse.json({ ok: true, avatarUrl: `/api/personas/${id}/avatar?v=${token}` }, { status: 201 });
  } catch (err) {
    if (err instanceof PersonaError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not save the picture" }, { status: 500 });
  }
}

/** DELETE /api/personas/[id]/avatar — remove the persona's picture. */
export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const removed = await removePersonaAvatar(id);
  return NextResponse.json({ ok: true, removed });
}
