import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

export interface ExecuteResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  durationMs: number;
  timedOut: boolean;
  runtime: string;
}

export type ExecuteOutcome =
  | { ok: true; result: ExecuteResult }
  | { ok: false; error: string; status: number };

/* ------------------------------------------------------------------ */
/* Language mapping                                                    */
/* ------------------------------------------------------------------ */

interface LanguageSpec {
  binaries: string[]; // probe order — first found wins
  ext: string; // temp file extension
}

const LANGUAGES: Record<string, LanguageSpec> = {
  python: { binaries: ["python3", "python"], ext: "py" },
  javascript: { binaries: ["node"], ext: "js" },
  typescript: { binaries: ["bun"], ext: "ts" },
  bash: { binaries: ["bash", "sh"], ext: "sh" },
};

/** Markdown fence token → canonical language key. */
const LANGUAGE_ALIASES: Record<string, string> = {
  python: "python",
  py: "python",
  python3: "python",
  javascript: "javascript",
  js: "javascript",
  node: "javascript",
  nodejs: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  typescript: "typescript",
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  bash: "bash",
  sh: "bash",
  shell: "bash",
  zsh: "bash",
};

export const SUPPORTED_LANGUAGES_HINT = "python, javascript, typescript, bash/shell";

/** Normalize a user/fence language token to a canonical key, or null if unsupported. */
export function normalizeLanguage(raw: string): string | null {
  const token = raw.trim().toLowerCase().split(/\s+/)[0] ?? "";
  return LANGUAGE_ALIASES[token] ?? null;
}

/* ------------------------------------------------------------------ */
/* Interpreter detection (same probe pattern as skills.ts, cached)     */
/* ------------------------------------------------------------------ */

const PROBE_TIMEOUT_MS = 4000;

function probeBinary(bin: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const child = spawn(bin, ["--version"], { stdio: "ignore" });
      let settled = false;
      const done = (ok: boolean) => {
        if (!settled) {
          settled = true;
          resolve(ok);
        }
      };
      child.on("error", () => done(false));
      child.on("close", (code) => done(code !== null));
      setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          /* already dead */
        }
        done(false);
      }, PROBE_TIMEOUT_MS);
    } catch {
      resolve(false);
    }
  });
}

const runtimeCache = new Map<string, string | null>();
const runtimePending = new Map<string, Promise<string | null>>();

/** First available interpreter for a canonical language key (cached module-level). */
export function resolveRuntime(langKey: string): Promise<string | null> {
  const cached = runtimeCache.get(langKey);
  if (cached !== undefined) return Promise.resolve(cached);
  const pending = runtimePending.get(langKey);
  if (pending) return pending;
  const spec = LANGUAGES[langKey];
  if (!spec) return Promise.resolve(null);
  const probe = (async () => {
    let found: string | null = null;
    for (const bin of spec.binaries) {
      if (await probeBinary(bin)) {
        found = bin;
        break;
      }
    }
    runtimeCache.set(langKey, found);
    runtimePending.delete(langKey);
    return found;
  })();
  runtimePending.set(langKey, probe);
  return probe;
}

/* ------------------------------------------------------------------ */
/* Execution                                                           */
/* ------------------------------------------------------------------ */

const EXEC_TIMEOUT_MS = 30_000;
const MAX_STREAM_CHARS = 64 * 1024; // cap per stream (stdout / stderr)

function captureStream(
  stream: NodeJS.ReadableStream | null,
  sink: { text: string; truncated: boolean },
  onChange?: () => void
): void {
  if (!stream) return;
  stream.on("data", (chunk: Buffer) => {
    if (sink.text.length >= MAX_STREAM_CHARS) return; // keep draining, discard beyond cap
    const next = sink.text + chunk.toString("utf-8");
    if (next.length > MAX_STREAM_CHARS) {
      sink.text = next.slice(0, MAX_STREAM_CHARS) + "\n\n… output truncated";
      sink.truncated = true;
    } else {
      sink.text = next;
    }
    onChange?.();
  });
}

/**
 * Run a snippet of code with the first available interpreter.
 * Deliberate local code-runner for the self-hosted workspace (same trust
 * model as the Skills run console) — kept safe with a hard timeout and
 * per-stream output caps. The code file is always cleaned up.
 */
export async function executeCode(code: string, rawLanguage: string): Promise<ExecuteOutcome> {
  const langKey = normalizeLanguage(rawLanguage);
  if (!langKey) {
    return {
      ok: false,
      error: `Language '${rawLanguage.trim()}' is not executable here. Supported: ${SUPPORTED_LANGUAGES_HINT}.`,
      status: 400,
    };
  }

  const spec = LANGUAGES[langKey];
  const runtime = await resolveRuntime(langKey);
  if (!runtime || !spec) {
    return {
      ok: false,
      error: `No interpreter found for ${langKey} (tried ${spec.binaries.join(", ")}). Install one on this machine and try again.`,
      status: 503,
    };
  }

  const started = Date.now();
  const file = path.join(os.tmpdir(), `miraje-exec-${randomUUID()}.${spec.ext}`);
  const stdoutSink = { text: "", truncated: false };
  const stderrSink = { text: "", truncated: false };

  try {
    fs.writeFileSync(file, code, "utf-8");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Could not stage code for execution: ${message}`, status: 500 };
  }

  try {
    return await new Promise<ExecuteOutcome>((resolve) => {
      // Plain [file] argv so user code fully controls its own behavior.
      const child = spawn(runtime, [file], {
        cwd: os.tmpdir(),
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env },
      });

      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill("SIGKILL");
        } catch {
          /* already dead */
        }
      }, EXEC_TIMEOUT_MS);

      captureStream(child.stdout, stdoutSink);
      captureStream(child.stderr, stderrSink);

      const finish = (exitCode: number | null) => {
        clearTimeout(timer);
        const result: ExecuteResult = {
          stdout: stdoutSink.text,
          stderr: stderrSink.text,
          exitCode,
          durationMs: Date.now() - started,
          timedOut,
          runtime,
        };
        resolve({ ok: true, result });
      };

      child.on("error", (err) => {
        stderrSink.text =
          (stderrSink.text ? stderrSink.text + "\n" : "") +
          `Failed to start ${runtime}: ${err.message}`;
        finish(null);
      });
      child.on("close", (exitCode) => finish(exitCode));
    });
  } finally {
    try {
      fs.unlinkSync(file);
    } catch {
      /* best effort cleanup */
    }
  }
}

/* ------------------------------------------------------------------ */
/* Interactive sessions — streaming stdout + live stdin                */
/* ------------------------------------------------------------------ */

export interface ExecSnapshot {
  id: string;
  status: "running" | "done" | "error";
  stdout: string;
  stderr: string;
  exitCode: number | null;
  durationMs: number;
  timedOut: boolean;
  killed: boolean;
  runtime: string;
  running: boolean;
}

interface ExecSession {
  id: string;
  status: "running" | "done" | "error";
  stdout: string;
  stderr: string;
  exitCode: number | null;
  startedAt: number;
  endedAt: number | null;
  timedOut: boolean;
  killed: boolean;
  runtime: string;
  child: ChildProcess | null;
}

// Survives dev-server hot reloads (same pattern as __mirajeUpdateJob).
const gExec = globalThis as unknown as { __mirajeExecSessions?: Map<string, ExecSession> };
const execSessions: Map<string, ExecSession> = (gExec.__mirajeExecSessions ??= new Map());

const SESSION_TIMEOUT_MS = 5 * 60_000; // hard cap for an interactive run
const SESSION_TTL_MS = 10 * 60_000; // finished sessions linger for polling
const MAX_SESSIONS = 32;

function scheduleEviction(id: string): void {
  const timer = setTimeout(() => {
    execSessions.delete(id);
  }, SESSION_TTL_MS);
  // Cleanup must never keep the process alive.
  if (typeof timer.unref === "function") timer.unref();
}

function evictStaleSessions(): void {
  const now = Date.now();
  for (const [id, s] of execSessions) {
    if (s.status !== "running" && s.endedAt !== null && now - s.endedAt > SESSION_TTL_MS) {
      execSessions.delete(id);
    }
  }
}

/**
 * Start a code snippet as a live session: the client polls the snapshot for
 * streaming output and can push stdin / kill while it runs. Same trust model
 * and safety rails as executeCode (timeout, output caps, temp file cleanup).
 */
export async function createExecution(
  code: string,
  rawLanguage: string
): Promise<{ ok: true; sessionId: string; runtime: string } | { ok: false; error: string; status: number }> {
  const langKey = normalizeLanguage(rawLanguage);
  if (!langKey) {
    return {
      ok: false,
      error: `Language '${rawLanguage.trim()}' is not executable here. Supported: ${SUPPORTED_LANGUAGES_HINT}.`,
      status: 400,
    };
  }

  const spec = LANGUAGES[langKey];
  const runtime = await resolveRuntime(langKey);
  if (!runtime || !spec) {
    return {
      ok: false,
      error: `No interpreter found for ${langKey} (tried ${spec.binaries.join(", ")}). Install one on this machine and try again.`,
      status: 503,
    };
  }

  evictStaleSessions();
  if (execSessions.size >= MAX_SESSIONS) {
    return {
      ok: false,
      error: "Too many concurrent executions — try again in a moment",
      status: 429,
    };
  }

  const id = randomUUID();
  const file = path.join(os.tmpdir(), `miraje-exec-${id}.${spec.ext}`);
  const stdoutSink = { text: "", truncated: false };
  const stderrSink = { text: "", truncated: false };

  try {
    fs.writeFileSync(file, code, "utf-8");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Could not stage code for execution: ${message}`, status: 500 };
  }

  const session: ExecSession = {
    id,
    status: "running",
    stdout: "",
    stderr: "",
    exitCode: null,
    startedAt: Date.now(),
    endedAt: null,
    timedOut: false,
    killed: false,
    runtime,
    child: null,
  };
  execSessions.set(id, session);

  const settle = (exitCode: number | null, failed = false) => {
    if (session.status !== "running") return; // error+close can both fire
    session.status = failed ? "error" : "done";
    session.stdout = stdoutSink.text;
    session.stderr = stderrSink.text;
    session.exitCode = exitCode;
    session.endedAt = Date.now();
    session.child = null;
    try {
      fs.unlinkSync(file);
    } catch {
      /* best effort cleanup */
    }
    scheduleEviction(id);
  };

  try {
    // -u keeps python unbuffered so input() prompts appear live.
    const args = langKey === "python" ? ["-u", file] : [file];
    const child = spawn(runtime, args, {
      cwd: os.tmpdir(),
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env },
    });
    session.child = child;

    // Keep the session's output fields in sync while running so polls see live output.
    captureStream(child.stdout, stdoutSink, () => {
      session.stdout = stdoutSink.text;
    });
    captureStream(child.stderr, stderrSink, () => {
      session.stderr = stderrSink.text;
    });

    const timer = setTimeout(() => {
      session.timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        /* already dead */
      }
    }, SESSION_TIMEOUT_MS);

    child.on("error", (err) => {
      clearTimeout(timer);
      stderrSink.text =
        (stderrSink.text ? stderrSink.text + "\n" : "") +
        `Failed to start ${runtime}: ${err.message}`;
      settle(null, true);
    });
    child.on("close", (exitCode) => {
      clearTimeout(timer);
      settle(exitCode);
    });
  } catch (err) {
    execSessions.delete(id);
    try {
      fs.unlinkSync(file);
    } catch {
      /* best effort cleanup */
    }
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Could not start ${runtime}: ${message}`, status: 500 };
  }

  return { ok: true, sessionId: id, runtime };
}

export function getExecution(id: string): ExecSnapshot | null {
  const s = execSessions.get(id);
  if (!s) return null;
  return {
    id: s.id,
    status: s.status,
    stdout: s.stdout,
    stderr: s.stderr,
    exitCode: s.exitCode,
    durationMs: (s.endedAt ?? Date.now()) - s.startedAt,
    timedOut: s.timedOut,
    killed: s.killed,
    runtime: s.runtime,
    running: s.status === "running",
  };
}

export function writeStdin(id: string, data: string): { ok: boolean; error?: string } {
  const s = execSessions.get(id);
  if (!s || s.status !== "running") {
    return { ok: false, error: "Execution is no longer running" };
  }
  const stdin = s.child?.stdin;
  if (!stdin || !stdin.writable) {
    return { ok: false, error: "The program is no longer accepting input" };
  }
  try {
    stdin.write(data);
    return { ok: true };
  } catch {
    // EPIPE — the program exited without reading stdin.
    return { ok: false, error: "The program is no longer accepting input" };
  }
}

export function killExecution(id: string): { ok: boolean; error?: string } {
  const s = execSessions.get(id);
  if (!s || s.status !== "running") {
    return { ok: false, error: "Execution is no longer running" };
  }
  s.killed = true;
  try {
    s.child?.kill("SIGKILL");
  } catch {
    /* already dead */
  }
  return { ok: true };
}
