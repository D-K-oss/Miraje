import fs from "node:fs";
import path from "node:path";
import { dataDir, ensureDir } from "./workspace";

/**
 * Miraje Explore — the workspace file browser backend.
 *
 * Everything the Explore section does on disk: safe path resolution
 * (no escaping the workspace), directory listing with file kinds, create /
 * save / delete, and text reading for the editor.
 */

export interface ExploreEntry {
  name: string;
  path: string; // workspace-relative, forward slashes
  type: "file" | "dir";
  size: number;
  ext: string;
  kind: FileKind;
  modifiedAt: string;
}

export type FileKind =
  | "image"
  | "video"
  | "audio"
  | "pdf"
  | "text"
  | "code"
  | "archive"
  | "other";

const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "avif", "heic", "tiff"]);
const VIDEO_EXT = new Set(["mp4", "webm", "mkv", "mov", "avi", "m4v", "flv", "ts", "mpg", "mpeg", "3gp"]);
const AUDIO_EXT = new Set(["mp3", "m4a", "wav", "ogg", "opus", "flac", "aac", "wma", "mid", "midi"]);
const ARCHIVE_EXT = new Set(["zip", "rar", "7z", "tar", "gz", "tgz", "bz2", "xz", "zst", "iso", "dmg", "apk", "deb", "rpm", "exe", "msi"]);
const CODE_EXT = new Set([
  "js", "jsx", "ts", "tsx", "py", "rb", "go", "rs", "c", "h", "cpp", "hpp", "cs", "java",
  "kt", "swift", "php", "sh", "bash", "zsh", "fish", "ps1", "lua", "sql", "html", "css",
  "scss", "sass", "less", "vue", "svelte", "r", "m", "pl", "ex", "exs", "erl", "hs", "clj",
  "dart", "scala", "nim", "zig", "v", "asm", "bat", "cmd", "dockerfile", "makefile", "cmake",
  "toml", "ini", "cfg", "conf", "env", "gitignore", "tf", "tfvars", "graphql", "gql", "proto",
]);
const TEXT_EXT = new Set(["txt", "md", "markdown", "json", "xml", "yaml", "yml", "csv", "tsv", "log", "rtf", "srt", "vtt", "tex"]);

/** Languages offered in the "new file" flow: name, extension, starter template. */
export const NEW_FILE_LANGUAGES: { label: string; ext: string; template: string }[] = [
  { label: "Plain text", ext: "txt", template: "" },
  { label: "Markdown", ext: "md", template: "# Title\n\n" },
  { label: "JavaScript", ext: "js", template: "// new file\n" },
  { label: "TypeScript", ext: "ts", template: "// new file\n" },
  { label: "React (JSX)", ext: "jsx", template: "export default function Component() {\n  return <div>hello</div>;\n}\n" },
  { label: "React (TSX)", ext: "tsx", template: "export default function Component() {\n  return <div>hello</div>;\n}\n" },
  { label: "Python", ext: "py", template: "# new file\n" },
  { label: "HTML", ext: "html", template: "<!doctype html>\n<html>\n<head><meta charset=\"utf-8\"><title>Page</title></head>\n<body>\n</body>\n</html>\n" },
  { label: "CSS", ext: "css", template: "/* new file */\n" },
  { label: "Shell", ext: "sh", template: "#!/usr/bin/env bash\n" },
  { label: "JSON", ext: "json", template: "{\n  \n}\n" },
  { label: "YAML", ext: "yaml", template: "" },
  { label: "C", ext: "c", template: "#include <stdio.h>\n\nint main(void) {\n  return 0;\n}\n" },
  { label: "C++", ext: "cpp", template: "#include <iostream>\n\nint main() {\n  return 0;\n}\n" },
  { label: "Java", ext: "java", template: "public class Main {\n  public static void main(String[] args) {\n  }\n}\n" },
  { label: "Rust", ext: "rs", template: "fn main() {\n}\n" },
  { label: "Go", ext: "go", template: "package main\n\nfunc main() {\n}\n" },
  { label: "SQL", ext: "sql", template: "-- new file\n" },
  { label: "CSV", ext: "csv", template: "" },
  { label: "PDF (via AI)", ext: "pdf", template: "" },
];

export function extOf(name: string): string {
  const base = path.basename(name);
  if (/^\.(env|gitignore|dockerfile)$/i.test(base)) return base.slice(1).toLowerCase();
  if (/^(dockerfile|makefile)$/i.test(base)) return base.toLowerCase();
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

export function kindOf(name: string): FileKind {
  const ext = extOf(name);
  if (IMAGE_EXT.has(ext)) return "image";
  if (VIDEO_EXT.has(ext)) return "video";
  if (AUDIO_EXT.has(ext)) return "audio";
  if (ext === "pdf") return "pdf";
  if (CODE_EXT.has(ext)) return "code";
  if (TEXT_EXT.has(ext)) return "text";
  if (ARCHIVE_EXT.has(ext)) return "archive";
  return "other";
}

/** Is this file readable/writable as plain text in the editor? */
export function isTextKind(name: string): boolean {
  const k = kindOf(name);
  return k === "text" || k === "code";
}

/* ------------------------------- path safety ------------------------------ */

/** Resolve a workspace-relative path safely; throws on traversal/absolute. */
export function safeResolve(relPath: string): string {
  const root = dataDir();
  const norm = String(relPath ?? "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .split("/")
    .filter((seg) => seg && seg !== ".")
    .filter((seg) => seg !== "..");
  const abs = path.join(root, ...norm);
  // Defence in depth: the resolved path must sit inside the workspace root.
  if (path.relative(root, abs).startsWith("..") || path.isAbsolute(path.relative(root, abs))) {
    throw new Error("Path escapes the workspace");
  }
  return abs;
}

/** Workspace-relative display path with forward slashes ("" = root). */
export function toRel(abs: string): string {
  return path.relative(dataDir(), abs).split(path.sep).join("/");
}

/* ------------------------------- operations ------------------------------- */

function listOne(abs: string, name: string): ExploreEntry {
  const st = fs.lstatSync(abs);
  const rel = toRel(abs);
  if (st.isDirectory()) {
    return { name, path: rel, type: "dir", size: 0, ext: "", kind: "other", modifiedAt: st.mtime.toISOString() };
  }
  return {
    name,
    path: rel,
    type: "file",
    size: st.size,
    ext: extOf(name),
    kind: kindOf(name),
    modifiedAt: st.mtime.toISOString(),
  };
}

export interface ListResult {
  path: string;
  entries: ExploreEntry[];
  stats: { files: number; folders: number; bytes: number };
}

export function listDir(relPath: string): ListResult {
  ensureDir(dataDir());
  const abs = safeResolve(relPath);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
    throw new Error("Folder not found");
  }
  const names = fs.readdirSync(abs);
  const entries = names
    .filter((n) => !n.startsWith(".miraje-")) // internal markers
    .map((n) => {
      try {
        return listOne(path.join(abs, n), n);
      } catch {
        return null;
      }
    })
    .filter((x): x is ExploreEntry => x !== null)
    .sort((a, b) => {
      if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { numeric: true });
    });
  const files = entries.filter((e) => e.type === "file");
  return {
    path: toRel(abs),
    entries,
    stats: {
      files: files.length,
      folders: entries.length - files.length,
      bytes: files.reduce((acc, f) => acc + f.size, 0),
    },
  };
}

/** Create a file (with optional content) or a folder. Parent folders are made. */
export function createEntry(
  relPath: string,
  name: string,
  type: "file" | "folder",
  content = ""
): ExploreEntry {
  const clean = name.replace(/[\\/:*?"<>|]/g, "").replace(/\s+/g, " ").trim();
  if (!clean || clean.startsWith(".")) throw new Error("Invalid name");
  const parent = safeResolve(relPath);
  ensureDir(parent);
  const abs = path.join(parent, clean);
  if (fs.existsSync(abs)) throw new Error(`“${clean}” already exists here`);
  if (type === "folder") {
    fs.mkdirSync(abs);
  } else {
    fs.writeFileSync(abs, content ?? "", "utf-8");
  }
  return listOne(abs, clean);
}

/** Overwrite a text file's content (creates missing parents). */
export function saveFile(relPath: string, content: string): { size: number } {
  const abs = safeResolve(relPath);
  ensureDir(path.dirname(abs));
  fs.writeFileSync(abs, content ?? "", "utf-8");
  return { size: Buffer.byteLength(content ?? "utf-8") };
}

export function readTextFile(relPath: string): { content: string; size: number; kind: FileKind } {
  const abs = safeResolve(relPath);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
    const st = fs.statSync(abs);
    if (st.size > 4 * 1024 * 1024) throw new Error("File too large to open in the editor (4 MB text limit)");
    return { content: fs.readFileSync(abs, "utf-8"), size: st.size, kind: kindOf(abs) };
  }
  throw new Error("File not found");
}

export function deleteEntry(relPath: string): void {
  const abs = safeResolve(relPath);
  if (abs === dataDir()) throw new Error("Cannot delete the workspace root");
  if (!fs.existsSync(abs)) throw new Error("File not found");
  fs.rmSync(abs, { recursive: true, force: true });
}

export function renameEntry(relPath: string, newName: string): ExploreEntry {
  const abs = safeResolve(relPath);
  if (!fs.existsSync(abs)) throw new Error("File not found");
  const clean = newName.replace(/[\\/:*?"<>|]/g, "").replace(/\s+/g, " ").trim();
  if (!clean) throw new Error("Invalid name");
  const target = path.join(path.dirname(abs), clean);
  if (fs.existsSync(target)) throw new Error(`“${clean}” already exists`);
  fs.renameSync(abs, target);
  return listOne(target, clean);
}

/** MIME type for serving a file in the browser. */
export function mimeOf(name: string): string {
  const ext = extOf(name);
  const map: Record<string, string> = {
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
    webp: "image/webp", svg: "image/svg+xml", bmp: "image/bmp", ico: "image/x-icon",
    avif: "image/avif", heic: "image/heic", tiff: "image/tiff",
    mp4: "video/mp4", webm: "video/webm", mkv: "video/x-matroska", mov: "video/quicktime",
    m4v: "video/x-m4v", avi: "video/x-msvideo",
    mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav", ogg: "audio/ogg",
    opus: "audio/opus", flac: "audio/flac", aac: "audio/aac",
    pdf: "application/pdf",
    json: "application/json", xml: "application/xml", csv: "text/csv",
    html: "text/html", css: "text/css", js: "text/javascript", ts: "text/plain",
    md: "text/markdown", txt: "text/plain", yaml: "text/yaml", yml: "text/yaml",
  };
  return map[ext] ?? "application/octet-stream";
}

/** Language label for the AI-assist prompt + syntax highlighter. */
export function languageOf(name: string): string {
  const ext = extOf(name);
  const map: Record<string, string> = {
    js: "JavaScript", jsx: "JSX", ts: "TypeScript", tsx: "TSX", py: "Python",
    rb: "Ruby", go: "Go", rs: "Rust", c: "C", cpp: "C++", cs: "C#", java: "Java",
    kt: "Kotlin", swift: "Swift", php: "PHP", sh: "Shell", lua: "Lua", sql: "SQL",
    html: "HTML", css: "CSS", scss: "SCSS", vue: "Vue", md: "Markdown",
    json: "JSON", yaml: "YAML", txt: "plain text",
  };
  return map[ext] ?? "plain text";
}
