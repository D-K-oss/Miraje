"use client";

/**
 * Miraje — global chat stream state + task queue.
 *
 * Chat streaming state (thinking box, tool steps, live text, sources) lives in
 * this module-level Zustand store instead of the ChatView component, so it
 * SURVIVES view switches: the SSE fetch loop runs outside React and keeps
 * updating the store while the user is anywhere else in the app. Coming back
 * to the Chat section re-renders the exact live state, and finished runs are
 * merged into the per-session message cache (plus persisted server-side).
 *
 * TASK QUEUE: agent tasks run ONE AT A TIME across the whole app. A send while
 * another task is running (in any chat) is queued and starts automatically
 * when the current one finishes. Completion pushes a bottom-right
 * notification (see TaskNotifications) that deep-links back to the chat.
 */

import { create } from "zustand";
import { toast } from "sonner";
import { apiGet } from "./api";
import type { ActivityCard, ChatMessage, SourceRef, TaskStep } from "./types";

export interface ToolActivity {
  id: string;
  name: string;
  status: "running" | "done" | "error";
  summary?: string;
  detail?: string;
}

/** A bottom-right task notification (completion / failure of a run). */
export interface TaskNotification {
  id: string;
  sessionId: string;
  sessionTitle: string;
  kind: "done" | "error";
  preview: string;
  at: number;
}

/** Live, in-flight state of one session's generation. */
export interface ChatLiveState {
  sessionId: string;
  running: boolean;
  /** waiting in the global queue — starts when the current task finishes */
  queued: boolean;
  /** display title of the session (used by notifications) */
  sessionTitle: string;
  /** true when this state mirrors a SERVER-side run via polling (the page
   *  reloaded and lost its SSE stream — the task itself is still running). */
  remote: boolean;
  streamText: string;
  reasoningText: string;
  phase: string | null;
  statusDetail: string | null;
  sources: SourceRef[];
  tools: ToolActivity[];
  /** live activity cards — pages read (with screenshots), code being written
   *  (live coding view), GitHub operations — upserted by id. */
  activity: ActivityCard[];
  /** live task plan — the model's to-do list + the log of executed actions
   *  (the "what it did / what it'll do next" panel). Full-replace updates. */
  steps: TaskStep[];
  error: string | null;
  /** live context bar: prompt tokens of the current round vs the model's window */
  context: { usedTokens: number; limitTokens: number; source: string; learned: boolean } | null;
  startedAt: number;
  finishedAt: number | null;
  /** assistant message the run produced (also appended to `messages`). */
  doneMessage: ChatMessage | null;
  doneAt: number | null;
  stopped: boolean;
}

interface QueuedRun {
  sessionId: string;
  content: string;
  attachmentIds: string[];
  model: string;
  sessionTitle: string;
  /** resume an interrupted run instead of a fresh message */
  continueTask?: boolean;
}

interface ChatStreamState {
  /** live bubble per session id — persists across view switches */
  live: Record<string, ChatLiveState>;
  /** cached conversation messages per session id */
  messages: Record<string, ChatMessage[]>;
  /** last session the user had open (restored when returning to Chat) */
  activeChatId: string | null;
  /** bumped whenever a stream finishes / a title lands — views refetch lists */
  sessionsVersion: number;
  /** bottom-right task notifications */
  notifications: TaskNotification[];

  setActiveChat: (id: string | null) => void;
  setMessages: (sessionId: string, msgs: ChatMessage[]) => void;
  appendMessage: (sessionId: string, msg: ChatMessage) => void;
  dropSession: (sessionId: string) => void;
  isStreaming: (sessionId: string | null | undefined) => boolean;
  /** true while a run is active or waiting in the queue (any session) */
  isBusy: (sessionId?: string | null) => boolean;
  startStream: (input: {
    sessionId: string;
    content: string;
    attachmentIds: string[];
    userMessage: ChatMessage;
    model: string;
    sessionTitle?: string;
  }) => void;
  /** Resume an interrupted/failed run — queues like any task, no new user bubble. */
  continueStream: (input: { sessionId: string; sessionTitle?: string }) => void;
  stopStream: (sessionId: string) => void;
  dismissNotification: (id: string) => void;
}

/** Abort controllers for in-flight streams (module scope, not React state). */
const aborters = new Map<string, AbortController>();
/** ids of locally-synthesized stop bubbles (reconciled against the server). */
const synthIds = new Set<string>();

/* ------------------------- the global task queue ------------------------- */

/** FIFO of runs waiting for the active one to finish. */
const runQueue: QueuedRun[] = [];
let activeSessionId: string | null = null;

/** Short human label for a tool call's arguments (url / query / id…). */
export function toolArgsDetail(name: string, args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const a = args as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const fallback = Object.values(a).find((v) => typeof v === "string" && v.trim()) as string | undefined;
  const raw =
    str(a.url) ||
    str(a.query) ||
    str(a.q) ||
    str(a.id) ||
    str(a.path) ||
    str(a.file) ||
    str(a.topic) ||
    str(a.command) ||
    str(a.code) ||
    str(a.skill) ||
    str(a.name) ||
    fallback ||
    "";
  const one = String(raw).replace(/\s+/g, " ").slice(0, 60);
  if (!one) return "";
  return name === "download_file" || name === "webfetch" || str(a.url) ? one : `“${one}”`;
}

function emptyLive(sessionId: string, sessionTitle = "Chat"): ChatLiveState {
  return {
    sessionId,
    running: true,
    queued: false,
    sessionTitle,
    remote: false,
    streamText: "",
    reasoningText: "",
    phase: "thinking",
    statusDetail: null,
    sources: [],
    tools: [],
    activity: [],
    steps: [],
    error: null,
    context: null,
    startedAt: Date.now(),
    finishedAt: null,
    doneMessage: null,
    doneAt: null,
    stopped: false,
  };
}

/** Functional patch of one session's live state (safe for concurrent sessions). */
function patchLive(
  sessionId: string,
  patch: Partial<ChatLiveState> | ((cur: ChatLiveState) => Partial<ChatLiveState>)
): void {
  useChatStream.setState((s) => {
    const cur = s.live[sessionId];
    if (!cur) return s;
    const delta = typeof patch === "function" ? patch(cur) : patch;
    return { live: { ...s.live, [sessionId]: { ...cur, ...delta } } };
  });
}

function appendMessageTo(sessionId: string, msg: ChatMessage): void {
  useChatStream.setState((s) => {
    const list = s.messages[sessionId] ?? [];
    if (list.some((m) => m.id === msg.id)) return s; // idempotent
    return { messages: { ...s.messages, [sessionId]: [...list, msg] } };
  });
}

/* ---------------------------- token batching ----------------------------
 * Streamed chunks arrive 20-60×/s (the server coalesces at 50 ms; bursts
 * still cross events). Every store update re-renders the chat bubble, so
 * `delta`/`thinking` chunks are folded into ONE store update per ~60 ms.
 * `replace`/`done` define the bubble's whole text and discard what is
 * pending; the end-of-stream paths flush first so no streamed text is lost. */
const tokenBuffers = new Map<string, { text: string; reasoning: string; timer: number | null }>();
const TOKEN_FLUSH_MS = 60;

function flushTokens(sessionId: string): void {
  const buf = tokenBuffers.get(sessionId);
  if (!buf) return;
  if (buf.timer !== null) {
    window.clearTimeout(buf.timer);
    buf.timer = null;
  }
  const text = buf.text;
  const reasoning = buf.reasoning;
  buf.text = "";
  buf.reasoning = "";
  if (!text && !reasoning) return;
  patchLive(sessionId, (cur) => ({
    ...(text ? { streamText: cur.streamText + text } : {}),
    ...(reasoning ? { reasoningText: (cur.reasoningText + reasoning).slice(0, 40_000) } : {}),
  }));
}

function bufferTokens(sessionId: string, kind: "text" | "reasoning", chunk: string): void {
  let buf = tokenBuffers.get(sessionId);
  if (!buf) {
    buf = { text: "", reasoning: "", timer: null };
    tokenBuffers.set(sessionId, buf);
  }
  buf[kind] += chunk;
  if (buf.timer === null) buf.timer = window.setTimeout(() => flushTokens(sessionId), TOKEN_FLUSH_MS);
}

function dropTokens(sessionId: string): void {
  const buf = tokenBuffers.get(sessionId);
  if (!buf) return;
  if (buf.timer !== null) window.clearTimeout(buf.timer);
  tokenBuffers.delete(sessionId);
}

/** Push a bottom-right notification for a finished / failed run. */
function pushNotification(sessionId: string, kind: "done" | "error", preview: string): void {
  const live = useChatStream.getState().live[sessionId];
  const note: TaskNotification = {
    id: crypto.randomUUID(),
    sessionId,
    sessionTitle: live?.sessionTitle || "Chat",
    kind,
    preview: preview.slice(0, 140),
    at: Date.now(),
  };
  useChatStream.setState((s) => ({ notifications: [note, ...s.notifications].slice(0, 8) }));
}

/** Merge server-persisted messages the local cache doesn't know about. */
async function reconcileSession(sessionId: string): Promise<void> {
  try {
    const full = await apiGet<{ messages: ChatMessage[] }>(`/api/chat/sessions/${sessionId}`);
    useChatStream.setState((s) => {
      const local = s.messages[sessionId] ?? [];
      const localIds = new Set(local.map((m) => m.id));
      const missing = (full.messages ?? []).filter((m) => !localIds.has(m.id));
      if (!missing.length) return s;
      const next = [...local];
      // Drop our synthesized stop-bubble if the server persisted the real answer.
      const synthIdx = next.findIndex((m) => synthIds.has(m.id));
      if (synthIdx >= 0 && missing.some((m) => m.role === "assistant")) {
        const [removed] = next.splice(synthIdx, 1);
        if (removed) synthIds.delete(removed.id);
      }
      return { messages: { ...s.messages, [sessionId]: [...next, ...missing] } };
    });
  } catch {
    /* best effort */
  }
}

/** Parse one SSE block {event, data} and update the store. */
function applyStreamEvent(sessionId: string, block: string): void {
  let event = "message";
  const dataLines: string[] = [];
  for (const line of block.split("\n")) {
    if (line.startsWith("event: ")) event = line.slice(7).trim();
    else if (line.startsWith("data: ")) dataLines.push(line.slice(6));
  }
  if (!dataLines.length) return;
  let payload: unknown;
  try {
    payload = JSON.parse(dataLines.join("\n"));
  } catch {
    return;
  }
  if (typeof payload !== "object" || payload === null) return;
  const obj = payload as Record<string, unknown>;

  if (event === "status") {
    patchLive(sessionId, {
      phase: typeof obj.phase === "string" ? obj.phase : null,
      statusDetail: typeof obj.detail === "string" && obj.detail ? obj.detail : null,
    });
  } else if (event === "context") {
    const c = obj as { usedTokens?: unknown; limitTokens?: unknown; source?: unknown; learned?: unknown };
    if (typeof c.usedTokens === "number") {
      patchLive(sessionId, {
        context: {
          usedTokens: c.usedTokens,
          limitTokens: typeof c.limitTokens === "number" ? c.limitTokens : 0,
          source: typeof c.source === "string" ? c.source : "default",
          learned: Boolean(c.learned),
        },
      });
    }
  } else if (event === "title") {
    useChatStream.setState((s) => ({ sessionsVersion: s.sessionsVersion + 1 }));
  } else if (event === "thinking") {
    if (typeof obj.text === "string" && obj.text) bufferTokens(sessionId, "reasoning", obj.text);
  } else if (event === "replace") {
    if (typeof obj.text === "string") {
      dropTokens(sessionId);
      patchLive(sessionId, { streamText: obj.text });
    }
  } else if (event === "sources") {
    if (Array.isArray(obj.results)) {
      const refs = obj.results as SourceRef[];
      patchLive(sessionId, (cur) => {
        const seen = new Set(cur.sources.map((s) => `${s.ref ?? ""}|${s.url}|${s.title}`));
        const next = [...cur.sources];
        for (const r of refs) {
          const key = `${r.ref ?? ""}|${r.url}|${r.title}`;
          if (!seen.has(key)) {
            seen.add(key);
            next.push(r);
          }
        }
        return { sources: next };
      });
    }
  } else if (event === "tool") {
    if (typeof obj.id === "string" && typeof obj.name === "string") {
      const id = obj.id;
      const name = obj.name;
      const detail = toolArgsDetail(name, obj.args);
      patchLive(sessionId, (cur) => ({
        tools: [...cur.tools.filter((t) => t.id !== id), { id, name, status: "running", detail }],
      }));
    }
  } else if (event === "tool_result") {
    if (typeof obj.id === "string") {
      const id = obj.id;
      const status = obj.ok ? "done" : "error";
      const summary = typeof obj.summary === "string" ? obj.summary : "";
      patchLive(sessionId, (cur) => ({
        tools: cur.tools.map((t) => (t.id === id ? { ...t, status: status as ToolActivity["status"], summary } : t)),
      }));
    }
  } else if (event === "activity") {
    // Live activity card — upserted by id (a live coding draft is replaced by
    // its final card; a web card gains its screenshot once captured).
    const card = obj.card as ActivityCard | undefined;
    if (card && typeof card.id === "string" && (card.kind === "web" || card.kind === "code" || card.kind === "github")) {
      patchLive(sessionId, (cur) => {
        const i = cur.activity.findIndex((c) => c.id === card.id);
        const next = i >= 0 ? cur.activity.map((c) => (c.id === card.id ? card : c)) : [...cur.activity, card];
        return { activity: next.slice(-40) };
      });
    }
  } else if (event === "steps") {
    // Live task plan — full-replace semantics (the server always sends the
    // whole list: model-declared todos + the executed-actions log).
    if (Array.isArray(obj.steps)) {
      const steps = (obj.steps as unknown[]).filter(
        (s): s is TaskStep =>
          Boolean(s) &&
          typeof (s as TaskStep).label === "string" &&
          typeof (s as TaskStep).kind === "string"
      );
      patchLive(sessionId, { steps });
    }
  } else if (event === "delta") {
    if (typeof obj.text === "string" && obj.text) bufferTokens(sessionId, "text", obj.text);
  } else if (event === "done") {
    dropTokens(sessionId);
    const msg: ChatMessage = {
      id: typeof obj.messageId === "string" ? obj.messageId : crypto.randomUUID(),
      sessionId,
      role: "assistant",
      content: typeof obj.content === "string" ? obj.content : "",
      model: typeof obj.model === "string" ? obj.model : "",
      sources: JSON.stringify(Array.isArray(obj.sources) ? (obj.sources as SourceRef[]) : []),
      trace: typeof obj.trace === "string" ? obj.trace : "",
      createdAt: new Date().toISOString(),
    };
    appendMessageTo(sessionId, msg);
    useChatStream.setState((s) => ({
      live: {
        ...s.live,
        [sessionId]: {
          ...(s.live[sessionId] ?? emptyLive(sessionId)),
          running: false,
          finishedAt: Date.now(),
          doneMessage: msg,
          doneAt: Date.now(),
        },
      },
      sessionsVersion: s.sessionsVersion + 1,
    }));
    pushNotification(sessionId, "done", msg.content);
  } else if (event === "error") {
    const msg = typeof obj.message === "string" ? obj.message : "Generation failed";
    flushTokens(sessionId); // keep every token that already streamed
    patchLive(sessionId, { running: false, error: msg, finishedAt: Date.now() });
    useChatStream.setState((s) => ({ sessionsVersion: s.sessionsVersion + 1 }));
    pushNotification(sessionId, "error", msg);
    toast.error(msg);
  }
}

/**
 * The SSE fetch loop — OUTSIDE React so unmounting the ChatView never kills it.
 * When it finishes (done / error / stop / disconnect) the queue pumps the
 * next waiting task, so runs execute strictly one after another.
 */
async function runStream(run: QueuedRun): Promise<void> {
  const { sessionId, content, attachmentIds, model } = run;
  activeSessionId = sessionId;
  const aborter = new AbortController();
  aborters.set(sessionId, aborter);
  try {
    const res = await fetch("/api/chat/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId,
        content,
        attachmentIds,
        ...(run.continueTask ? { continue: true } : {}),
      }),
      // Stop must kill the connection TOO — the old code never passed the
      // signal, so the in-flight provider call only died at the server's
      // next round check (a hung provider looked un-stoppable).
      signal: aborter.signal,
    });
    if (!res.ok || !res.body) {
      // Surface the server's own message (e.g. the 409 "task already
      // running in this conversation") instead of a bare status code.
      let msg = `Request failed (${res.status})`;
      let activeRun = false;
      try {
        const data = (await res.json()) as { error?: string; activeRun?: boolean };
        if (data?.error) msg = data.error;
        activeRun = Boolean(data?.activeRun);
      } catch {
        /* non-JSON error body */
      }
      if (activeRun) {
        // Another run already owns this session server-side (started before
        // a reload, or from another tab) — mirror it instead of erroring: the
        // live poller shows the real task, and Stop still works.
        patchLive(sessionId, { running: false, queued: false, finishedAt: Date.now() });
        attachRemoteRun(sessionId);
        return;
      }
      throw new Error(msg);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop() ?? "";
      for (const block of blocks) applyStreamEvent(sessionId, block);
    }
    // Stream ended without a done/error event (e.g. server closed early).
    flushTokens(sessionId);
    const cur = useChatStream.getState().live[sessionId];
    if (cur?.running) {
      patchLive(sessionId, { running: false, finishedAt: Date.now() });
      if (cur.streamText.trim()) {
        // Keep whatever streamed as a local message; reconcile with the server.
        const msg: ChatMessage = {
          id: crypto.randomUUID(),
          sessionId,
          role: "assistant",
          content: cur.streamText,
          model,
          createdAt: new Date().toISOString(),
        };
        synthIds.add(msg.id);
        appendMessageTo(sessionId, msg);
        window.setTimeout(() => void reconcileSession(sessionId), 2500);
      }
      useChatStream.setState((s) => ({ sessionsVersion: s.sessionsVersion + 1 }));
    }
  } catch (err) {
    const aborted = err instanceof DOMException && err.name === "AbortError";
    flushTokens(sessionId);
    const live = useChatStream.getState().live[sessionId];
    if (aborted && live) {
      // User pressed Stop: keep the partial answer as a local message, then
      // reconcile with the server (it may still persist a longer answer).
      const partial = live.streamText;
      if (partial.trim()) {
        const msg: ChatMessage = {
          id: crypto.randomUUID(),
          sessionId,
          role: "assistant",
          content: partial,
          model,
          createdAt: new Date().toISOString(),
        };
        synthIds.add(msg.id);
        appendMessageTo(sessionId, msg);
      }
      patchLive(sessionId, { running: false, stopped: true, finishedAt: Date.now() });
      window.setTimeout(() => void reconcileSession(sessionId), 2500);
      toast("Generation stopped");
    } else if (live) {
      const msg = err instanceof Error ? err.message : "Generation failed";
      patchLive(sessionId, { running: false, error: msg, finishedAt: Date.now() });
      pushNotification(sessionId, "error", msg);
      toast.error(msg);
    }
  } finally {
    dropTokens(sessionId);
    aborters.delete(sessionId);
    activeSessionId = null;
    pumpQueue();
  }
}

/** Start the next queued run if no run is active. */
function pumpQueue(): void {
  if (activeSessionId) return;
  const next = runQueue.shift();
  if (!next) return;
  patchLive(next.sessionId, {
    queued: false,
    running: true,
    phase: "thinking",
    startedAt: Date.now(),
    statusDetail: null,
  });
  void runStream(next);
}

/* --------------------- remote runs (re-attach) ---------------------
 * The SSE stream lives in the page that started it. When that page
 * reloads (F5, browser crash), the connection dies — but the SERVER-side
 * agent loop keeps working. These helpers re-attach the UI to such runs
 * by polling /api/chat/active: the to-do list, phase and answer tail come
 * back live, and every poll tells the server somebody is still watching
 * (which keeps the run alive — see the send route's watchdog). */

const remotePollers = new Set<string>();
const REMOTE_POLL_MS = 2000;

interface RemoteRunInfo {
  sessionId: string;
  runId: string;
  startedAt: number;
  updatedAt: number;
  rounds: number;
  phase: string;
  detail: string;
  steps: TaskStep[];
  streamTail: string;
  lastToolName: string;
  lastToolOk: boolean | null;
}

/** Follow one server-side run: poll until it finishes, then reconcile the
 *  conversation (the finished answer is persisted server-side). */
function attachRemoteRun(sessionId: string, sessionTitle?: string): void {
  if (remotePollers.has(sessionId)) return;
  const st = useChatStream.getState();
  if (st.live[sessionId]?.running || st.live[sessionId]?.queued) return; // we own an SSE stream for it
  remotePollers.add(sessionId);
  const title = sessionTitle || st.live[sessionId]?.sessionTitle || "Chat";
  useChatStream.setState((s) => ({
    live: {
      ...s.live,
      [sessionId]: {
        ...emptyLive(sessionId, title),
        remote: true,
        phase: "thinking",
        statusDetail: "re-attached — task is running in the background",
      },
    },
  }));

  const stopPolling = () => {
    remotePollers.delete(sessionId);
  };

  const tick = async (): Promise<void> => {
    let finished = false;
    try {
      const res = await fetch("/api/chat/active", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId }),
      });
      if (res.ok) {
        const data = (await res.json()) as {
          run: RemoteRunInfo | null;
          lastRun?: { status: string; error: string } | null;
        };
        const run = data?.run;
        if (!run) {
          // The run ended while we were away — pull the persisted answer.
          finished = true;
          stopPolling();
          await reconcileSession(sessionId);
          // An interrupted remote run (rate-limit cut, server restart, stop)
          // surfaces the "Continue task" affordance — the transcript and
          // to-do list were saved server-side.
          const last = data?.lastRun;
          const ended =
            last?.status === "error"
              ? `Task failed${last.error ? `: ${last.error}` : ""}`
              : last?.status === "stopped"
                ? last.error || "Task stopped before completion"
                : null;
          patchLive(sessionId, {
            running: false,
            finishedAt: Date.now(),
            ...(ended ? { error: ended } : {}),
          });
          useChatStream.setState((s) => ({ sessionsVersion: s.sessionsVersion + 1 }));
          pumpQueue(); // a queued local task may now start
        } else {
          patchLive(sessionId, (cur) => ({
            phase: run.phase ?? null,
            statusDetail: run.detail || null,
            steps: Array.isArray(run.steps) ? run.steps : [],
            streamText: run.streamTail || "",
            startedAt: run.startedAt,
            tools: run.lastToolName
              ? [
                  ...cur.tools.filter((t) => t.id !== "remote-last"),
                  {
                    id: "remote-last",
                    name: run.lastToolName,
                    status: run.lastToolOk == null ? ("running" as const) : run.lastToolOk ? ("done" as const) : ("error" as const),
                  },
                ]
              : cur.tools,
          }));
        }
      }
    } catch {
      /* transient poll failure — retry on the next tick */
    }
    if (!finished && remotePollers.has(sessionId)) {
      window.setTimeout(() => void tick(), REMOTE_POLL_MS);
    }
  };
  void tick();
}

/** Discover server-side runs this tab doesn't know about (after a reload,
 *  or started from another tab) and attach a live poller to each. Called on
 *  app mount — a workplace task must survive the page being reloaded. */
export async function syncRemoteRuns(): Promise<void> {
  try {
    const data = await apiGet<{ runs: RemoteRunInfo[] }>("/api/chat/active");
    for (const run of data.runs ?? []) {
      if (run?.sessionId) attachRemoteRun(run.sessionId);
    }
  } catch {
    /* offline / older server — no remote runs to attach */
  }
}

export const useChatStream = create<ChatStreamState>((set) => ({
  live: {},
  messages: {},
  activeChatId: null,
  sessionsVersion: 0,
  notifications: [],

  setActiveChat: (activeChatId) => set({ activeChatId }),

  setMessages: (sessionId, msgs) =>
    set((s) => ({ messages: { ...s.messages, [sessionId]: msgs } })),

  appendMessage: (sessionId, msg) => appendMessageTo(sessionId, msg),

  dropSession: (sessionId) =>
    set((s) => {
      const { [sessionId]: _live, ...liveRest } = s.live;
      const { [sessionId]: _msgs, ...msgRest } = s.messages;
      return {
        live: liveRest,
        messages: msgRest,
        activeChatId: s.activeChatId === sessionId ? null : s.activeChatId,
      };
    }),

  isStreaming: (sessionId) => (sessionId ? Boolean(useChatStream.getState().live[sessionId]?.running) : false),

  isBusy: (sessionId) => {
    const st = useChatStream.getState();
    if (sessionId && (st.live[sessionId]?.running || st.live[sessionId]?.queued)) return true;
    if (sessionId && remotePollers.has(sessionId)) return true; // server-side run
    return Boolean(activeSessionId) || runQueue.length > 0;
  },

  startStream: ({ sessionId, content, attachmentIds, userMessage, model, sessionTitle }) => {
    const st = useChatStream.getState();
    if (st.live[sessionId]?.running || st.live[sessionId]?.queued) return;
    // A server-side run owns this session (started before a reload, or from
    // another tab) — follow it instead of racing it with a second loop.
    if (remotePollers.has(sessionId)) {
      toast(`A task is already running in this conversation — watch it below or press Stop first`);
      return;
    }
    const title = sessionTitle || st.live[sessionId]?.sessionTitle || "Chat";
    const run: QueuedRun = { sessionId, content, attachmentIds, model, sessionTitle: title };

    if (activeSessionId || runQueue.length > 0) {
      // Another task is working: queue this one — it starts automatically
      // the moment the current run finishes (tasks run one by one).
      runQueue.push(run);
      set((s) => ({
        messages: { ...s.messages, [sessionId]: [...(s.messages[sessionId] ?? []), userMessage] },
        live: {
          ...s.live,
          [sessionId]: {
            ...emptyLive(sessionId, title),
            running: false,
            queued: true,
            phase: "queued",
          },
        },
        activeChatId: sessionId,
      }));
      toast(`Queued — starts when the current task finishes`);
      return;
    }

    set((s) => ({
      messages: { ...s.messages, [sessionId]: [...(s.messages[sessionId] ?? []), userMessage] },
      live: { ...s.live, [sessionId]: emptyLive(sessionId, title) },
      activeChatId: sessionId,
    }));
    void runStream(run);
  },

  /** Resume a run that died with an error: the server injects a continuation
   *  instruction (no new user message) and the agent picks up where it
   *  stopped. Respects the global queue like any other task. */
  continueStream: ({ sessionId, sessionTitle }) => {
    const st = useChatStream.getState();
    const live = st.live[sessionId];
    if (!live || live.running || live.queued) return; // nothing to continue
    const title = sessionTitle || live.sessionTitle || "Chat";
    const run: QueuedRun = {
      sessionId,
      content: "",
      attachmentIds: [],
      model: "",
      sessionTitle: title,
      continueTask: true,
    };
    // Fresh live state (the error text vanishes; a new answer is on its way).
    const reset = { ...emptyLive(sessionId, title), error: null as string | null };
    if (activeSessionId || runQueue.length > 0) {
      runQueue.push(run);
      useChatStream.setState((s) => ({
        live: { ...s.live, [sessionId]: { ...reset, running: false, queued: true, phase: "queued" } },
        activeChatId: sessionId,
      }));
      toast(`Continuation queued — starts when the current task finishes`);
      return;
    }
    useChatStream.setState((s) => ({
      live: { ...s.live, [sessionId]: reset },
      activeChatId: sessionId,
    }));
    void runStream(run);
  },

  stopStream: (sessionId) => {
    const live = useChatStream.getState().live[sessionId];
    // A queued run that hasn't started: just remove it from the queue.
    if (live?.queued) {
      const idx = runQueue.findIndex((r) => r.sessionId === sessionId);
      if (idx >= 0) runQueue.splice(idx, 1);
      patchLive(sessionId, { queued: false, running: false, stopped: true, finishedAt: Date.now() });
      toast("Queued task cancelled");
      return;
    }
    aborters.get(sessionId)?.abort();
    // Also tell the server to break the agent loop — with "infinite" effort
    // it would otherwise keep working through tool rounds.
    void fetch("/api/chat/stop", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId }),
    }).catch(() => {});
  },

  dismissNotification: (id) =>
    set((s) => ({ notifications: s.notifications.filter((n) => n.id !== id) })),
}));
