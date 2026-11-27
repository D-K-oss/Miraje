/**
 * E2E test: Cloudflare challenge bypass against a local mock Cloudflare site
 * (127.0.0.1:3211).
 *
 * The mock reproduces the real wall faithfully enough to exercise the whole
 * pipeline: 403 + `cf-mitigated: challenge` headers, an interstitial whose
 * Turnstile-style widget iframe lives inside a CLOSED shadow root, a cookie
 * set only when the widget is genuinely clicked, and WAF-block pages that
 * must NOT be treated as challenges.
 *
 * Run from the sandbox mirror root (needs node_modules + prisma client):
 *   bun scripts/test-cloudflare.ts
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import {
  isCloudflareChallenge,
  solveCloudflare,
  fetchWithCloudflareBypass,
  cloudflarePreparedDownload,
  cloudflareClearanceFor,
  addManualClearance,
  deleteManualClearance,
  bypassStatus,
} from "../src/lib/miraje/cloudflare";
import { downloadUrl } from "../src/lib/miraje/download";
import { smartFetch } from "../src/lib/miraje/webfetch";
import { downloadsDir } from "../src/lib/miraje/workspace";

const HOST = "127.0.0.1";
const PORT = 3211;
const BASE = `http://${HOST}:${PORT}`;

let failures = 0;
const check = (label: string, cond: boolean, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"} — ${label}${extra ? ` :: ${extra}` : ""}`);
  if (!cond) failures++;
};

/* ------------------------------ mock CF site ------------------------------ */

const INTERSTITIAL = `<!doctype html><html><head><title>Just a moment...</title>
<meta name="cf_chl_opt" content="f2a9c1"></head>
<body>
<div style="max-width:900px;margin:48px auto;font:15px system-ui">
<h2>www.mocksite.test</h2>
<h3>Checking your browser before accessing</h3>
<p>Verify you are human. This page displayed while the website validates your request.</p>
<div id="cf-turnstile"></div>
<script src="/cdn-cgi/challenge-platform/h/g/bdcb2f2f/mock" async></script>
<script>
  (function () {
    var host = document.getElementById("cf-turnstile");
    var root = host.attachShadow({ mode: "closed" });
    root.innerHTML = '<iframe src="/cdn-cgi/challenge-platform/mock-widget" style="width:300px;height:65px;border:0"></iframe>';
  })();
</script>
</div></body></html>`;

const WIDGET = `<!doctype html><html><head><title>widget</title></head><body style="margin:0">
<div id="box" style="width:300px;height:65px;background:#f2f2f2;font:13px system-ui;display:flex;align-items:center;padding:0 12px;box-sizing:border-box">
<span style="display:inline-block;width:22px;height:22px;border:2px solid #333;margin-right:10px"></span> Verify you are human
</div>
<script>
  document.addEventListener("click", function () {
    document.cookie = "cf_clearance=mock-" + Date.now().toString(36) + "; path=/";
    document.getElementById("box").style.background = "#dfd";
  }, true);
</script>
</body></html>`;

const REAL_PAGE = `<!doctype html><html><head><title>Mock Real Page</title>
<meta name="description" content="the guarded content"></head><body>
<h1>REAL-PAGE-CONTENT-778899</h1>
<p>Artifacts for this project:</p>
<a href="/guarded-file.zip">Download the model pack (zip)</a>
</body></html>`;

const ZIP_BYTES = Buffer.concat([
  Buffer.from("PK\x03\x04"),
  Buffer.alloc(2048, 7),
  Buffer.from("MOCK-ZIP-END"),
]);

function hasClearance(req: http.IncomingMessage): boolean {
  return /(?:^|;\s*)cf_clearance=mock-/.test(req.headers.cookie ?? "");
}

function challengeHeaders(): Record<string, string> {
  return {
    "content-type": "text/html; charset=UTF-8",
    "cf-mitigated": "challenge",
    server: "cloudflare",
    "cf-ray": "mock-ray-1-" + PORT,
  };
}

const server = http.createServer((req, res) => {
  const url = req.url ?? "/";
  if (url.startsWith("/cdn-cgi/challenge-platform/mock-widget")) {
    res.writeHead(200, { "content-type": "text/html; charset=UTF-8" });
    res.end(WIDGET);
    return;
  }
  if (url === "/plain") {
    res.writeHead(200, { "content-type": "text/html; charset=UTF-8" });
    res.end("<html><head><title>Plain Page</title></head><body><p>plain content, no wall</p></body></html>");
    return;
  }
  if (url === "/waf-block") {
    res.writeHead(403, { "content-type": "text/html", "cf-mitigated": "block", server: "cloudflare" });
    res.end("<html><body>error code: 1020 — access denied by WAF</body></html>");
    return;
  }
  if (url === "/guarded-file.zip") {
    if (hasClearance(req)) {
      res.writeHead(200, { "content-type": "application/zip", "content-length": String(ZIP_BYTES.length) });
      res.end(ZIP_BYTES);
    } else {
      res.writeHead(403, challengeHeaders());
      res.end(INTERSTITIAL);
    }
    return;
  }
  // /guarded (and anything else behind the "wall")
  if (hasClearance(req)) {
    res.writeHead(200, { "content-type": "text/html; charset=UTF-8" });
    res.end(REAL_PAGE);
  } else {
    res.writeHead(403, challengeHeaders());
    res.end(INTERSTITIAL);
  }
});

/* --------------------------------- tests ---------------------------------- */

async function main() {
  await new Promise<void>((resolve) => server.listen(PORT, HOST, resolve));
  console.log(`mock cloudflare site on ${BASE}\n`);

  // ---- 0) detection units ----
  const interHtml = INTERSTITIAL;
  check("detector: cf-mitigated challenge header (plain object)", isCloudflareChallenge({ status: 403, headers: { "cf-mitigated": "challenge" } }));
  check("detector: cf-mitigated challenge header (Headers)", isCloudflareChallenge({ status: 403, headers: new Headers({ "cf-mitigated": "challenge" }) }));
  check("detector: body markers + cloudflare server", isCloudflareChallenge({ status: 403, headers: { server: "cloudflare" }, body: interHtml }));
  check("detector: body markers + blocked status (no server header)", isCloudflareChallenge({ status: 503, body: interHtml }));
  check("detector: WAF block is NOT a solvable challenge", !isCloudflareChallenge({ status: 403, headers: { "cf-mitigated": "block" }, body: "error code 1020" }));
  check("detector: page merely mentioning markers (200, non-CF) is not a wall", !isCloudflareChallenge({ status: 200, headers: {}, body: "an article about the phrase just a moment in writing" }));
  check("detector: plain page", !isCloudflareChallenge({ status: 200, headers: { server: "cloudflare" }, body: REAL_PAGE }));

  // ---- 1) full bypass: fetch a guarded page (browser solve + click) ----
  const t1 = Date.now();
  const r1 = await fetchWithCloudflareBypass(`${BASE}/guarded`, { timeoutMs: 60_000 });
  const body1 = await r1.res.text().catch(() => "");
  check("fetch bypass: solved", r1.solved, r1.error ?? r1.note ?? "");
  check("fetch bypass: via browser", r1.via === "browser", `via=${r1.via}`);
  check("fetch bypass: real content served", body1.includes("REAL-PAGE-CONTENT-778899"));
  check("fetch bypass: note present", Boolean(r1.note), r1.note ?? "");
  console.log(`     (solve took ${((Date.now() - t1) / 1000).toFixed(1)}s)\n`);

  // ---- 2) clearance cache: second fetch is instant ----
  const t2 = Date.now();
  const r2 = await fetchWithCloudflareBypass(`${BASE}/guarded`, { timeoutMs: 30_000 });
  const body2 = await r2.res.text().catch(() => "");
  check("cache: second fetch reuses the clearance", r2.via === "cache", `via=${r2.via}`);
  check("cache: real content again", body2.includes("REAL-PAGE-CONTENT-778899"));
  check("cache: fast (<3s)", Date.now() - t2 < 3000, `${Date.now() - t2}ms\n`);

  // ---- 3) solveCloudflare unit: cookie + ua (cf_clearance is UA-bound) ----
  const s1 = await solveCloudflare(`${BASE}/guarded`, { ua: "Mozilla/5.0 test-ua", timeoutMs: 60_000 });
  check("solver: ok", s1.ok, s1.detail ?? "");
  check("solver: cookie contains cf_clearance", Boolean(s1.cookie && s1.cookie.includes("cf_clearance=")));
  check("solver: ua echoes the requested UA", s1.ua === "Mozilla/5.0 test-ua", s1.ua ?? "");
  check("solver: different UA re-solves (clearance is UA-bound)", s1.via === "browser", `via=${s1.via}`);

  // ---- 4) WAF block passes through untouched (no solver engaged) ----
  const r3 = await fetchWithCloudflareBypass(`${BASE}/waf-block`, { timeoutMs: 15_000 });
  const body3 = await r3.res.text().catch(() => "");
  check("waf block: status passed through", r3.res.status === 403);
  check("waf block: body intact", body3.includes("1020"));
  check("waf block: no solver engaged", r3.via === "direct" || r3.via === "cache", `via=${r3.via}`);

  // ---- 5) plain page: zero-overhead path (no solver engaged) ----
  const r4 = await fetchWithCloudflareBypass(`${BASE}/plain`, { timeoutMs: 15_000 });
  const body4 = await r4.res.text().catch(() => "");
  check("plain page: content served", body4.includes("plain content, no wall"));
  check("plain page: no solver engaged", r4.via === "direct" || r4.via === "cache", `via=${r4.via}\n`);

  // ---- 6) download path: probe → solve (download UA) → downloadUrl with cookie+ua ----
  const prep = await cloudflarePreparedDownload(`${BASE}/guarded-file.zip`);
  check("download prep: solved wall", Boolean(prep.cookie), prep.failed ?? prep.note ?? "");
  check("download prep: via browser", prep.via === "browser", `via=${prep.via}`);
  check("download prep: UA matches download.ts's fixed UA", prep.ua?.includes("Chrome/131") ?? false, prep.ua ?? "");
  check("download prep: note mentions the challenge", Boolean(prep.note?.toLowerCase().includes("cloudflare")), (prep.note ?? "").slice(0, 80));
  const dl = await downloadUrl(`${BASE}/guarded-file.zip`, "mock-model.zip", { cookie: prep.cookie, ua: prep.ua });
  check("download: saved", dl.ok, dl.error ?? "");
  const savedPath = path.join(downloadsDir(), dl.filename ?? "mock-model.zip");
  if (dl.ok && fs.existsSync(savedPath)) {
    const bytes = fs.readFileSync(savedPath);
    check("download: zip bytes intact", bytes.length === ZIP_BYTES.length && bytes[0] === 0x50 && bytes[1] === 0x4b, `${bytes.length} bytes`);
    try { fs.rmSync(savedPath, { force: true }); } catch { /* cleanup best-effort */ }
  } else {
    check("download: zip bytes intact", false, `no file at ${savedPath}`);
  }
  console.log("");

  // ---- 7) smartFetch integration: page report with cfBadge + asset ----
  const sf = await smartFetch(`${BASE}/guarded`);
  check("smartFetch: page-report mode", sf.mode === "page-report", `mode=${sf.mode}`);
  check("smartFetch: real title extracted", sf.analysis?.title === "Mock Real Page", sf.analysis?.title ?? "");
  check("smartFetch: cfBadge set", Boolean(sf.analysis?.cfBadge), sf.analysis?.cfBadge ?? "");
  check("smartFetch: summary carries the badge", sf.summary.includes("cloudflare"), sf.summary);
  const sfNote = (sf.analysis as { fetchNote?: string } | undefined)?.fetchNote ?? "";
  check("smartFetch: fetchNote explains the bypass", sfNote.toLowerCase().includes("cloudflare"), sfNote.slice(0, 90));
  check("smartFetch: zip asset extracted from the real page", sf.analysis?.assets.some((a) => a.url.includes("guarded-file.zip") && a.kind === "archive") ?? false);
  check("smartFetch: textPreview is the real content", (sf.analysis?.textPreview ?? "").includes("REAL-PAGE-CONTENT"), (sf.analysis?.textPreview ?? "").slice(0, 60));
  console.log("");

  // ---- 8) manual clearance store (DB-backed) ----
  const manualOrigin = `http://${HOST}:${PORT}`;
  const add = await addManualClearance(manualOrigin, "cf_clearance=pasted-token-xyz; __cf_bm=bm123", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/142 manual");
  check("manual: add ok", add.ok, add.error ?? "");
  const manual = await cloudflareClearanceFor(manualOrigin);
  check("manual: lookup returns the pasted cookie", manual?.cookie.includes("cf_clearance=pasted-token-xyz") ?? false);
  check("manual: lookup returns the pasted UA", manual?.ua.includes("Chrome/142 manual") ?? false);
  check("manual: source is manual", manual?.source === "manual");
  await deleteManualClearance(manualOrigin);
  const afterDelete = await cloudflareClearanceFor(manualOrigin);
  check("manual: delete removes it (browser cache may remain, manual must not)", afterDelete?.source !== "manual", JSON.stringify(afterDelete?.source));
  console.log("");

  // ---- 9) status endpoint data ----
  const status = await bypassStatus();
  check("status: browser available", status.browser.available, status.browser.path ?? "");
  check("status: xvfb/headful possible", status.browser.headful);
  check("status: stats counted solves", status.stats.solves >= 1 && status.stats.passed >= 1, JSON.stringify(status.stats));
  check("status: clearance listed", status.clearances.some((c) => c.origin === manualOrigin), status.clearances.map((c) => c.origin).join(","));

  server.close();
  console.log(`\n${failures === 0 ? "ALL TESTS PASSED" : failures + " FAILURE(S)"}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("TEST CRASH:", err);
  server.close();
  process.exit(1);
});
