import { db } from "@/lib/db";
import { getZai } from "./zai-engine";

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
  host: string;
  date: string;
}

/* ------------------------------------------------------------------ */
/* Settings access                                                     */
/* ------------------------------------------------------------------ */

export interface SearchConfig {
  engine: string; // duckduckgo | searxng | brave | tavily | builtin
  searxngUrl: string;
  braveKey: string;
  tavilyKey: string;
}

export async function getSearchConfig(): Promise<SearchConfig> {
  try {
    const rows = await db.setting.findMany({
      where: { key: { in: ["search.engine", "search.searxngUrl", "search.braveKey", "search.tavilyKey"] } },
    });
    const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    return {
      engine: map["search.engine"] || "duckduckgo",
      searxngUrl: map["search.searxngUrl"] || "",
      braveKey: map["search.braveKey"] || "",
      tavilyKey: map["search.tavilyKey"] || "",
    };
  } catch {
    return { engine: "duckduckgo", searxngUrl: "", braveKey: "", tavilyKey: "" };
  }
}

const UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/* ------------------------------------------------------------------ */
/* DuckDuckGo (default — no API key needed)                            */
/* ------------------------------------------------------------------ */

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)));
}

function stripTags(s: string): string {
  return decodeEntities(s.replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();
}

async function duckduckgo(query: string, num: number): Promise<WebSearchResult[]> {
  // Endpoint 1: the lite HTML endpoint via POST form.
  const endpoints: Array<{ url: string; form: boolean }> = [
    { url: "https://lite.duckduckgo.com/lite/", form: true },
    { url: "https://html.duckduckgo.com/html/?q=" + encodeURIComponent(query), form: false },
  ];

  for (const ep of endpoints) {
    try {
      const res = await fetch(ep.url, {
        method: ep.form ? "POST" : "GET",
        headers: {
          "User-Agent": UA,
          Accept: "text/html,application/xhtml+xml",
          "Accept-Language": "en-US,en;q=0.9",
          ...(ep.form
            ? { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://lite.duckduckgo.com", Referer: "https://lite.duckduckgo.com/" }
            : {}),
        },
        body: ep.form ? new URLSearchParams({ q: query }).toString() : undefined,
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) continue;
      const html = await res.text();
      if (/anomaly|challenge|captcha/i.test(html.slice(0, 3000)) && !html.includes("result-link")) continue;

      const results: WebSearchResult[] = [];
      // lite layout: <a rel="nofollow" href="URL" class='result-link'>TITLE</a> ... <td class='result-snippet'>SNIP</td>
      const linkRe = /<a[^>]*class=["']?result-link["']?[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/g;
      const plainRe = /<a[^>]*href=["'](https?:\/\/[^"']+)["'][^>]*class=["']?result-link["']?[^>]*>([\s\S]*?)<\/a>/g;
      const snippetRe = /class=["']?result-snippet["']?[^>]*>([\s\S]*?)<\/td>/g;

      const links: Array<{ href: string; title: string }> = [];
      let m: RegExpExecArray | null;
      const re = html.match(/result-link/g) ? linkRe : plainRe;
      while ((m = re.exec(html)) && links.length < num * 2) {
        let href = decodeEntities(m[1]);
        // DDG wraps urls: //duckduckgo.com/l/?uddg=<encoded>&rut=...
        const uddg = href.match(/[?&]uddg=([^&]+)/);
        if (uddg) href = decodeURIComponent(uddg[1]);
        if (href.startsWith("//")) href = "https:" + href;
        const title = stripTags(m[2]);
        if (title && href.startsWith("http")) links.push({ href, title });
      }

      const snippets: string[] = [];
      while ((m = snippetRe.exec(html))) snippets.push(stripTags(m[1]));

      links.slice(0, num).forEach((l, i) => {
        results.push({
          title: l.title,
          url: l.href,
          snippet: (snippets[i] ?? "").slice(0, 400),
          host: hostOf(l.href),
          date: "",
        });
      });
      if (results.length) return results;
    } catch {
      /* try next endpoint */
    }
  }
  return [];
}

/* ------------------------------------------------------------------ */
/* Alternative engines                                                 */
/* ------------------------------------------------------------------ */

async function searxng(query: string, num: number, baseUrl: string): Promise<WebSearchResult[]> {
  if (!baseUrl) return [];
  const url = baseUrl.replace(/\/+$/, "") + "/search";
  const res = await fetch(`${url}?q=${encodeURIComponent(query)}&format=json`, {
    headers: { "User-Agent": UA, Accept: "application/json" },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) return [];
  const data = (await res.json()) as { results?: Array<{ title?: string; url?: string; content?: string }> };
  return (data.results ?? [])
    .filter((r) => r.url)
    .slice(0, num)
    .map((r) => ({
      title: r.title ?? r.url ?? "Untitled",
      url: r.url ?? "",
      snippet: (r.content ?? "").slice(0, 400),
      host: hostOf(r.url ?? ""),
      date: "",
    }));
}

async function brave(query: string, num: number, key: string): Promise<WebSearchResult[]> {
  if (!key) return [];
  const res = await fetch(
    `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${num}`,
    {
      headers: { Accept: "application/json", "X-Subscription-Token": key, "User-Agent": UA },
      signal: AbortSignal.timeout(10000),
    }
  );
  if (!res.ok) return [];
  const data = (await res.json()) as { web?: { results?: Array<{ title?: string; url?: string; description?: string; age?: string }> } };
  return (data.web?.results ?? [])
    .filter((r) => r.url)
    .slice(0, num)
    .map((r) => ({
      title: r.title ?? r.url ?? "Untitled",
      url: r.url ?? "",
      snippet: (r.description ?? "").replace(/<[^>]*>/g, "").slice(0, 400),
      host: hostOf(r.url ?? ""),
      date: r.age ?? "",
    }));
}

async function tavily(query: string, num: number, key: string): Promise<WebSearchResult[]> {
  if (!key) return [];
  const res = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_key: key, query, max_results: num }),
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) return [];
  const data = (await res.json()) as { results?: Array<{ title?: string; url?: string; content?: string }> };
  return (data.results ?? [])
    .filter((r) => r.url)
    .slice(0, num)
    .map((r) => ({
      title: r.title ?? r.url ?? "Untitled",
      url: r.url ?? "",
      snippet: (r.content ?? "").slice(0, 400),
      host: hostOf(r.url ?? ""),
      date: "",
    }));
}

async function builtinSearch(query: string, num: number): Promise<WebSearchResult[]> {
  const zai = await getZai();
  const results = (await zai.functions.invoke("web_search", { query, num })) as Array<{
    name?: string;
    url?: string;
    snippet?: string;
    host_name?: string;
    date?: string;
  }>;
  return (results ?? [])
    .filter((r) => r.url)
    .map((r) => ({
      title: r.name ?? r.url ?? "Untitled",
      url: r.url ?? "",
      snippet: (r.snippet ?? "").slice(0, 400),
      host: r.host_name ?? "",
      date: r.date ?? "",
    }));
}

/* ------------------------------------------------------------------ */
/* Unified entry point — configured engine first, builtin fallback     */
/* ------------------------------------------------------------------ */

export async function searchWeb(
  query: string,
  num = 6,
  overrideEngine?: string
): Promise<{ results: WebSearchResult[]; engine: string; fellBack: boolean }> {
  const cfg = await getSearchConfig();
  const engine = overrideEngine || cfg.engine;
  let results: WebSearchResult[] = [];
  try {
    switch (engine) {
      case "duckduckgo":
        results = await duckduckgo(query, num);
        break;
      case "searxng":
        results = await searxng(query, num, cfg.searxngUrl);
        break;
      case "brave":
        results = await brave(query, num, cfg.braveKey);
        break;
      case "tavily":
        results = await tavily(query, num, cfg.tavilyKey);
        break;
      case "builtin":
        results = await builtinSearch(query, num);
        break;
      default:
        results = await duckduckgo(query, num);
    }
  } catch {
    results = [];
  }
  if (results.length === 0 && engine !== "builtin") {
    // Guaranteed fallback so search never comes back empty-handed.
    try {
      results = await builtinSearch(query, num);
      if (results.length) return { results, engine: "builtin", fellBack: true };
    } catch {
      /* nothing else to try */
    }
  }
  return { results, engine, fellBack: false };
}

/** Fetch a page and return readable text (direct, engine-agnostic). */
export async function fetchPageText(url: string, max = 6000): Promise<string> {
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": UA, Accept: "text/html,*/*" },
      signal: AbortSignal.timeout(15000),
      redirect: "follow",
    });
    if (!res.ok) return "";
    const type = res.headers.get("content-type") ?? "";
    if (!/text\/html|text\/plain|application\/xml|json/.test(type)) return "";
    const html = await res.text();
    // Extract readable text: drop scripts/styles, tags, collapse whitespace.
    const text = html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
      .replace(/<[^>]*>/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#x27;|&#39;/g, "'")
      .replace(/&nbsp;/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    return text.slice(0, max);
  } catch {
    return "";
  }
}
