import { db } from "@/lib/db";

/**
 * Lightweight lexical retrieval over the user's document library
 * (Documents tab) and chat attachments. SQLite has no vector extension,
 * so Miraje scores ~1200-char chunks by term frequency with title boosts
 * and phrase bonuses — fast, deterministic and honest (no fake "AI search").
 */

export interface DocChunk {
  ref: string; // citation label, e.g. "D1"
  sourceId: string; // document or attachment id
  title: string;
  origin: "document" | "attachment";
  score: number;
  text: string; // the chunk itself
}

const STOP = new Set(
  ("a an and are as at be but by for from has have how i in is it its of on or that the this to was what when where which who why will with you your do does did me my we our".split(
    " "
  ))
);

function tokenize(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s'-]+/gu, " ")
    .split(/\s+/)
    .map((w) => w.replace(/^['-]+|['-]+$/g, ""))
    .filter((w) => w.length > 1 && !STOP.has(w));
}

function chunkText(text: string, size = 1200, overlap = 150): string[] {
  const clean = text.replace(/\r/g, "").trim();
  if (clean.length <= size) return clean ? [clean] : [];
  const paras = clean.split(/\n{2,}/);
  const chunks: string[] = [];
  let cur = "";
  for (const p of paras) {
    if ((cur + "\n\n" + p).length > size && cur) {
      chunks.push(cur);
      cur = cur.slice(Math.max(0, cur.length - overlap)) + "\n\n" + p;
    } else {
      cur = cur ? cur + "\n\n" + p : p;
    }
    while (cur.length > size * 1.6) {
      chunks.push(cur.slice(0, size));
      cur = cur.slice(size - overlap);
    }
  }
  if (cur.trim()) chunks.push(cur);
  return chunks;
}

function scoreChunk(chunk: string, title: string, tokens: string[], phrases: string[]): number {
  const lower = chunk.toLowerCase();
  const titleLower = title.toLowerCase();
  let score = 0;
  for (const t of tokens) {
    let n = 0;
    let idx = lower.indexOf(t);
    while (idx !== -1 && n < 12) {
      n++;
      idx = lower.indexOf(t, idx + t.length);
    }
    if (n > 0) score += 1 + Math.log(n) * 0.6;
  }
  if (titleLower) {
    for (const t of tokens) if (titleLower.includes(t)) score += 2.5;
  }
  for (const p of phrases) {
    if (p.length > 5 && lower.includes(p)) score += 6;
  }
  // slight preference for chunks that aren't tiny
  score += Math.min(1.5, chunk.length / 800);
  return score;
}

export interface RetrieveOptions {
  limit?: number;
  includeAttachments?: boolean;
}

/**
 * Retrieve the best-matching chunks for a query.
 * Citations are labelled D1..Dn in the order returned.
 */
export async function retrieveDocs(query: string, opts: RetrieveOptions = {}): Promise<DocChunk[]> {
  const limit = opts.limit ?? 4;
  const tokens = tokenize(query);
  if (!tokens.length) return [];
  const phrases = query
    .toLowerCase()
    .split(/[,.!?;\n]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 5)
    .slice(0, 4);

  type Cand = { sourceId: string; title: string; origin: "document" | "attachment"; chunk: string };
  const cands: Cand[] = [];

  try {
    const docs = await db.document.findMany({
      select: { id: true, title: true, content: true },
      orderBy: { updatedAt: "desc" },
      take: 300,
    });
    for (const d of docs) {
      if (!d.content.trim()) continue;
      for (const chunk of chunkText(d.content)) cands.push({ sourceId: d.id, title: d.title, origin: "document", chunk });
    }
  } catch {
    /* documents table unavailable */
  }

  if (opts.includeAttachments !== false) {
    try {
      const atts = await db.attachment.findMany({
        where: { kind: "document", text: { not: "" } },
        select: { id: true, name: true, text: true },
        orderBy: { createdAt: "desc" },
        take: 200,
      });
      for (const a of atts) {
        for (const chunk of chunkText(a.text)) cands.push({ sourceId: a.id, title: a.name, origin: "attachment", chunk });
      }
    } catch {
      /* attachments table unavailable */
    }
  }
  if (!cands.length) return [];

  const scored: DocChunk[] = [];
  for (const c of cands) {
    const score = scoreChunk(c.chunk, c.title, tokens, phrases);
    if (score > 2) scored.push({ ref: "", sourceId: c.sourceId, title: c.title, origin: c.origin, score, text: c.chunk });
  }
  scored.sort((a, b) => b.score - a.score);

  // keep the best chunk per source unless we have fewer sources than limit
  const best: DocChunk[] = [];
  const seenSources = new Set<string>();
  for (const s of scored) {
    if (best.length >= limit) break;
    if (seenSources.has(s.sourceId)) continue;
    seenSources.add(s.sourceId);
    best.push(s);
  }
  if (best.length < limit) {
    for (const s of scored) {
      if (best.length >= limit) break;
      if (best.includes(s)) continue;
      best.push(s);
    }
  }
  best.forEach((c, i) => (c.ref = `D${i + 1}`));
  return best.slice(0, limit);
}

/** Compact prompt block for the retrieved chunks. */
export function formatDocContext(chunks: DocChunk[]): string {
  if (!chunks.length) return "";
  const body = chunks
    .map((c) => `[${c.ref}] ${c.title} (${c.origin}):\n${c.text.slice(0, 1400)}`)
    .join("\n\n");
  return (
    `User's document library — best-matching excerpts for the question. ` +
    `When you use one, cite it inline as [D1], [D2], … exactly like web citations:\n\n${body}`
  );
}
