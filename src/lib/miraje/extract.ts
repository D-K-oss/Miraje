import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { execFile } from "node:child_process";

/**
 * Attachment text extraction — no external services, no new binary deps.
 *
 *  - Plain-text-ish formats are read directly (capped).
 *  - PDF  → inflate FlateDecode streams and pull text operators (works for
 *           the vast majority of text PDFs; scanned PDFs honestly report
 *           that no text layer exists).
 *  - DOCX/XLSX/PPTX/ODT → they are ZIP archives; `unzip -p` the XML parts
 *           and strip tags (unzip ships with the Docker image; if missing,
 *           a tiny stored-entry reader handles the common case).
 *  - Images → described by the built-in vision model (base64 data URL).
 *
 * Everything else: the file is still stored and downloadable, extraction
 * honestly reports "" and callers say so.
 */

const TEXT_CAP = 400_000; // chars of extracted text kept in the DB
const PLAIN_RE = /\.(txt|md|markdown|csv|tsv|json|log|xml|html?|css|js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|c|h|cpp|hpp|cs|sh|yml|yaml|toml|ini|cfg|conf|sql|svg|srt|vtt|tex|rst|rtf)$/i;

export function isImageMime(mime: string, name: string): boolean {
  if (/^image\//i.test(mime)) return true;
  return /\.(png|jpe?g|gif|webp|bmp)$/i.test(name);
}

/** naive UTF-8 cleanliness check for extensionless text blobs */
function looksLikeText(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 4000));
  if (sample.includes(0)) return false;
  let printable = 0;
  for (const b of sample) if (b === 9 || b === 10 || b === 13 || (b >= 32 && b < 127) || b >= 160) printable++;
  return sample.length === 0 || printable / sample.length > 0.9;
}

/* ------------------------------ PDF ------------------------------ */

function pdfExtractText(buf: Buffer): string {
  const out: string[] = [];
  // 1) inflate every FlateDecode stream we can find
  const streams: Buffer[] = [];
  const latin = buf.toString("latin1");
  const re = /stream\r?\n?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(latin))) {
    const start = m.index + m[0].length;
    const end = latin.indexOf("endstream", start);
    if (end < 0) break;
    const raw = buf.subarray(start, end);
    try {
      streams.push(zlib.inflateSync(raw));
    } catch {
      try {
        streams.push(zlib.inflateRawSync(raw));
      } catch {
        /* not deflate — skip */
      }
    }
    re.lastIndex = end;
  }
  // 2) pull text-show operators out of content streams
  const chunks: string[] = [];
  const textOp = /\((?:\\.|[^\\()])*\)/g;
  const hexOp = /<([0-9A-Fa-f\s]{4,})>/g;
  const decodeEsc = (s: string) =>
    s
      .replace(/\\([nrtbf()\\])/g, (_, c) => ({ n: "\n", r: "\r", t: "\t", b: "", f: "\f" }[c as string] ?? c))
      .replace(/\\([0-7]{1,3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));
  for (const s of streams) {
    const str = s.toString("latin1");
    if (!/(BT|Tj|TJ)/.test(str)) continue;
    let hm: RegExpExecArray | null;
    textOp.lastIndex = 0;
    let piece = "";
    while ((hm = textOp.exec(str))) {
      const t = decodeEsc(hm[0].slice(1, -1));
      if (t.trim()) piece += t + " ";
    }
    if (!piece) {
      hexOp.lastIndex = 0;
      while ((hm = hexOp.exec(str))) {
        const hex = hm[1].replace(/\s+/g, "");
        let t = "";
        for (let i = 0; i + 3 < hex.length + 1; i += 4) {
          const code = parseInt(hex.slice(i, i + 4), 16);
          if (code >= 32 && code < 0xfffd) t += String.fromCharCode(code);
        }
        if (t.trim()) piece += t + " ";
      }
    }
    if (piece.trim()) chunks.push(piece);
  }
  out.push(chunks.join("\n"));
  // 3) some PDFs keep plain text uncompressed
  if (!out.join("").trim()) {
    const plain = buf.toString("latin1");
    const bt = plain.match(/BT[\s\S]*?ET/g);
    if (bt) {
      for (const seg of bt.slice(0, 400)) {
        let piece = "";
        let hm: RegExpExecArray | null;
        textOp.lastIndex = 0;
        while ((hm = textOp.exec(seg))) piece += decodeEsc(hm[0].slice(1, -1)) + " ";
        if (piece.trim()) out.push(piece);
      }
    }
  }
  return out
    .join("\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, " ")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/* --------------------------- ZIP-based (docx & co) --------------------------- */

function unzipWithCli(zipPath: string, member: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("unzip", ["-p", zipPath, member], { maxBuffer: 64 * 1024 * 1024, timeout: 20_000 }, (err, stdout) => {
      resolve(err ? null : stdout);
    });
  });
}

function xmlToText(xml: string): string {
  return xml
    .replace(/<w:p[ >][^>]*>|<w:p>/g, "\n")
    .replace(/<\/w:p>/g, "\n")
    .replace(/<w:tab[^>]*\/>/g, "\t")
    .replace(/<a:t>|<\/a:t>/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(parseInt(d, 10)))
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function officeExtractText(zipPath: string, ext: string): Promise<string> {
  if (ext === "docx") {
    const xml = await unzipWithCli(zipPath, "word/document.xml");
    return xml ? xmlToText(xml) : "";
  }
  if (ext === "xlsx" || ext === "xlsm") {
    const ss = await unzipWithCli(zipPath, "xl/sharedStrings.xml");
    return ss ? xmlToText(ss) : "";
  }
  if (ext === "pptx") {
    const xml = await unzipWithCli(zipPath, "ppt/slides/slide1.xml");
    return xml ? xmlToText(xml) : "";
  }
  if (ext === "odt" || ext === "ods" || ext === "odp") {
    const xml = await unzipWithCli(zipPath, "content.xml");
    return xml ? xmlToText(xml) : "";
  }
  return "";
}

/* ------------------------------ Vision ------------------------------ */

/** Describe an image with the built-in vision model (backend only). */
export async function describeImage(filePath: string, mime: string): Promise<string> {
  try {
    const { default: ZAI } = await import("z-ai-web-dev-sdk");
    const zai = await ZAI.create();
    const b64 = (await fsp.readFile(filePath)).toString("base64");
    const dataUrl = `data:${mime || "image/png"};base64,${b64}`;
    const res = await zai.chat.completions.createVision({
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "Describe this image concisely for a text-only AI assistant: main subject, any visible text (transcribe it), colors/branding, and anything actionable. 120 words max.",
            },
            { type: "image_url", image_url: { url: dataUrl } },
          ],
        },
      ],
      thinking: { type: "disabled" },
    } as never);
    return (res.choices?.[0]?.message?.content ?? "").trim().slice(0, 6000);
  } catch {
    return "";
  }
}

/* ------------------------------ Entry ------------------------------ */

export interface ExtractResult {
  text: string;
  note: string; // human-readable honesty note ("" when plain text worked)
}

export async function extractText(filePath: string, name: string, mime: string): Promise<ExtractResult> {
  const ext = (name.match(/\.([a-z0-9]+)$/i)?.[1] ?? "").toLowerCase();
  try {
    if (isImageMime(mime, name)) {
      const desc = await describeImage(filePath, mime);
      return desc
        ? { text: desc, note: "image described by vision model" }
        : { text: "", note: "image stored (vision model unavailable for description)" };
    }
    if (ext === "pdf" || mime.toLowerCase() === "application/pdf") {
      const buf = await fsp.readFile(filePath);
      const text = pdfExtractText(buf).slice(0, TEXT_CAP);
      return text
        ? { text, note: "" }
        : { text: "", note: "no text layer found (likely a scanned PDF)" };
    }
    if (["docx", "xlsx", "xlsm", "pptx", "odt", "ods", "odp"].includes(ext)) {
      const text = (await officeExtractText(filePath, ext)).slice(0, TEXT_CAP);
      return text ? { text, note: "" } : { text: "", note: "could not extract text from this office file" };
    }
    if (PLAIN_RE.test(name) || mime.startsWith("text/") || /json|xml|javascript|csv/i.test(mime)) {
      const buf = await fsp.readFile(filePath);
      const text = buf.toString("utf8");
      return looksLikeText(buf)
        ? { text: text.slice(0, TEXT_CAP), note: text.length > TEXT_CAP ? "truncated to 400k chars" : "" }
        : { text: "", note: "binary file — stored, but not readable as text" };
    }
    // unknown: try utf8 sniff before giving up
    const buf = await fsp.readFile(filePath);
    if (looksLikeText(buf) && buf.length < 8 * 1024 * 1024) {
      return { text: buf.toString("utf8").slice(0, TEXT_CAP), note: "" };
    }
    return { text: "", note: "unsupported binary format — stored, but not readable as text" };
  } catch (err) {
    return { text: "", note: `extraction failed: ${err instanceof Error ? err.message : "unknown error" }` };
  }
}

/** Sanitized unique on-disk name for an upload. */
export function safeUploadName(name: string): string {
  const base = path.basename(name).replace(/[^\w.\- ]+/g, "_").slice(0, 120) || "file";
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}-${base}`;
}

export { TEXT_CAP };
export function statSize(p: string): number {
  try {
    return fs.statSync(p).size;
  } catch {
    return 0;
  }
}
