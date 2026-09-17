/**
 * E2E verification for the download-limit removal (Task 17).
 *
 * Phases (pick with argv[2], default "all"):
 *   big    — unlimited mode downloads a sparse 580 MB .blend (the user's case:
 *            the old 512 MB cap refused exactly this) and the byte count matches
 *   huge   — a file claiming 10 TB is refused by the DISK-SPACE guard, not an
 *            artificial cap ("Not enough disk space")
 *   small  — a 2 MB file downloads fine
 *   stall  — server stops sending mid-download; the STALL detector (90 s)
 *            aborts with an actionable message instead of hanging forever
 *
 * Cap mode: run the script with MIRAJE_MAX_DOWNLOAD_MB=1 to verify an
 * explicitly configured cap still refuses oversized files.
 *
 * Run:  bun run scripts/test-download-limit.ts [big|huge|small|stall|all]
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";

const PORT = 9933;
const TMP = "/tmp/miraje-dl-test";
const BIG_FILE = path.join(TMP, "model.blend");
const BIG_SIZE = 580 * 1024 * 1024; // the exact size the user reported failing

function prepareSparseBigFile(): void {
  fs.mkdirSync(TMP, { recursive: true });
  const fd = fs.openSync(BIG_FILE, "w");
  fs.closeSync(fd);
  fs.truncateSync(BIG_FILE, BIG_SIZE); // sparse — instant, ~0 real bytes on disk
}

function startServer(): Promise<http.Server> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const p = req.url ?? "/";
      if (p.startsWith("/big")) {
        const st = fs.statSync(BIG_FILE);
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(st.size),
        });
        fs.createReadStream(BIG_FILE).pipe(res);
      } else if (p.startsWith("/huge")) {
        // Pretend the file is 10 TB — the disk-space pre-check must refuse it
        // before a single byte flows.
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(10 * 1024 ** 4),
        });
        res.end("never read");
      } else if (p.startsWith("/stall")) {
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(50 * 1024 * 1024),
        });
        res.write("A".repeat(64 * 1024)); // first chunk, then go silent forever
        // intentionally never call res.end()
      } else if (p.startsWith("/small")) {
        const body = Buffer.alloc(2 * 1024 * 1024, 65);
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(body.length),
        });
        res.end(body);
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    server.listen(PORT, "127.0.0.1", () => resolve(server));
  });
}

function cleanupDownloads(): void {
  const dir = path.join(process.cwd(), "data", "workspace", "downloads");
  if (!fs.existsSync(dir)) return;
  for (const f of fs.readdirSync(dir)) {
    if (f === "model.blend" || f.startsWith("small-") || f.startsWith("huge-") || f.startsWith("stall-") || f.endsWith(".part")) {
      try {
        fs.rmSync(path.join(dir, f), { force: true });
      } catch {
        /* best effort */
      }
    }
  }
}

interface DlResult {
  ok: boolean;
  size?: number;
  error?: string;
  filename?: string;
}

async function main(): Promise<void> {
  const phase = process.argv[2] ?? "all";
  prepareSparseBigFile();
  const server = await startServer();
  let failures = 0;

  try {
    const { downloadUrl } = await import("../src/lib/miraje/download");
    const dl = async (p: string, filename: string): Promise<DlResult> =>
      (await downloadUrl(`http://127.0.0.1:${PORT}${p}`, filename)) as DlResult;

    if (phase === "big" || phase === "all") {
      const r = await dl("/big/model.blend", "model.blend");
      const pass = r.ok === true && r.size === BIG_SIZE;
      console.log(`[big/unlimited] ${pass ? "PASS" : "FAIL"} — ok=${r.ok} size=${r.size} (${((r.size ?? 0) / 1024 / 1024).toFixed(0)} MB) ${r.error ?? ""}`);
      if (!pass) failures++;
      cleanupDownloads();
    }
    if (phase === "huge" || phase === "all") {
      const r = await dl("/huge/neverending.blend", "huge.blend");
      const pass = r.ok === false && /disk space/i.test(r.error ?? "");
      console.log(`[huge/disk-guard] ${pass ? "PASS" : "FAIL"} — ok=${r.ok} error=${r.error}`);
      if (!pass) failures++;
      cleanupDownloads();
    }
    if (phase === "small" || phase === "all") {
      const r = await dl("/small/readme.txt", "small.bin");
      const capped = !!process.env.MIRAJE_MAX_DOWNLOAD_MB;
      const pass = capped
        ? r.ok === false && /cap/i.test(r.error ?? "")
        : r.ok === true && r.size === 2 * 1024 * 1024;
      console.log(`[small/${capped ? "env-cap" : "unlimited"}] ${pass ? "PASS" : "FAIL"} — ok=${r.ok} size=${r.size} ${r.error ?? ""}`);
      if (!pass) failures++;
      cleanupDownloads();
    }
    if (phase === "stall" || phase === "all") {
      const t0 = Date.now();
      const r = await dl("/stall/stuck.blend", "stall.bin");
      const secs = (Date.now() - t0) / 1000;
      const pass = r.ok === false && /stalled/i.test(r.error ?? "") && secs >= 80 && secs < 150;
      console.log(`[stall/detector] ${pass ? "PASS" : "FAIL"} — ok=${r.ok} after ${secs.toFixed(0)}s error=${r.error}`);
      if (!pass) failures++;
      cleanupDownloads();
    }
  } finally {
    server.close();
    try {
      fs.rmSync(TMP, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
    cleanupDownloads();
  }
  process.exit(failures === 0 ? 0 : 1);
}

void main();
