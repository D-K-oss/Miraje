/**
 * E2E test: Anubis wall bypass against a real local Anubis v1.27 instance
 * (running at 127.0.0.1:9912 → target file server 127.0.0.1:9911).
 */
import fs from "node:fs";
import { downloadUrl } from "../src/lib/miraje/download";
import { solveAnubisCookies, looksLikeAnubis, looksLikeCloudflare } from "../src/lib/miraje/anubis";
import { smartFetch } from "../src/lib/miraje/webfetch";

const FILE_URL = "http://127.0.0.1:9912/model.blend";
const PAGE_URL = "http://127.0.0.1:9912/index.html";
const EXPECT = "BLEND-V1-fake-model-data-1234567890";

let failures = 0;
const check = (label: string, cond: boolean, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"} — ${label}${extra ? ` :: ${extra}` : ""}`);
  if (!cond) failures++;
};

async function main() {
  // 0) detectors
  const fakeChallenge = `<html><title>Making sure you're not a bot!</title><script id="anubis_challenge" type="application/json">{"rules":{"algorithm":"fast","difficulty":4},"challenge":{"id":"x","randomData":"ab"}}</script></html>`;
  check("detector: challenge page", looksLikeAnubis(fakeChallenge));
  check("detector: normal page NOT anubis", !looksLikeAnubis("<html><body><h1>Target OK</h1></body></html>"));
  check("detector: cloudflare", looksLikeCloudflare('<title>Just a moment...</title>'));
  check("detector: cloudflare not anubis-solve", !looksLikeAnubis("<title>Just a moment...</title>"));

  // 1) download_file-style path with NO cached cookie → post-save sniff → solve → retry
  const dl = await downloadUrl(FILE_URL, "model.blend");
  check("downloadUrl bypasses Anubis on first try", dl.ok, dl.error ?? dl.filename);
  if (dl.ok && dl.filename) {
    const got = fs.readFileSync(`/home/z/my-project/Miraje/data/workspace/downloads/${dl.filename}`, "utf-8").trim();
    check("downloaded content is the real file (not the challenge page)", got === EXPECT, got.slice(0, 40));
  }

  // 2) solver directly (now served from the per-origin cache)
  const sol = await solveAnubisCookies(FILE_URL);
  check("solveAnubisCookies ok", sol.ok && Boolean(sol.cookie), `difficulty=${sol.difficulty} solveMs=${sol.solveMs} ${sol.reason ?? ""} ${sol.detail ?? ""}`);

  // 3) page analysis through the wall (fetchWithAnubis/smartFetch transparent path)
  const page = await smartFetch(PAGE_URL);
  check("smartFetch page report through wall", page.mode === "page-report", page.mode);
  check("page report contains real content", (page.analysis?.textPreview ?? "").includes("Target OK"), page.analysis?.textPreview?.slice(0, 60));
  check("page report notes the bypass", /anubis/i.test(page.report), "");

  // 4) anubis_fetch on the file URL again (cookie cached → direct save)
  const dl2 = await downloadUrl(FILE_URL, "model-2.blend");
  check("second download via cached cookie", dl2.ok, dl2.error ?? dl2.filename);
  if (dl2.ok && dl2.filename) {
    const got2 = fs.readFileSync(`/home/z/my-project/Miraje/data/workspace/downloads/${dl2.filename}`, "utf-8").trim();
    check("second download content correct", got2 === EXPECT);
  }

  console.log(failures === 0 ? "\nALL ANUBIS TESTS PASSED" : `\n${failures} TEST(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("crash:", e);
  process.exit(1);
});
