import { db } from "@/lib/db";
import { llmComplete, webSearch, readPageText } from "./server";
import type { ResearchSource } from "./types";

const DEPTH = {
  quick: { searches: 2, readPages: 0, words: "400-700" },
  standard: { searches: 3, readPages: 1, words: "800-1400" },
  deep: { searches: 4, readPages: 3, words: "1500-2500" },
} as const;

type Depth = keyof typeof DEPTH;

async function setProgress(id: string, progress: string) {
  await db.research.update({ where: { id }, data: { progress } }).catch(() => {});
}

export async function runResearch(id: string, query: string, depth: string): Promise<void> {
  const cfg = DEPTH[(depth as Depth) in DEPTH ? (depth as Depth) : "standard"];
  const sources: ResearchSource[] = [];

  try {
    // 1) Plan focused sub-questions
    await setProgress(id, "Planning search angles…");
    let subQueries: string[] = [];
    try {
      const plan = await llmComplete(
        [
          {
            role: "system",
            content:
              'Given a research topic, produce exactly ' + cfg.searches + ' diverse, focused web-search queries that together cover it well. Return ONLY a JSON array of strings, e.g. ["query one","query two"].',
          },
          { role: "user", content: query },
        ],
        { thinking: false }
      );
      const parsed = JSON.parse(plan.replace(/```json|```/g, "").trim());
      if (Array.isArray(parsed)) {
        subQueries = parsed.map(String).slice(0, cfg.searches);
      }
    } catch {
      /* fall back below */
    }
    if (!subQueries.length) subQueries = [query, ...alternativeAngles(query).slice(0, cfg.searches - 1)];
    subQueries = Array.from(new Set([query, ...subQueries])).slice(0, cfg.searches);

    // 2) Search the web for each angle
    for (let i = 0; i < subQueries.length; i++) {
      await setProgress(id, `Searching (${i + 1}/${subQueries.length}): "${subQueries[i]}"`);
      try {
        const results = await webSearch(subQueries[i], 6);
        for (const r of results) {
          if (r.url && !sources.some((s) => s.url === r.url)) {
            sources.push({ title: r.title, url: r.url, snippet: r.snippet });
          }
        }
      } catch {
        /* keep going */
      }
    }

    if (!sources.length) throw new Error("No web results found for this topic");

    // 3) Optionally read the most promising pages in full
    const top = sources.slice(0, Math.min(6, sources.length));
    for (let i = 0; i < cfg.readPages && i < top.length; i++) {
      await setProgress(id, `Reading source ${i + 1} of ${Math.min(cfg.readPages, top.length)}…`);
      const text = await readPageText(top[i].url);
      if (text) {
        top[i].snippet = (top[i].snippet + "\n\n" + text).slice(0, 3500);
      }
    }

    // 4) Synthesize the report with citations
    await setProgress(id, "Synthesizing report…");
    const contextBlock = top
      .map((s, i) => `[${i + 1}] ${s.title} — ${s.url}\n${s.snippet}`)
      .join("\n\n---\n\n");

    const report = await llmComplete(
      [
        {
          role: "system",
          content:
            `You are Miraje's deep-research analyst. Write a rigorous, well-structured Markdown research report on the topic, grounded ONLY in the provided sources. Length: ${cfg.words} words. ` +
            "Structure: a short executive summary (2-3 sentences), then thematic sections with ## headings, then a '## Takeaways' bullet list, then '## Sources' listing the cited URLs. " +
            "Cite claims inline using [n] markers matching the source numbers. Be precise; flag disagreements between sources; note information gaps.",
        },
        { role: "user", content: `Topic: ${query}\n\nSources:\n\n${contextBlock}` },
      ],
      { thinking: false }
    );

    await db.research.update({
      where: { id },
      data: {
        status: "done",
        progress: "",
        report,
        sources: JSON.stringify(top),
        updatedAt: new Date(),
      },
    });
  } catch (err) {
    await db.research
      .update({
        where: { id },
        data: {
          status: "error",
          progress: "",
          sources: JSON.stringify(sources),
          report: "",
          updatedAt: new Date(),
        },
      })
      .catch(() => {});
    throw err;
  }
}

function alternativeAngles(query: string): string[] {
  return [
    `${query} explained`,
    `${query} latest developments 2025`,
    `${query} criticism and limitations`,
    `${query} practical applications`,
  ];
}
