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
  engine: string; // duckduckgo | searxng | brave | tavily | mcp | builtin
  searxngUrl: string;
  braveKey: string;
  tavilyKey: string;
  mcpUrl: string;
  mcpToken: string;
  mcpTool: string;
}

export async function getSearchConfig(): Promise<SearchConfig> {
  try {
    const rows = await db.setting.findMany({
      where: {
        key: {
          in: ["search.engine", "search.searxngUrl", "search.braveKey", "search.tavilyKey", "search.mcpUrl", "search.mcpToken", "search.mcpTool"],
        },
      },
    });
    const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    const engineRaw = map["search.engine"] || "duckduckgo";
    return {
      // "builtin" was removed as a user-facing option — old saved values and
      // unset configs resolve to the keyless DuckDuckGo engine.
      engine: engineRaw === "builtin" ? "duckduckgo" : engineRaw,
      searxngUrl: map["search.searxngUrl"] || "",
      braveKey: map["search.braveKey"] || "",
      tavilyKey: map["search.tavilyKey"] || "",
      mcpUrl: map["search.mcpUrl"] || "",
      mcpToken: map["search.mcpToken"] || "",
      mcpTool: map["search.mcpTool"] || "",
    };
  } catch {
    return { engine: "duckduckgo", searxngUrl: "", braveKey: "", tavilyKey: "", mcpUrl: "", mcpToken: "", mcpTool: "" };
  }
}

const UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";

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

// Realistic desktop UAs — rotated per attempt so a blocked fingerprint on one
// endpoint does not poison the next try.
const DDG_UAS = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
  "Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0",
];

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
  // Tried in order: html (POST form) → lite (POST form) → duckduckgo.com (GET).
  // 403/429/anomaly/captcha responses count as failures and move to the next try.
  const endpoints: Array<{ url: string; form: boolean }> = [
    { url: "https://html.duckduckgo.com/html/", form: true },
    { url: "https://lite.duckduckgo.com/lite/", form: true },
    { url: "https://duckduckgo.com/html/?q=" + encodeURIComponent(query), form: false },
  ];

  for (let i = 0; i < endpoints.length; i++) {
    const ep = endpoints[i];
    try {
      const res = await fetch(ep.url, {
        method: ep.form ? "POST" : "GET",
        headers: {
          "User-Agent": DDG_UAS[i % DDG_UAS.length],
          Accept: "text/html,application/xhtml+xml",
          "Accept-Language": "en-US,en;q=0.9",
          ...(ep.form
            ? { "Content-Type": "application/x-www-form-urlencoded", Origin: new URL(ep.url).origin, Referer: new URL(ep.url).origin + "/" }
            : {}),
        },
        body: ep.form ? new URLSearchParams({ q: query }).toString() : undefined,
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) continue;
      const html = await res.text();
      if (/anomaly|challenge|captcha/i.test(html.slice(0, 3000)) && !/result-link|result__a/.test(html)) continue;

      // Anchors: class-before-href or href-before-class; covers the lite
      // (`result-link`) and the html endpoint (`result__a`) layouts.
      const linkRe = /<a[^>]*class=["']?(?:result-link|result__a)["']?[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/g;
      const linkReRev = /<a[^>]*href=["'](https?:\/\/[^"']+)["'][^>]*class=["']?(?:result-link|result__a)["']?[^>]*>([\s\S]*?)<\/a>/g;
      const snippetRe = /class=["']?result-snippet["']?[^>]*>([\s\S]*?)<\/td>/g; // lite layout: <td>
      const snippetReHtml = /class=["']?result__snippet["']?[^>]*>([\s\S]*?)<\/a>/g; // html layout: <a>

      const collectLinks = (re: RegExp): Array<{ href: string; title: string; at: number }> => {
        const out: Array<{ href: string; title: string; at: number }> = [];
        let m: RegExpExecArray | null;
        while ((m = re.exec(html)) && out.length < num * 3) {
          let href = decodeEntities(m[1]);
          // DDG wraps urls: //duckduckgo.com/l/?uddg=<encoded>&rut=...
          const uddg = href.match(/[?&]uddg=([^&]+)/);
          if (uddg) href = decodeURIComponent(uddg[1]);
          if (href.startsWith("//")) href = "https:" + href;
          const title = stripTags(m[2]);
          if (title && href.startsWith("http")) out.push({ href, title, at: m.index });
        }
        return out;
      };
      let links = collectLinks(linkRe);
      if (!links.length) links = collectLinks(linkReRev);

      const snippets: Array<{ text: string; at: number }> = [];
      let m: RegExpExecArray | null;
      while ((m = snippetRe.exec(html))) snippets.push({ text: stripTags(m[1]), at: m.index });
      while ((m = snippetReHtml.exec(html))) snippets.push({ text: stripTags(m[1]), at: m.index });
      snippets.sort((a, b) => a.at - b.at);

      const results: WebSearchResult[] = [];
      // Pair each link with the NEXT snippet appearing after it in the document
      // (both layouts render the snippet below its link; index pairing breaks
      // when a result has no snippet).
      let s = 0;
      for (const l of links.slice(0, num)) {
        while (s < snippets.length && snippets[s].at < l.at) s++;
        const snippet = s < snippets.length ? snippets[s].text : "";
        if (s < snippets.length) s++;
        results.push({
          title: l.title,
          url: l.href,
          snippet: snippet.slice(0, 400),
          host: hostOf(l.href),
          date: "",
        });
      }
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
  if (!baseUrl) throw new Error("No SearXNG instance URL configured — set it in Settings → Web search.");
  const url = baseUrl.replace(/\/+$/, "") + "/search";
  const res = await fetch(`${url}?q=${encodeURIComponent(query)}&format=json`, {
    headers: { "User-Agent": UA, Accept: "application/json" },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    const hint =
      res.status === 403
        ? " — the instance likely blocks the JSON API. Enable \"formats: [html, json]\" in its settings.yml (Miraje's managed install does this automatically)."
        : "";
    throw new Error(`SearXNG HTTP ${res.status}${hint}`);
  }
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
  if (!res.ok) throw new Error(`Brave HTTP ${res.status}`);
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
  if (!res.ok) throw new Error(`Tavily HTTP ${res.status}`);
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

/* ------------------------------------------------------------------ */
/* MCP server (Model Context Protocol over Streamable HTTP)            */
/* Hand-rolled JSON-RPC 2.0 client — no SDK dependency.                */
/* ------------------------------------------------------------------ */

interface McpToolInfo {
  name: string;
  description?: string;
}

interface McpCacheEntry {
  tools: McpToolInfo[];
  sessionId: string;
  at: number;
}

const MCP_TOOLS_TTL = 5 * 60 * 1000;

// tools/list result per mcpUrl on globalThis (survives dev hot reloads) so the
// initialize → initialized → tools/list dance runs at most once per 5 minutes.
function mcpToolsCache(): Map<string, McpCacheEntry> {
  const g = globalThis as typeof globalThis & { __mirajeMcpTools?: Map<string, McpCacheEntry> };
  if (!g.__mirajeMcpTools) g.__mirajeMcpTools = new Map();
  return g.__mirajeMcpTools;
}

/** Parse a JSON-RPC reply: plain JSON body, or the last `data:` line of an SSE stream. */
async function readRpcMessage(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const type = res.headers.get("content-type") ?? "";
    if (type.includes("text/event-stream")) {
      const text = await res.text();
      const dataLines = text.split("\n").filter((l) => l.startsWith("data:"));
      for (let i = dataLines.length - 1; i >= 0; i--) {
        try {
          const parsed = JSON.parse(dataLines[i].slice(5).trim()) as unknown;
          if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
        } catch {
          /* try the next data line upwards */
        }
      }
      return null;
    }
    const parsed = (await res.json()) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function pickMcpTool(tools: McpToolInfo[], preferred: string): string {
  if (preferred && tools.some((t) => t.name === preferred)) return preferred;
  const match = tools.find((t) => /search|web|query|fetch/i.test(`${t.name} ${t.description ?? ""}`));
  return (match ?? tools[0])?.name ?? "";
}

async function mcpSearch(query: string, num: number, cfg: SearchConfig): Promise<WebSearchResult[]> {
  if (!cfg.mcpUrl) return [];
  try {
    const baseHeaders: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (cfg.mcpToken) {
      // Auto-prefix Bearer unless the token already carries its own scheme.
      baseHeaders.Authorization = /\s/.test(cfg.mcpToken) ? cfg.mcpToken : `Bearer ${cfg.mcpToken}`;
    }
    const post = (payload: unknown, sessionId: string): Promise<Response> =>
      fetch(cfg.mcpUrl, {
        method: "POST",
        headers: sessionId ? { ...baseHeaders, "mcp-session-id": sessionId } : baseHeaders,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(20000),
      });

    const cache = mcpToolsCache();
    const cached = cache.get(cfg.mcpUrl);
    const cacheWarm = Boolean(cached && Date.now() - cached.at < MCP_TOOLS_TTL);
    let tools = cacheWarm && cached ? cached.tools : [];
    let sessionId = cacheWarm && cached ? cached.sessionId : "";

    // initialize → notifications/initialized → tools/list (capture session id).
    const handshake = async (): Promise<{ tools: McpToolInfo[]; sessionId: string }> => {
      const initRes = await post(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "Miraje", version: "1.0.0" },
          },
        },
        ""
      );
      if (!initRes.ok && initRes.status !== 202) throw new Error(`MCP initialize HTTP ${initRes.status}`);
      const initSession = initRes.headers.get("mcp-session-id") ?? "";
      await readRpcMessage(initRes);
      try {
        // Notification — reply body/status are irrelevant by spec.
        await post({ jsonrpc: "2.0", method: "notifications/initialized" }, initSession);
      } catch {
        /* fire-and-forget */
      }
      const listRes = await post({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, initSession);
      const listMsg = await readRpcMessage(listRes);
      if (listMsg?.error) throw new Error(`MCP tools/list error`);
      const listResult = listMsg?.result as { tools?: unknown } | undefined;
      const listTools = Array.isArray(listResult?.tools) ? (listResult.tools as McpToolInfo[]) : [];
      return { tools: listTools, sessionId: initSession };
    };

    if (!cacheWarm) {
      const h = await handshake();
      tools = h.tools;
      sessionId = h.sessionId;
      cache.set(cfg.mcpUrl, { tools, sessionId, at: Date.now() });
    }

    let tool = pickMcpTool(tools, cfg.mcpTool);
    if (!tool) return [];

    const callTool = (name: string, args: Record<string, string>): Promise<Response> =>
      post({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: args } }, sessionId);

    let callRes = await callTool(tool, { query });

    // Cached session went stale → re-initialize once and retry the call.
    if (callRes.status === 404) {
      cache.delete(cfg.mcpUrl);
      const h = await handshake();
      tools = h.tools;
      sessionId = h.sessionId;
      cache.set(cfg.mcpUrl, { tools, sessionId, at: Date.now() });
      tool = pickMcpTool(tools, cfg.mcpTool) || tool;
      callRes = await callTool(tool, { query });
    }

    let callMsg = await readRpcMessage(callRes);
    // Schema complaints ("Invalid arguments", missing required fields) → retry
    // once with both common query spellings.
    if (callMsg?.error) {
      const errText = JSON.stringify(callMsg.error);
      if (/invalid arguments|required/i.test(errText)) {
        callRes = await callTool(tool, { query, q: query });
        callMsg = await readRpcMessage(callRes);
      }
    }
    if (!callMsg || callMsg.error) return [];
    const result = callMsg.result as { isError?: boolean; content?: unknown } | undefined;
    if (!result || result.isError) return [];
    const content = Array.isArray(result.content) ? (result.content as Array<{ type?: string; text?: string }>) : [];
    const text = content
      .filter((c) => c.type === "text" && typeof c.text === "string")
      .map((c) => c.text)
      .join("\n")
      .trim();
    if (!text) return [];

    // Structured payloads first (array of results, or an object with a results
    // array); plain text falls back to a single wrapped result.
    try {
      const parsed = JSON.parse(text) as unknown;
      const rows = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === "object" && Array.isArray((parsed as { results?: unknown }).results)
          ? ((parsed as { results: unknown[] }).results as unknown[])
          : null;
      if (rows) {
        const mapped = rows
          .filter((r): r is Record<string, unknown> => Boolean(r) && typeof r === "object")
          .map((r) => {
            const url = typeof r.url === "string" ? r.url : typeof r.link === "string" ? r.link : typeof r.href === "string" ? r.href : "";
            const title = typeof r.title === "string" && r.title ? r.title : typeof r.name === "string" ? r.name : url;
            if (!url && !title) return null;
            const rawSnippet =
              typeof r.snippet === "string" ? r.snippet : typeof r.content === "string" ? r.content : typeof r.description === "string" ? r.description : "";
            return {
              title: title || "Untitled",
              url,
              snippet: rawSnippet.slice(0, 400),
              host: hostOf(url),
              date: typeof r.date === "string" ? r.date : "",
            } satisfies WebSearchResult;
          })
          .filter((r): r is WebSearchResult => Boolean(r))
          .slice(0, num);
        if (mapped.length) return mapped;
      }
    } catch {
      /* not JSON → raw text below */
    }
    return [{ title: `MCP result (${tool})`, url: "", snippet: text.slice(0, 4000), host: "mcp", date: "" }];
  } catch {
    return []; // searchWeb already falls back
  }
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
/* Unified entry point                                                 */
/* ------------------------------------------------------------------ */

export async function searchWeb(
  query: string,
  num = 6,
  overrideEngine?: string,
  overrideCfg?: Partial<SearchConfig>
): Promise<{ results: WebSearchResult[]; engine: string; fellBack: boolean; error?: string }> {
  const cfg = { ...(await getSearchConfig()), ...overrideCfg };
  const engine = overrideEngine || cfg.engine;
  let results: WebSearchResult[] = [];
  let firstError = "";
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
      case "mcp":
        results = await mcpSearch(query, num, cfg);
        break;
      case "builtin":
        results = await builtinSearch(query, num);
        break;
      default:
        results = await duckduckgo(query, num);
    }
  } catch (err) {
    firstError = err instanceof Error ? err.message : String(err);
    results = [];
  }
  // No silent fallback engine: if the configured engine fails, the error is
  // surfaced honestly so the user can fix their instance/key in Settings.
  return { results, engine, fellBack: false, ...(firstError ? { error: firstError } : {}) };
}

/** Fetch a page and return readable text (direct, engine-agnostic).
    Cloudflare-challenged pages go through the automatic bypass. */
export async function fetchPageText(url: string, max = 6000): Promise<string> {
  try {
    // Cloudflare-aware fetch: identical cost for clean pages; challenged pages
    // are solved (clearance cache → pasted cookie → FlareSolverr → browser).
    let res: Response;
    try {
      const { fetchWithCloudflareBypass } = await import("./cloudflare");
      res = (await fetchWithCloudflareBypass(url, { timeoutMs: 45_000 })).res;
    } catch {
      const plain = await fetch(url, {
        headers: {
          "User-Agent": UA,
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
        },
        signal: AbortSignal.timeout(15000),
        redirect: "follow",
      });
      res = plain;
    }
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
