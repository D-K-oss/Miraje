import { NextRequest, NextResponse } from "next/server";
import {
  listDir,
  createEntry,
  saveFile,
  readTextFile,
  deleteEntry,
  renameEntry,
  NEW_FILE_LANGUAGES,
} from "@/lib/miraje/explore";

export const dynamic = "force-dynamic";

/** GET ?path= — list a workspace folder. */
export async function GET(req: NextRequest) {
  const path = req.nextUrl.searchParams.get("path") ?? "";
  try {
    return NextResponse.json(listDir(path));
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Could not list the folder" },
      { status: 400 }
    );
  }
}

/**
 * POST — create a file or folder.
 * Body: { path, name, type: "file" | "folder", language?, content? }
 * `language` picks a starter template from NEW_FILE_LANGUAGES.
 */
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "invalid body" }, { status: 400 });
  }
  const b = body as Record<string, unknown>;
  const dir = typeof b.path === "string" ? b.path : "";
  const name = typeof b.name === "string" ? b.name : "";
  const type = b.type === "folder" ? "folder" : "file";
  if (!name.trim()) return NextResponse.json({ error: "a name is required" }, { status: 400 });
  let content = typeof b.content === "string" ? b.content : "";
  if (type === "file" && !content && typeof b.language === "string") {
    const tpl = NEW_FILE_LANGUAGES.find((l) => l.label === b.language);
    if (tpl) content = tpl.template;
  }
  try {
    const entry = createEntry(dir, name, type, content);
    return NextResponse.json({ entry });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Could not create it" },
      { status: 400 }
    );
  }
}

/** PUT — save a file's text content. Body: { path, content } */
export async function PUT(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const b = (body ?? {}) as Record<string, unknown>;
  if (typeof b.path !== "string" || typeof b.content !== "string") {
    return NextResponse.json({ error: "path and content are required" }, { status: 400 });
  }
  try {
    const saved = saveFile(b.path, b.content);
    return NextResponse.json({ ok: true, ...saved });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Could not save the file" },
      { status: 400 }
    );
  }
}

/** PATCH — read a text file OR rename an entry.
 *  Body: { action: "read", path } | { action: "rename", path, name } */
export async function PATCH(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const b = (body ?? {}) as Record<string, unknown>;
  if (b.action === "read" && typeof b.path === "string") {
    try {
      const file = readTextFile(b.path);
      return NextResponse.json(file);
    } catch (err) {
      return NextResponse.json(
        { error: err instanceof Error ? err.message : "Could not read the file" },
        { status: 400 }
      );
    }
  }
  if (b.action === "rename" && typeof b.path === "string" && typeof b.name === "string") {
    try {
      const entry = renameEntry(b.path, b.name);
      return NextResponse.json({ entry });
    } catch (err) {
      return NextResponse.json(
        { error: err instanceof Error ? err.message : "Could not rename" },
        { status: 400 }
      );
    }
  }
  return NextResponse.json({ error: "unknown action" }, { status: 400 });
}

/** DELETE ?path= — remove a file or folder (recursive). */
export async function DELETE(req: NextRequest) {
  const path = req.nextUrl.searchParams.get("path") ?? "";
  if (!path) return NextResponse.json({ error: "path is required" }, { status: 400 });
  try {
    deleteEntry(path);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Could not delete" },
      { status: 400 }
    );
  }
}
