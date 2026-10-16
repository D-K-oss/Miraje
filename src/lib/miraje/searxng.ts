import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { db } from "@/lib/db";
import { dataDir } from "./workspace";

/* ------------------------------------------------------------------ */
/* Managed SearXNG instance                                            */
/* Miraje can install a private SearXNG container with one click       */
/* (Settings → Web search → SearXNG). Everything it creates is         */
/* labelled `miraje.managed=true` so uninstalling never touches a      */
/* user's own instance.                                                */
/* ------------------------------------------------------------------ */

const CONTAINER_NAME = "miraje-searxng";
const MANAGED_LABEL = "miraje.managed=true";
const IMAGE = "searxng/searxng:latest";
const HOST_PORT = 8888; // host-side port when Miraje is NOT containerized

export interface SearxngStatus {
  docker: { available: boolean; version?: string; error?: string };
  container: "running" | "exited" | "missing";
  managed: boolean; // container exists AND was installed by Miraje
  url: string | null; // saved instance URL (may point at someone else's instance)
  effectiveUrl: string | null; // URL the managed container would answer on
  reachable: boolean; // managed container answered an HTTP probe
}

function run(
  cmd: string,
  args: string[],
  timeoutMs = 30_000
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        resolve({ ok: !err, stdout: String(stdout ?? "").trim(), stderr: String(stderr ?? "").trim() });
      }
    );
  });
}

async function dockerVersion(): Promise<{ available: boolean; version?: string; error?: string }> {
  const r = await run("docker", ["version", "--format", "{{.Server.Version}}"], 12_000);
  if (r.ok && r.stdout) return { available: true, version: r.stdout };
  // Distinguish "no binary" from "daemon unreachable" for an honest message.
  const which = await run("sh", ["-c", "command -v docker || true"], 5000);
  if (!which.stdout) {
    return { available: false, error: "the Docker CLI is not installed in this environment" };
  }
  return { available: false, error: r.stderr || "the Docker daemon is not reachable" };
}

function inContainer(): boolean {
  return fs.existsSync("/.dockerenv") || Boolean(process.env.MIRAJE_IN_DOCKER);
}

/** URL the managed container answers, accounting for container networking. */
function effectiveUrlFor(): string {
  return inContainer() ? `http://${CONTAINER_NAME}:8080` : `http://127.0.0.1:${HOST_PORT}`;
}

interface ContainerInfo {
  exists: boolean;
  running: boolean;
  managed: boolean;
}

async function containerInfo(): Promise<ContainerInfo> {
  const r = await run("docker", [
    "inspect",
    "--format",
    "{{.State.Status}}|{{index .Config.Labels \"miraje.managed\"}}",
    CONTAINER_NAME,
  ]);
  if (!r.ok) return { exists: false, running: false, managed: false };
  const [status, label] = r.stdout.split("|");
  return {
    exists: true,
    running: status === "running",
    managed: label === "true",
  };
}

/** Probe the JSON search API of a SearXNG instance. */
export async function probeSearxng(
  baseUrl: string,
  timeoutMs = 4000
): Promise<{ ok: boolean; count: number; error?: string }> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/search?q=miraje&format=json`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: false, count: 0, error: `HTTP ${res.status}` };
    const data = (await res.json()) as { results?: unknown[] };
    return { ok: true, count: Array.isArray(data.results) ? data.results.length : 0 };
  } catch (err) {
    return { ok: false, count: 0, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function searxngStatus(): Promise<SearxngStatus> {
  const docker = await dockerVersion();
  const info = docker.available
    ? await containerInfo()
    : { exists: false, running: false, managed: false };
  const savedUrl = await db.setting.findUnique({ where: { key: "search.searxngUrl" } });
  const effectiveUrl = docker.available && info.exists ? effectiveUrlFor() : null;
  const reachable = effectiveUrl && info.running ? (await probeSearxng(effectiveUrl)).ok : false;
  return {
    docker,
    container: info.exists ? (info.running ? "running" : "exited") : "missing",
    managed: info.exists && info.managed,
    url: savedUrl?.value || null,
    effectiveUrl,
    reachable,
  };
}

export type InstallStage =
  | "docker"
  | "prepare"
  | "pull"
  | "start"
  | "wait"
  | "verify"
  | "done"
  | "error";

/**
 * Install a managed SearXNG container. `onStage` receives human-readable
 * progress lines (surfaced to the Settings UI while the command runs).
 * Resolves with the instance URL, which is also saved into settings.
 */
export async function installSearxng(
  onStage: (stage: InstallStage, message: string) => void,
  onLog: (message: string) => void
): Promise<{ url: string }> {
  onStage("docker", "Checking Docker…");
  const docker = await dockerVersion();
  if (!docker.available) {
    throw new Error(
      `Docker is not available (${docker.error}). Install Docker on the host machine, then try again — ` +
        `or point Miraje at an existing SearXNG instance below.`
    );
  }
  onLog(`Docker ${docker.version} detected.`);

  // Never clobber a container Miraje did not create.
  const existing = await containerInfo();
  if (existing.exists && !existing.managed) {
    throw new Error(
      `A container named "${CONTAINER_NAME}" already exists but was not installed by Miraje. ` +
        `Remove or rename it, or connect to it directly via its URL.`
    );
  }
  if (existing.exists) {
    onLog("Removing the previous managed instance…");
    await run("docker", ["rm", "-f", CONTAINER_NAME]);
  }

  // settings.yml: JSON API enabled + limiter off (localhost-only usage).
  onStage("prepare", "Preparing configuration…");
  const cfgDir = path.join(dataDir(), "searxng");
  fs.mkdirSync(cfgDir, { recursive: true });
  const secret = Buffer.from(`${Date.now()}${Math.random()}`).toString("hex").slice(0, 32);
  fs.writeFileSync(
    path.join(cfgDir, "settings.yml"),
    [
      "# Written by Miraje — managed SearXNG instance.",
      "use_default_settings: true",
      "server:",
      `  secret_key: "${secret}"`,
      "  limiter: false",
      "search:",
      "  formats:",
      "    - html",
      "    - json",
      "",
    ].join("\n")
  );

  // Networking: when Miraje itself runs in Docker, join its compose network
  // and use the container DNS name; otherwise publish a host port.
  const args = [
    "run",
    "-d",
    "--name",
    CONTAINER_NAME,
    "--restart",
    "unless-stopped",
    "--label",
    MANAGED_LABEL,
    "-v",
    `${cfgDir}:/etc/searxng`,
  ];
  let url = effectiveUrlFor();
  if (inContainer()) {
    const net = await run("docker", [
      "inspect",
      "--format",
      "{{range $k, $_ := .NetworkSettings.Networks}}{{$k}}{{end}}",
      process.env.HOSTNAME || "",
    ]);
    const network = net.stdout.trim();
    if (network) {
      args.push("--network", network);
      onLog(`Attaching to the Miraje network "${network}".`);
    } else {
      args.push("-p", `${HOST_PORT}:8080`);
      url = `http://host.docker.internal:${HOST_PORT}`;
      onLog("Could not detect the Miraje network — publishing a host port instead.");
    }
  } else {
    args.push("-p", `${HOST_PORT}:8080`);
  }
  args.push(IMAGE);

  onStage("pull", "Pulling the SearXNG image (this can take a minute on first run)…");
  const created = await run("docker", args, 300_000);
  if (!created.ok) {
    throw new Error(`Failed to start the SearXNG container: ${created.stderr || created.stdout || "unknown docker error"}`);
  }
  onStage("start", "Container started — waiting for it to answer…");

  // Wait for readiness (image boot + first index can take a while).
  const deadline = Date.now() + 120_000;
  let up = false;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2500));
    try {
      const res = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(2500) });
      if (res.ok || res.status === 404) {
        // /healthz may not exist on older images — any HTTP answer means up.
        const probe = await probeSearxng(url);
        if (probe.ok) {
          up = true;
          break;
        }
        // Instance answers HTTP but JSON API is not ready yet — keep waiting
        // briefly, then verify below with a clear error.
        if (Date.now() + 10_000 > deadline) {
          onStage("verify", "Instance is up — verifying the JSON API…");
          up = probe.ok;
          break;
        }
      }
    } catch {
      /* not ready yet */
    }
  }
  if (!up) {
    const probe = await probeSearxng(url, 6000);
    if (!probe.ok) {
      throw new Error(
        `The SearXNG container started but did not answer on ${url} (${probe.error ?? "timeout"}). ` +
          `Check the container logs with: docker logs ${CONTAINER_NAME}`
      );
    }
    up = true;
  }

  onStage("verify", "Saving the instance URL…");
  const pairs: Array<[string, string]> = [
    ["search.engine", "searxng"],
    ["search.searxngUrl", url],
  ];
  for (const [key, value] of pairs) {
    await db.setting.upsert({ where: { key }, update: { value }, create: { key, value } });
  }

  onStage("done", `SearXNG is live at ${url}`);
  return { url };
}

/**
 * Remove the managed SearXNG container (only if Miraje installed it) and
 * clear the saved URL. Returns a human-readable result message.
 */
export async function uninstallSearxng(): Promise<{ removed: boolean; message: string }> {
  const docker = await dockerVersion();
  if (!docker.available) {
    throw new Error(`Docker is not available (${docker.error}) — cannot uninstall.`);
  }
  const info = await containerInfo();
  if (!info.exists) {
    await db.setting.upsert({
      where: { key: "search.searxngUrl" },
      update: { value: "" },
      create: { key: "search.searxngUrl", value: "" },
    });
    return { removed: false, message: "No managed SearXNG container found — nothing to remove." };
  }
  if (!info.managed) {
    throw new Error(
      `The "${CONTAINER_NAME}" container was not installed by Miraje, so it will not be removed automatically.`
    );
  }
  const r = await run("docker", ["rm", "-f", CONTAINER_NAME]);
  if (!r.ok) throw new Error(`Failed to remove the container: ${r.stderr || "unknown docker error"}`);

  // Point the search engine back at a working default so chat keeps searching.
  await db.setting.upsert({
    where: { key: "search.searxngUrl" },
    update: { value: "" },
    create: { key: "search.searxngUrl", value: "" },
  });
  await db.setting.upsert({
    where: { key: "search.engine" },
    update: { value: "duckduckgo" },
    create: { key: "search.engine", value: "duckduckgo" },
  });
  return { removed: true, message: "Managed SearXNG removed. Web search fell back to DuckDuckGo." };
}
