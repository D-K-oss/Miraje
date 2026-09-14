"use client";

// Miraje — Chat view: sessions sidebar, streaming SSE chat, prompt library.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import { toast } from "sonner";
import {
  ArrowDown,
  ArrowUp,
  BookOpen,
  Check,
  Cloud,
  Cpu,
  Download,
  Globe,
  Info,
  Loader2,
  MessageSquare,
  MoreHorizontal,
  PenLine,
  Pencil,
  Pin,
  PinOff,
  Plug,
  Plus,
  Search,
  Square,
  Trash2,
  Wrench,
  X,
} from "lucide-react";

import { apiGet, apiSend, downloadText, relativeTime } from "@/lib/miraje/api";
import { loadSettings, useMiraje } from "@/lib/miraje/store";
import {
  PERSONAS,
  type AiEngineInfo,
  type ChatMessage,
  type ChatSessionMeta,
  type PromptItem,
} from "@/lib/miraje/types";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

// Client mirror of MODEL_CONFIGS (server.ts is server-only).
const MODELS: { id: string; label: string }[] = [
  { id: "miraje-core", label: "Miraje Core — balanced" },
  { id: "miraje-reason", label: "Miraje Reason — deep thinking" },
  { id: "miraje-swift", label: "Miraje Swift — fast" },
];

const SUGGESTIONS = [
  "Search the web for today's top AI news",
  "Use my skills to convert 180 lb to kg",
  "Draft a polite follow-up email",
  "Remember that I prefer concise answers",
];

interface ToolActivity {
  id: string;
  name: string;
  status: "running" | "done" | "error";
  summary?: string;
}

function engineLabel(mode: AiEngineInfo["provider"]["mode"]): { text: string; icon: typeof Cloud } {
  if (mode === "openai") return { text: "OpenAI-compatible", icon: Plug };
  if (mode === "local") return { text: "Local model", icon: Cpu };
  return { text: "Built-in engine", icon: Cloud };
}

interface SessionRow extends ChatSessionMeta {
  _count?: { messages: number };
}

interface FullSession extends ChatSessionMeta {
  messages: ChatMessage[];
}

function modelShort(id: string): string {
  const m = MODELS.find((x) => x.id === id);
  return m ? m.label.split("—")[0].replace("Miraje", "").trim() || "Core" : id;
}

function phaseLabel(phase: string | null): string | null {
  switch (phase) {
    case "title":
      return "Naming the conversation…";
    case "search":
      return "Searching the web…";
    case "agent":
      return "Working with tools…";
    case "thinking":
      return "Thinking…";
    default:
      return null;
  }
}

export default function ChatView() {
  const { chatSessionId } = useMiraje();

  const [sessions, setSessions] = useState<SessionRow[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [query, setQuery] = useState("");

  // composer/header controls (defaults for a new chat, synced to the active session)
  const [model, setModel] = useState("miraje-core");
  const [persona, setPersona] = useState("assistant");
  const [customPrompt, setCustomPrompt] = useState("");
  const [webSearch, setWebSearch] = useState(false);

  // streaming
  const [streaming, setStreaming] = useState(false);
  const [streamText, setStreamText] = useState("");
  const [phase, setPhase] = useState<string | null>(null);
  const [sourcesCount, setSourcesCount] = useState(0);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [toolActivity, setToolActivity] = useState<ToolActivity[]>([]);
  const [engineMode, setEngineMode] = useState<AiEngineInfo["provider"]["mode"]>("builtin");

  const [displayName, setDisplayName] = useState("");
  const [sendOnEnter, setSendOnEnter] = useState(true);
  const [atBottom, setAtBottom] = useState(true);

  const [promptsOpen, setPromptsOpen] = useState(false);
  const [prompts, setPrompts] = useState<PromptItem[] | null>(null);

  const [renameId, setRenameId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const taRef = useRef<HTMLTextAreaElement | null>(null);
  const streamRef = useRef("");
  const activeIdRef = useRef<string | null>(null);
  // bumped whenever the visible conversation is swapped; guards late stream callbacks
  const viewTokenRef = useRef(0);

  activeIdRef.current = activeId;

  const refreshSessions = useCallback(async (): Promise<SessionRow[]> => {
    try {
      const rows = await apiGet<SessionRow[]>("/api/chat/sessions");
      setSessions(rows);
      return rows;
    } catch {
      toast.error("Could not load conversations");
      return [];
    }
  }, []);

  const loadSession = useCallback(async (id: string) => {
    viewTokenRef.current += 1;
    abortRef.current?.abort();
    try {
      const s = await apiGet<FullSession>(`/api/chat/sessions/${id}`);
      setActiveId(s.id);
      setMessages(s.messages);
      setModel(s.model);
      setPersona(s.persona);
      setCustomPrompt(s.systemPrompt);
      setWebSearch(s.webSearch);
      setStreaming(false);
      setStreamText("");
      streamRef.current = "";
      setPhase(null);
      setSourcesCount(0);
      setErrorText(null);
      setToolActivity([]);
      setAtBottom(true);
    } catch {
      toast.error("Could not open conversation");
    }
  }, []);

  // initial load: local settings + session list (+ deep-linked session)
  useEffect(() => {
    const s = loadSettings();
    setDisplayName(s.displayName);
    setSendOnEnter(s.sendOnEnter);
    void refreshSessions();
    if (chatSessionId) void loadSession(chatSessionId);
    void apiGet<AiEngineInfo>("/api/ai-engine")
      .then((info) => setEngineMode(info.provider.mode))
      .catch(() => {});
  }, []);

  // react to cross-view navigation (command palette, search, …)
  useEffect(() => {
    if (chatSessionId && chatSessionId !== activeIdRef.current) {
      void loadSession(chatSessionId);
    }
  }, [chatSessionId, loadSession]);

  // keep pinned to bottom while streaming unless the user scrolled up
  useEffect(() => {
    if (!atBottom) return;
    const el = scrollRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: "auto" });
  }, [messages, streamText, phase, toolActivity, atBottom]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 80);
  };

  const filteredSessions = useMemo(() => {
    const q = query.trim().toLowerCase();
    return sessions
      .filter((s) => !q || s.title.toLowerCase().includes(q))
      .sort((a, b) =>
        a.pinned === b.pinned
          ? b.updatedAt.localeCompare(a.updatedAt)
          : a.pinned
            ? -1
            : 1
      );
  }, [sessions, query]);

  const activeSession = sessions.find((s) => s.id === activeId) ?? null;

  // ---------- session actions ----------

  const newChat = useCallback(
    async (overrides?: { persona?: string; model?: string; webSearch?: boolean; systemPrompt?: string }) => {
      viewTokenRef.current += 1;
      abortRef.current?.abort();
      try {
        const created = await apiSend<ChatSessionMeta>("/api/chat/sessions", "POST", {
          persona: overrides?.persona ?? persona,
          model: overrides?.model ?? model,
          webSearch: overrides?.webSearch ?? webSearch,
          systemPrompt: overrides?.systemPrompt ?? (persona === "custom" ? customPrompt : ""),
        });
        setSessions((prev) => [created, ...prev]);
        setActiveId(created.id);
        setMessages([]);
        setStreaming(false);
        setStreamText("");
        streamRef.current = "";
        setPhase(null);
        setSourcesCount(0);
        setErrorText(null);
        setToolActivity([]);
        return created;
      } catch {
        toast.error("Could not start a new chat");
        return null;
      }
    },
    [persona, model, webSearch, customPrompt]
  );

  const patchActive = useCallback(
    async (data: Partial<Pick<ChatSessionMeta, "model" | "persona" | "systemPrompt" | "webSearch">>) => {
      const id = activeIdRef.current;
      if (!id) return false;
      try {
        const updated = await apiSend<ChatSessionMeta>(`/api/chat/sessions/${id}`, "PATCH", data);
        setSessions((prev) => prev.map((s) => (s.id === updated.id ? { ...s, ...updated } : s)));
        return true;
      } catch {
        toast.error("Could not update the conversation");
        return false;
      }
    },
    []
  );

  const changeModel = (v: string) => {
    setModel(v);
    if (activeId) void patchActive({ model: v });
  };

  const changePersona = (v: string) => {
    setPersona(v);
    if (activeId) void patchActive({ persona: v });
  };

  const saveCustomPrompt = () => {
    if (activeId) void patchActive({ persona: "custom", systemPrompt: customPrompt });
    toast.success("System prompt saved");
  };

  const toggleWebSearch = () => {
    const next = !webSearch;
    setWebSearch(next);
    if (activeId) void patchActive({ webSearch: next });
  };

  const togglePin = async (s: SessionRow) => {
    try {
      const updated = await apiSend<ChatSessionMeta>(`/api/chat/sessions/${s.id}`, "PATCH", {
        pinned: !s.pinned,
      });
      setSessions((prev) => prev.map((x) => (x.id === updated.id ? { ...x, ...updated } : x)));
    } catch {
      toast.error("Could not update pin");
    }
  };

  const startRename = (s: SessionRow) => {
    setRenameId(s.id);
    setRenameValue(s.title);
  };

  const commitRename = async () => {
    const id = renameId;
    const title = renameValue.trim();
    setRenameId(null);
    if (!id || !title) return;
    try {
      const updated = await apiSend<ChatSessionMeta>(`/api/chat/sessions/${id}`, "PATCH", { title });
      setSessions((prev) => prev.map((s) => (s.id === updated.id ? { ...s, ...updated } : s)));
    } catch {
      toast.error("Rename failed");
    }
  };

  const deleteSession = async (s: SessionRow) => {
    if (!window.confirm(`Delete “${s.title}”? This cannot be undone.`)) return;
    try {
      await apiSend(`/api/chat/sessions/${s.id}`, "DELETE");
      setSessions((prev) => prev.filter((x) => x.id !== s.id));
      if (s.id === activeIdRef.current) {
        viewTokenRef.current += 1;
        abortRef.current?.abort();
        setActiveId(null);
        setMessages([]);
        setStreaming(false);
        setStreamText("");
        setPhase(null);
      }
      toast.success("Conversation deleted");
    } catch {
      toast.error("Delete failed");
    }
  };

  const exportSession = async (s: SessionRow) => {
    try {
      const full = await apiGet<FullSession>(`/api/chat/sessions/${s.id}`);
      const lines: string[] = [`# ${full.title}`, ""];
      for (const m of full.messages) {
        if (m.role === "system") continue;
        const who = m.role === "user" ? "You" : `Miraje${m.model ? ` (${m.model})` : ""}`;
        lines.push(`**${who}** · ${new Date(m.createdAt).toLocaleString()}`, "", m.content, "", "---", "");
      }
      const safe = full.title.replace(/[^\w- ]+/g, "").trim() || "chat";
      downloadText(`${safe}.md`, lines.join("\n"), "text/markdown");
      toast.success("Chat exported");
    } catch {
      toast.error("Export failed");
    }
  };

  const exportActive = () => {
    if (activeSession) void exportSession(activeSession);
  };

  // ---------- prompt library ----------

  const openPrompts = async () => {
    setPromptsOpen(true);
    if (!prompts) {
      try {
        setPrompts(await apiGet<PromptItem[]>("/api/prompts"));
      } catch {
        toast.error("Could not load the prompt library");
        setPrompts([]);
      }
    }
  };

  const applyPrompt = (p: PromptItem) => {
    setInput(p.content);
    setPromptsOpen(false);
    const ta = taRef.current;
    if (ta) {
      ta.style.height = "auto";
      ta.style.height = `${Math.min(ta.scrollHeight, 144)}px`;
      ta.focus();
    }
  };

  // ---------- streaming send ----------

  const stop = () => abortRef.current?.abort();

  const send = async () => {
    const content = input.trim();
    if (!content || streaming) return;
    setErrorText(null);

    let sessionId = activeId;
    if (!sessionId) {
      const created = await newChat();
      if (!created) return;
      sessionId = created.id;
    }
    const sid = sessionId;
    const token = viewTokenRef.current;

    setInput("");
    const ta = taRef.current;
    if (ta) ta.style.height = "auto";

    const userMsg: ChatMessage = {
      id: crypto.randomUUID(),
      sessionId: sid,
      role: "user",
      content,
      model: "",
      createdAt: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, userMsg]);
    streamRef.current = "";
    setStreamText("");
    setSourcesCount(0);
    setToolActivity([]);
    setPhase("thinking");
    setStreaming(true);
    setAtBottom(true);

    const controller = new AbortController();
    abortRef.current = controller;

    const handleEvent = (block: string) => {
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
        if (typeof obj.phase === "string") setPhase(obj.phase);
      } else if (event === "title") {
        if (typeof obj.title === "string") {
          const title = obj.title;
          setSessions((prev) => prev.map((s) => (s.id === sid ? { ...s, title } : s)));
        }
      } else if (event === "sources") {
        if (Array.isArray(obj.results)) setSourcesCount(obj.results.length);
      } else if (event === "tool") {
        if (typeof obj.id === "string" && typeof obj.name === "string") {
          const id = obj.id;
          const name = obj.name;
          setToolActivity((prev) => [
            ...prev.filter((t) => t.id !== id),
            { id, name, status: "running" },
          ]);
        }
      } else if (event === "tool_result") {
        if (typeof obj.id === "string") {
          const id = obj.id;
          const status = obj.ok ? "done" : "error";
          const summary = typeof obj.summary === "string" ? obj.summary : "";
          setToolActivity((prev) =>
            prev.map((t) => (t.id === id ? { ...t, status: status as ToolActivity["status"], summary } : t))
          );
        }
      } else if (event === "delta") {
        if (typeof obj.text === "string") {
          streamRef.current += obj.text;
          setStreamText(streamRef.current);
        }
      } else if (event === "done") {
        setMessages((prev) => [
          ...prev,
          {
            id: typeof obj.messageId === "string" ? obj.messageId : crypto.randomUUID(),
            sessionId: sid,
            role: "assistant",
            content: typeof obj.content === "string" ? obj.content : streamRef.current,
            model: typeof obj.model === "string" ? obj.model : model,
            createdAt: new Date().toISOString(),
          },
        ]);
        streamRef.current = "";
        setStreamText("");
      } else if (event === "error") {
        const msg = typeof obj.message === "string" ? obj.message : "Generation failed";
        setErrorText(msg);
        toast.error(msg);
      }
    };

    const finalize = async (aborted: boolean) => {
      setStreaming(false);
      setPhase(null);
      abortRef.current = null;
      void refreshSessions();
      if (aborted && viewTokenRef.current === token) {
        // The server may still persist the (full) answer — reconcile shortly after.
        window.setTimeout(async () => {
          if (viewTokenRef.current !== token) return;
          try {
            const s = await apiGet<FullSession>(`/api/chat/sessions/${sid}`);
            setMessages((prev) =>
              viewTokenRef.current === token && s.messages.length >= prev.length
                ? s.messages
                : prev
            );
          } catch {
            /* ignore */
          }
        }, 2500);
      }
    };

    try {
      const res = await fetch("/api/chat/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: sid, content }),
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
        for (const block of blocks) handleEvent(block);
      }
      await finalize(false);
    } catch (err) {
      const aborted = err instanceof DOMException && err.name === "AbortError";
      const stillCurrent = viewTokenRef.current === token;
      if (aborted) {
        if (stillCurrent) {
          const partial = streamRef.current;
          if (partial.trim()) {
            setMessages((prev) => [
              ...prev,
              {
                id: crypto.randomUUID(),
                sessionId: sid,
                role: "assistant",
                content: partial,
                model,
                createdAt: new Date().toISOString(),
              },
            ]);
          }
          toast("Generation stopped");
        }
        streamRef.current = "";
        setStreamText("");
      } else {
        const msg = err instanceof Error ? err.message : "Generation failed";
        if (stillCurrent) setErrorText(msg);
        toast.error(msg);
      }
      await finalize(aborted);
    }
  };

  const onComposerKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && sendOnEnter && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  };

  const growComposer = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setInput(e.target.value);
    const ta = e.target;
    ta.style.height = "auto";
    ta.style.height = `${Math.min(ta.scrollHeight, 144)}px`;
  };

  const empty = messages.length === 0 && !streaming;

  // ---------- render ----------

  return (
    <div className="flex h-full min-h-0">
      {/* Sessions sidebar */}
      <aside className="hidden w-72 shrink-0 flex-col border-r border-border bg-sidebar/40 lg:flex">
        <div className="p-3 pb-2">
          <Button
            variant="outline"
            onClick={() => void newChat()}
            className="w-full justify-start gap-2 rounded-xl text-sm"
            aria-label="New chat"
          >
            <Plus className="size-4" /> New chat
          </Button>
          <div className="relative mt-2">
            <Search className="absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search chats"
              aria-label="Search chats"
              className="h-8 rounded-lg border-border/70 pl-8 text-xs"
            />
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
          {filteredSessions.length === 0 ? (
            <p className="px-2 py-8 text-center text-xs text-muted-foreground">
              {sessions.length === 0 ? "No conversations yet" : "No matches"}
            </p>
          ) : (
            <div className="flex flex-col gap-0.5">
              {filteredSessions.map((s) => (
                <div
                  key={s.id}
                  className={cn(
                    "group relative flex items-center rounded-lg pr-1 transition-colors",
                    s.id === activeId ? "bg-accent text-accent-foreground" : "hover:bg-accent/50"
                  )}
                >
                  <button
                    type="button"
                    onClick={() => void loadSession(s.id)}
                    className="flex min-w-0 flex-1 flex-col items-start px-2.5 py-2 text-left"
                  >
                    <span className="flex w-full items-center gap-1.5">
                      {s.pinned && <Pin className="size-3 shrink-0 text-primary" />}
                      <span className="truncate text-[13px] font-medium">{s.title}</span>
                    </span>
                    <span className="text-[11px] text-muted-foreground">
                      {relativeTime(s.updatedAt)}
                      {s._count ? ` · ${s._count.messages} msg` : ""}
                    </span>
                  </button>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={`Actions for ${s.title}`}
                        className="size-6 shrink-0 rounded-md opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100"
                      >
                        <MoreHorizontal className="size-3.5" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="w-44">
                      <DropdownMenuItem onClick={() => void togglePin(s)}>
                        {s.pinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
                        {s.pinned ? "Unpin" : "Pin"}
                      </DropdownMenuItem>
                      <DropdownMenuItem onClick={() => startRename(s)}>
                        <Pencil className="size-3.5" /> Rename
                      </DropdownMenuItem>
                      <DropdownMenuItem onClick={() => void exportSession(s)}>
                        <Download className="size-3.5" /> Export .md
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        className="text-destructive focus:text-destructive"
                        onClick={() => void deleteSession(s)}
                      >
                        <Trash2 className="size-3.5" /> Delete
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              ))}
            </div>
          )}
        </div>
      </aside>

      {/* Conversation column */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Header controls */}
        <header className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="flex h-8 items-center gap-1.5 rounded-lg border border-border/70 px-2.5 text-[11px] text-muted-foreground">
                {(() => {
                  const eng = engineLabel(engineMode);
                  const Icon = eng.icon;
                  return <Icon className="size-3" />;
                })()}
                {engineLabel(engineMode).text}
              </span>
            </TooltipTrigger>
            <TooltipContent>
              Active engine — change it in Settings → AI engine
            </TooltipContent>
          </Tooltip>

          <Select value={model} onValueChange={changeModel}>
            <SelectTrigger
              size="sm"
              aria-label="Model"
              className="h-8 w-[200px] rounded-lg border-border/70 text-xs"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {MODELS.map((m) => (
                <SelectItem key={m.id} value={m.id} className="text-xs">
                  {m.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Select value={persona} onValueChange={changePersona}>
            <SelectTrigger
              size="sm"
              aria-label="Persona"
              className="h-8 w-[150px] rounded-lg border-border/70 text-xs"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {PERSONAS.map((p) => (
                <SelectItem key={p.id} value={p.id} className="text-xs">
                  <span className="mr-1.5">{p.emoji}</span>
                  {p.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          {persona === "custom" && (
            <Popover>
              <PopoverTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Edit system prompt"
                  className="size-8 rounded-lg text-muted-foreground hover:text-foreground"
                >
                  <PenLine className="size-3.5" />
                </Button>
              </PopoverTrigger>
              <PopoverContent align="start" className="w-80 p-3">
                <p className="mb-2 text-xs font-medium">Custom system prompt</p>
                <Textarea
                  value={customPrompt}
                  onChange={(e) => setCustomPrompt(e.target.value)}
                  placeholder="Describe how Miraje should behave…"
                  className="min-h-24 resize-none text-xs"
                />
                <Button size="sm" className="mt-2 w-full rounded-lg text-xs" onClick={saveCustomPrompt}>
                  Save prompt
                </Button>
              </PopoverContent>
            </Popover>
          )}

          <div className="flex-1" />

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                aria-label="Toggle web search"
                aria-pressed={webSearch}
                onClick={toggleWebSearch}
                className={cn(
                  "size-8 rounded-lg",
                  webSearch ? "text-primary" : "text-muted-foreground hover:text-foreground"
                )}
              >
                <Globe className="size-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Web search {webSearch ? "on" : "off"}</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                aria-label="Conversation info"
                className="size-8 rounded-lg text-muted-foreground hover:text-foreground"
              >
                <Info className="size-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>
              {activeSession
                ? `${messages.length}${streaming ? " + streaming" : ""} messages · updated ${relativeTime(
                    activeSession.updatedAt
                  )}`
                : "No conversation selected"}
            </TooltipContent>
          </Tooltip>

          <Button
            variant="ghost"
            size="icon"
            aria-label="Export chat as markdown"
            onClick={exportActive}
            disabled={!activeSession || messages.length === 0}
            className="size-8 rounded-lg text-muted-foreground hover:text-foreground"
          >
            <Download className="size-4" />
          </Button>
        </header>

        {/* Messages */}
        <div className="relative min-h-0 flex-1">
          <div
            ref={scrollRef}
            onScroll={onScroll}
            className="absolute inset-0 overflow-y-auto"
            aria-label="Conversation"
          >
            {empty ? (
              <div className="flex min-h-full flex-1 flex-col items-center justify-center gap-6 px-6 py-16">
                <div className="rounded-t-full border border-border bg-card p-4">
                  <img src="/miraje-logo.png" alt="Miraje" className="size-16" />
                </div>
                <div className="text-center">
                  <h2 className="text-lg font-medium tracking-tight">
                    How can I help, {displayName || "friend"}?
                  </h2>
                  <p className="mt-1 text-sm text-muted-foreground">
                    Ask anything below — or start from a suggestion.
                  </p>
                </div>
                <div className="grid w-full max-w-md grid-cols-2 gap-2">
                  {SUGGESTIONS.map((s) => (
                    <button
                      key={s}
                      type="button"
                      onClick={() => {
                        setInput(s);
                        const ta = taRef.current;
                        if (ta) ta.focus();
                      }}
                      className="rounded-xl border border-border bg-card px-3.5 py-2.5 text-left text-[13px] text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
                    >
                      {s}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-4 py-6">
                {messages.map((m) =>
                  m.role === "user" ? (
                    <div key={m.id} className="flex justify-end">
                      <div className="max-w-[85%] whitespace-pre-wrap rounded-2xl bg-secondary px-4 py-2.5 text-sm">
                        {m.content}
                      </div>
                    </div>
                  ) : (
                    <div key={m.id} className="flex gap-3">
                      <img
                        src="/miraje-logo.png"
                        alt="Miraje"
                        className="mt-0.5 size-6 shrink-0 rounded-full border border-border bg-card"
                      />
                      <div className="min-w-0 max-w-[85%]">
                        <div className="mb-1 flex items-center gap-1.5 text-xs text-muted-foreground">
                          <span className="font-medium text-foreground/80">Miraje</span>
                          <span>·</span>
                          <span>{modelShort(m.model) || "Core"}</span>
                        </div>
                        <div className="md-body text-sm">
                          <ReactMarkdown>{m.content}</ReactMarkdown>
                        </div>
                      </div>
                    </div>
                  )
                )}

                {streaming && (
                  <div className="flex gap-3">
                    <img
                      src="/miraje-logo.png"
                      alt="Miraje"
                      className="mt-0.5 size-6 shrink-0 rounded-full border border-border bg-card"
                    />
                    <div className="min-w-0 max-w-[85%]">
                      {toolActivity.length > 0 && (
                        <div className="mb-2 flex flex-wrap gap-1.5">
                          {toolActivity.map((t) => (
                            <span
                              key={t.id}
                              className={cn(
                                "inline-flex max-w-[320px] items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px]",
                                t.status === "running" && "border-border bg-secondary/60 text-muted-foreground",
                                t.status === "done" && "border-primary/30 bg-primary/10 text-foreground",
                                t.status === "error" && "border-destructive/30 bg-destructive/10 text-destructive"
                              )}
                              title={t.summary}
                            >
                              {t.status === "running" ? (
                                <Loader2 className="size-3 animate-spin" />
                              ) : t.status === "done" ? (
                                <Check className="size-3 text-primary" />
                              ) : (
                                <X className="size-3" />
                              )}
                              <Wrench className="size-3 shrink-0" />
                              <span className="truncate font-mono">{t.name}</span>
                              {t.summary && t.status !== "running" && (
                                <span className="hidden truncate opacity-70 sm:inline">· {t.summary}</span>
                              )}
                            </span>
                          ))}
                        </div>
                      )}
                      {streamText ? (
                        <>
                          {sourcesCount > 0 && (
                            <p className="mb-1.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                              <Globe className="size-3" /> {sourcesCount} web sources
                            </p>
                          )}
                          <div className="md-body md-caret text-sm">
                            <ReactMarkdown>{streamText}</ReactMarkdown>
                          </div>
                        </>
                      ) : (
                        <p className="anim-pulse-soft flex items-center gap-1.5 text-sm text-muted-foreground">
                          {phaseLabel(phase) ?? "Thinking…"}
                        </p>
                      )}
                    </div>
                  </div>
                )}

                {errorText && !streaming && (
                  <div className="rounded-xl border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-sm text-destructive">
                    {errorText}
                  </div>
                )}
              </div>
            )}
          </div>

          {!atBottom && (
            <Button
              variant="outline"
              size="icon"
              aria-label="Jump to latest"
              onClick={() => {
                setAtBottom(true);
                const el = scrollRef.current;
                if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
              }}
              className="absolute bottom-4 left-1/2 size-8 -translate-x-1/2 rounded-full border-border bg-card/90 shadow-md backdrop-blur"
            >
              <ArrowDown className="size-4" />
            </Button>
          )}
        </div>

        {/* Composer */}
        <div className="border-t border-border">
          <div className="mx-auto w-full max-w-3xl px-4 py-3">
            <div className="flex items-end gap-2 rounded-2xl border border-border bg-card px-3 py-2 transition-shadow focus-within:ring-1 focus-within:ring-ring/40">
              <Textarea
                ref={taRef}
                rows={1}
                value={input}
                onChange={growComposer}
                onKeyDown={onComposerKeyDown}
                placeholder="Message Miraje…"
                aria-label="Message Miraje"
                className="max-h-36 min-h-9 flex-1 resize-none border-0 bg-transparent px-1.5 py-1.5 text-sm focus-visible:ring-0"
              />
              <div className="flex items-center gap-1 pb-0.5">
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Prompt library"
                  onClick={() => void openPrompts()}
                  className="size-8 rounded-full text-muted-foreground hover:text-foreground"
                >
                  <BookOpen className="size-4" />
                </Button>
                {streaming ? (
                  <Button
                    size="icon"
                    aria-label="Stop generating"
                    onClick={stop}
                    className="size-9 rounded-full"
                  >
                    <Square className="size-3.5 fill-current" />
                  </Button>
                ) : (
                  <Button
                    size="icon"
                    aria-label="Send message"
                    onClick={() => void send()}
                    disabled={!input.trim()}
                    className="size-9 rounded-full"
                  >
                    <ArrowUp className="size-4" />
                  </Button>
                )}
              </div>
            </div>
            <p className="mt-1.5 flex items-center justify-center gap-1 text-center text-[11px] text-muted-foreground">
              <MessageSquare className="size-3" />
              Enter to send · Shift + Enter for a new line
            </p>
          </div>
        </div>
      </div>

      {/* Rename dialog */}
      <Dialog open={renameId !== null} onOpenChange={(v) => !v && setRenameId(null)}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-base">Rename conversation</DialogTitle>
          </DialogHeader>
          <Input
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void commitRename();
            }}
            aria-label="Conversation title"
            className="text-sm"
            autoFocus
          />
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setRenameId(null)}>
              Cancel
            </Button>
            <Button size="sm" onClick={() => void commitRename()} disabled={!renameValue.trim()}>
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Prompt library */}
      <Dialog open={promptsOpen} onOpenChange={setPromptsOpen}>
        <DialogContent className="flex max-h-[70vh] max-w-lg flex-col">
          <DialogHeader>
            <DialogTitle className="text-base">Prompt library</DialogTitle>
          </DialogHeader>
          <div className="min-h-0 flex-1 overflow-y-auto pr-1">
            {prompts === null ? (
              <div className="flex flex-col gap-2 py-2">
                {[0, 1, 2].map((i) => (
                  <div key={i} className="h-14 animate-pulse rounded-xl bg-muted" />
                ))}
              </div>
            ) : prompts.length === 0 ? (
              <p className="py-8 text-center text-sm text-muted-foreground">
                No saved prompts yet — add some in the Prompts view.
              </p>
            ) : (
              <div className="flex flex-col gap-1.5 py-1">
                {prompts.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => applyPrompt(p)}
                    className="rounded-xl border border-transparent px-3 py-2.5 text-left transition-colors hover:border-border hover:bg-accent/50"
                  >
                    <span className="block truncate text-sm font-medium">{p.title}</span>
                    <span className="mt-0.5 line-clamp-1 block text-xs text-muted-foreground">
                      {p.content}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
