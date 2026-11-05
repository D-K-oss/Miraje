"use client";

/**
 * Miraje — global chat stream state.
 *
 * Chat streaming state (thinking box, tool steps, live text, sources) lives in
 * this module-level Zustand store instead of the ChatView component, so it
 * SURVIVES view switches: the SSE fetch loop runs outside React and keeps
 * updating the store while the user is anywhere else in the app. Coming back
 * to the Chat section re-renders the exact live state, and finished runs are
 * merged into the per-session message cache (plus persisted server-side).
 */

import { create } from "zustand";
import { toast } from "sonner";
import { apiGet } from "./api";
import type { ChatMessage, SourceRef } from "./types";

export interface ToolActivity {
  id: string;
  name: string;
  status: "running" | "done" | "error";
  summary?: string;
  detail?: string;
}

/** Live, in-flight state of one session's generation. */
export interface ChatLiveState {
  sessionId: string;
  running: boolean;
  streamText: string;
  reasoningText: string;
  phase: string | null;
  statusDetail: string | null;
  sources: SourceRef[];
  tools: ToolActivity[];
  error: string | null;
  startedAt: number;
  finishedAt: number | null;
  /** assistant message the run produced (also appended to `messages`). */
  doneMessage: ChatMessage | null;
  doneAt: number | null;
  stopped: boolean;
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

  setActiveChat: (id: string | null) => void;
  setMessages: (sessionId: string, msgs: ChatMessage[]) => void;
  appendMessage: (sessionId: string, msg: ChatMessage) => void;
  dropSession: (sessionId: string) => void;
  isStreaming: (sessionId: string | null | undefined) => boolean;
  startStream: (input: {
    sessionId: string;
    content: string;
    attachmentIds: string[];
    userMessage: ChatMessage;
    model: string;
  }) => void;
  stopStream: (sessionId: string) => void;
}

/** Abort controllers for in-flight streams (module scope, not React state). */
const aborters = new Map<string, AbortController>();
/** ids of locally-synthesized stop bubbles (reconciled against the server). */
const synthIds = new Set<string>();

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

function emptyLive(sessionId: string): ChatLiveState {
  return {
    sessionId,
    running: true,
    streamText: "",
    reasoningText: "",
    phase: "thinking",
    statusDetail: null,
    sources: [],
    tools: [],
    error: null,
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
  } else if (event === "title") {
    useChatStream.setState((s) => ({ sessionsVersion: s.sessionsVersion + 1 }));
  } else if (event === "thinking") {
    if (typeof obj.text === "string" && obj.text) {
      patchLive(sessionId, (cur) => ({ reasoningText: cur.reasoningText + obj.text }));
    }
  } else if (event === "replace") {
    if (typeof obj.text === "string") patchLive(sessionId, { streamText: obj.text });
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
  } else if (event === "delta") {
    if (typeof obj.text === "string") {
      patchLive(sessionId, (cur) => ({ streamText: cur.streamText + obj.text }));
    }
  } else if (event === "done") {
    const msg: ChatMessage = {
      id: typeof obj.messageId === "string" ? obj.messageId : crypto.randomUUID(),
      sessionId,
      role: "assistant",
      content: typeof obj.content === "string" ? obj.content : "",
      model: typeof obj.model === "string" ? obj.model : "",
      sources: JSON.stringify(Array.isArray(obj.sources) ? (obj.sources as SourceRef[]) : []),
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
  } else if (event === "error") {
    const msg = typeof obj.message === "string" ? obj.message : "Generation failed";
    patchLive(sessionId, { running: false, error: msg, finishedAt: Date.now() });
    useChatStream.setState((s) => ({ sessionsVersion: s.sessionsVersion + 1 }));
    toast.error(msg);
  }
}

/** The SSE fetch loop — OUTSIDE React so unmounting the ChatView never kills it. */
async function runStream(sessionId: string, content: string, attachmentIds: string[], model: string): Promise<void> {
  const controller = new AbortController();
  aborters.set(sessionId, controller);
  try {
    const res = await fetch("/api/chat/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId, content, attachmentIds }),
      signal: controller.signal,
    });
    if (!res.ok || !res.body) throw new Error(`Request failed (${res.status})`);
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
      toast.error(msg);
    }
  } finally {
    aborters.delete(sessionId);
  }
}

export const useChatStream = create<ChatStreamState>((set) => ({
  live: {},
  messages: {},
  activeChatId: null,
  sessionsVersion: 0,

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

  startStream: ({ sessionId, content, attachmentIds, userMessage, model }) => {
    if (useChatStream.getState().live[sessionId]?.running) return;
    set((s) => ({
      messages: { ...s.messages, [sessionId]: [...(s.messages[sessionId] ?? []), userMessage] },
      live: { ...s.live, [sessionId]: emptyLive(sessionId) },
      activeChatId: sessionId,
    }));
    void runStream(sessionId, content, attachmentIds, model);
  },

  stopStream: (sessionId) => {
    aborters.get(sessionId)?.abort();
    // Also tell the server to break the agent loop — with "infinite" effort
    // it would otherwise keep working through tool rounds.
    void fetch("/api/chat/stop", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId }),
    }).catch(() => {});
  },
}));
