"use client";

// Miraje — Chat view: sessions sidebar, streaming SSE chat, prompt library.

import {
  Children,
  isValidElement,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import ReactMarkdown from "react-markdown";
import { toast } from "sonner";
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  BookOpen,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  Circle,
  CircleDot,
  Clock,
  Cloud,
  Copy,
  CornerDownLeft,
  Cpu,
  Download,
  ExternalLink,
  Eye,
  FileAudio,
  FileCode,
  FileText,
  FileVideo,
  GitBranch,
  PencilLine,
  GitCommitHorizontal,
  GitFork,
  GitMerge,
  GitPullRequest,
  Globe,
  Info,
  ListTodo,
  Loader2,
  MessageSquare,
  Mic,
  MoreHorizontal,
  Paperclip,
  PenLine,
  Pencil,
  Pin,
  PinOff,
  Plug,
  Play,
  Plus,
  Search,
  Square,
  Telescope,
  Zap,
  Gauge,
  Rocket,
  Terminal,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import { Prism as SyntaxHighlighter } from "react-syntax-highlighter";
import { oneDark } from "react-syntax-highlighter/dist/esm/styles/prism";

import { apiGet, apiSend, downloadText, relativeTime } from "@/lib/miraje/api";
import { loadSettings, useMiraje } from "@/lib/miraje/store";
import { useChatStream } from "@/lib/miraje/chat-stream";
import {
  PERSONAS,
  parseTrace,
  type ActivityCard,
  type AgentTrace,
  type AiEngineInfo,
  type AttachmentMeta,
  type ChatMessage,
  type ChatSessionMeta,
  type CodeActivityCard,
  type GithubActivityCard,
  type PersonaDef,
  type PersonasResponse,
  type PromptItem,
  type SourceRef,
  type TaskStep,
  type WebActivityCard,
} from "@/lib/miraje/types";

import { Badge } from "@/components/ui/badge";
import { AiSettingsPopover } from "./ai-settings-popover";
import { ContextPill } from "@/components/miraje/context-panel";
import { DownloadCards } from "@/components/miraje/download-cards";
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

// Conversation column width (Settings → Appearance → Chat width).
const CHAT_WIDTHS: Record<"narrow" | "medium" | "wide", string> = {
  narrow: "40rem",
  medium: "48rem",
  wide: "64rem",
};

const SUGGESTIONS = [
  "Search the web for today's top AI news",
  "Use my skills to convert 180 lb to kg",
  "Draft a polite follow-up email",
  "Remember that I prefer concise answers",
];

function engineLabel(mode: AiEngineInfo["provider"]["mode"]): { text: string; icon: typeof Cloud } {
  if (mode === "openai") return { text: "OpenAI-compatible", icon: Plug };
  if (mode === "local") return { text: "Local model", icon: Cpu };
  return { text: "Built-in engine", icon: Cloud };
}

function parseMessageSources(json?: string): SourceRef[] {
  if (!json) return [];
  try {
    const arr = JSON.parse(json);
    return Array.isArray(arr) ? (arr as SourceRef[]) : [];
  } catch {
    return [];
  }
}

function AttachmentChip({ att }: { att: AttachmentMeta }) {
  const url = `/api/attachments/${att.id}/file`;
  if (att.kind === "image") {
    return (
      <a
        href={url}
        target="_blank"
        rel="noreferrer"
        title={att.name}
        className="block overflow-hidden rounded-xl border border-border"
      >
        <img src={url} alt={att.name} className="size-24 object-cover" />
      </a>
    );
  }
  const Icon =
    att.mime?.startsWith("video/") ? FileVideo : att.mime?.startsWith("audio/") ? FileAudio : FileText;
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      title={`${att.name} · ${att.size > 1024 * 1024 ? `${(att.size / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(att.size / 1024))} KB`}`}
      className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 py-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
    >
      <Icon className="size-3.5 shrink-0" />
      <span className="max-w-44 truncate">{att.name}</span>
    </a>
  );
}

function SourceChip({ s, i }: { s: SourceRef; i: number }) {
  const label = s.ref || String(i + 1);
  const external = Boolean(s.url) && !s.url.startsWith("/");
  const href = s.url || undefined;
  const Icon = s.kind === "doc" ? FileText : s.kind === "attachment" ? Paperclip : Globe;
  const cls =
    "inline-flex max-w-full items-center gap-1 rounded-full border border-border bg-card px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground";
  const inner = (
    <>
      <span className="font-mono text-[10px] opacity-70">[{label}]</span>
      <Icon className="size-3 shrink-0" />
      <span className="max-w-44 truncate">{s.title}</span>
    </>
  );
  if (href) {
    return (
      <a key={`${label}-${i}`} href={href} target={external ? "_blank" : undefined} rel="noreferrer" title={s.snippet || s.title} className={cls}>
        {inner}
      </a>
    );
  }
  return (
    <span key={`${label}-${i}`} title={s.snippet || s.title} className={cls}>
      {inner}
    </span>
  );
}

function SourcesRow({ sources }: { sources: SourceRef[] }) {
  if (!sources.length) return null;
  return (
    <div className="mt-2 flex flex-wrap gap-1.5" aria-label="Sources">
      {sources.map((s, i) => (
        <SourceChip key={`${s.ref || i}-${i}`} s={s} i={i} />
      ))}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Live activity cards — what the agent is DOING, made visible:        */
/* • web: pages it reads, with a REAL browser screenshot of the page; */
/* • code: a live coding view — the file streams in as the model types */
/*   it inside the tool call (and is replaced by the committed result); */
/* • github: every GitHub operation (branch / commit / PR / issue …).  */
/* Cards arrive as `activity` SSE events during a run, then ride the  */
/* persisted trace so they stay attached to the answer forever.       */
/* ------------------------------------------------------------------ */

function codeStatusBadge(status: "live" | "done" | "error", okLabel: string): ReactNode {
  if (status === "live")
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-400/15 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-emerald-300">
        <span className="size-1.5 animate-pulse rounded-full bg-emerald-300" aria-hidden /> writing
      </span>
    );
  if (status === "error")
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-red-400/15 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-red-300">
        <X className="size-2.5" aria-hidden /> failed
      </span>
    );
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-400/15 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-emerald-300">
      <Check className="size-2.5" aria-hidden /> {okLabel}
    </span>
  );
}

function WebCardView({ card }: { card: WebActivityCard }) {
  return (
    <div className="max-w-md overflow-hidden rounded-xl border border-border bg-card">
      {card.screenshotUrl ? (
        <a
          href={card.url}
          target="_blank"
          rel="noreferrer"
          title={`Screenshot of ${card.title ?? card.host}`}
          className="group relative block"
        >
          <img
            src={card.screenshotUrl}
            alt={`Screenshot of ${card.title ?? card.host}`}
            className="aspect-[16/10] w-full object-cover object-top"
            loading="lazy"
          />
          <span className="absolute bottom-1.5 right-1.5 inline-flex items-center gap-1 rounded-md bg-black/70 px-1.5 py-0.5 text-[9px] font-medium text-white opacity-0 transition-opacity group-hover:opacity-100">
            <ExternalLink className="size-2.5" aria-hidden /> open page
          </span>
        </a>
      ) : (
        <div className="flex aspect-[16/10] max-h-40 w-full items-center justify-center bg-secondary/40">
          <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
            {card.shotDone ? <Globe className="size-3.5" aria-hidden /> : <Loader2 className="size-3.5 animate-spin" aria-hidden />}
            {card.shotDone ? "no screenshot available" : "capturing screenshot…"}
          </span>
        </div>
      )}
      <div className="flex items-center gap-2 px-2.5 py-1.5">
        <Globe className={cn("size-3.5 shrink-0", card.status === "error" ? "text-destructive" : "text-primary")} aria-hidden />
        <span className="min-w-0 flex-1 truncate text-[11px]">
          {card.title ? <span className="font-medium">{card.title}</span> : <span className="font-medium">{card.host}</span>}
          {card.title && <span className="text-muted-foreground"> · {card.host}</span>}
        </span>
        <a
          href={card.url}
          target="_blank"
          rel="noreferrer"
          aria-label={`Open ${card.host}`}
          className="shrink-0 rounded p-0.5 text-muted-foreground transition-colors hover:text-foreground"
        >
          <ExternalLink className="size-3" aria-hidden />
        </a>
      </div>
      {card.status === "error" && card.note && (
        <p className="border-t border-border/60 px-2.5 py-1 text-[10px] text-destructive">{card.note}</p>
      )}
    </div>
  );
}

function CodeCardView({ card }: { card: CodeActivityCard }) {
  const [open, setOpen] = useState(true);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  // While the file streams in, keep the tail visible (like watching someone type).
  const len = card.content.length;
  useEffect(() => {
    if (card.status === "live" && open && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [len, card.status, open]);
  return (
    <div className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950 text-zinc-200">
      <div className="flex items-center gap-2 bg-zinc-900/80 px-2.5 py-1.5">
        <span className="flex shrink-0 gap-1.5" aria-hidden>
          <span className="size-2 rounded-full bg-red-400/70" />
          <span className="size-2 rounded-full bg-amber-400/70" />
          <span className="size-2 rounded-full bg-emerald-400/70" />
        </span>
        <FileCode className="size-3.5 shrink-0 text-zinc-500" aria-hidden />
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-zinc-300">{card.path}</span>
        {card.target && (
          <span className="hidden max-w-36 shrink-0 truncate text-[10px] text-zinc-500 sm:inline">{card.target}</span>
        )}
        {codeStatusBadge(card.status, "saved")}
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          aria-label={open ? `Collapse ${card.path}` : `Expand ${card.path}`}
          className="shrink-0 rounded p-0.5 text-zinc-500 transition-colors hover:text-zinc-200"
        >
          <ChevronDown className={cn("size-3.5 transition-transform", open && "rotate-180")} aria-hidden />
        </button>
      </div>
      {open && (
        <div ref={scrollRef} className="max-h-64 overflow-auto">
          {/* While the model is still typing a big file, highlight only the
              finished version: re-running Prism over 30k chars on every draft
              tick (~4/s) pinned the browser's main thread during long writes. */}
          {card.status === "live" && card.content.length > 3000 ? (
            <pre
              className="font-mono text-[11px] leading-relaxed text-zinc-200"
              style={{ margin: 0, background: "transparent", padding: "10px 12px", minHeight: "3rem", whiteSpace: "pre" }}
            >
              {card.content || " "}
            </pre>
          ) : (
            <SyntaxHighlighter
              language={card.language || "text"}
              style={oneDark}
              customStyle={{ margin: 0, background: "transparent", fontSize: "11px", padding: "10px 12px", minHeight: "3rem" }}
              codeTagProps={{ style: { fontFamily: "var(--font-mono, ui-monospace, monospace)" } }}
            >
              {card.content || " "}
            </SyntaxHighlighter>
          )}
          {card.status === "live" && (
            <span className="inline-block px-1 pb-1 font-mono text-[11px] text-emerald-300">
              <span className="anim-pulse-soft">▍</span>
            </span>
          )}
        </div>
      )}
      <div className="flex items-center justify-between gap-2 border-t border-zinc-800 px-2.5 py-1 text-[10px] text-zinc-500">
        <span className="tabular-nums">
          {card.lines.toLocaleString()} {card.lines === 1 ? "line" : "lines"} · {card.content.length.toLocaleString()} chars
          {card.truncated ? " · truncated" : ""}
        </span>
        {card.url && (
          <a
            href={card.url}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 transition-colors hover:text-zinc-200"
          >
            view on GitHub <ExternalLink className="size-2.5" aria-hidden />
          </a>
        )}
      </div>
    </div>
  );
}

function GithubCardView({ card }: { card: GithubActivityCard }) {
  const Icon =
    card.action === "PR" ? GitPullRequest
    : card.action === "branch" ? GitBranch
    : card.action === "merge" ? GitMerge
    : card.action === "fork" ? GitFork
    : card.action === "issue" || card.action === "close" ? CircleDot
    : card.action === "commit" || card.action === "push" ? GitCommitHorizontal
    : card.action === "read" ? Eye
    : card.action === "delete" ? Trash2
    : card.action === "comment" ? MessageSquare
    : FileCode;
  const href = card.url ?? (card.repo ? `https://github.com/${card.repo}` : undefined);
  const body = (
    <>
      <span
        className={cn(
          "flex size-7 shrink-0 items-center justify-center rounded-lg",
          card.status === "error" ? "bg-destructive/15 text-destructive" : "bg-foreground text-background"
        )}
        aria-hidden
      >
        <Icon className="size-3.5" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5 text-xs font-medium">
          {card.status === "error" && <AlertCircle className="size-3 shrink-0 text-destructive" aria-hidden />}
          <span className="truncate">{card.title}</span>
        </span>
        {(card.detail || card.repo) && (
          <span className="block truncate text-[10px] text-muted-foreground">
            {[card.repo, card.detail].filter(Boolean).join(" · ")}
          </span>
        )}
      </span>
      <Badge variant="outline" className="shrink-0 border-border/70 text-[9px] uppercase tracking-wide">
        {card.action}
      </Badge>
      {href && <ExternalLink className="size-3 shrink-0 text-muted-foreground" aria-hidden />}
    </>
  );
  return href ? (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="flex max-w-md items-center gap-2.5 rounded-xl border border-border bg-card px-3 py-2 transition-colors hover:bg-accent/50"
    >
      {body}
    </a>
  ) : (
    <div className="flex max-w-md items-center gap-2.5 rounded-xl border border-border bg-card px-3 py-2">{body}</div>
  );
}

export function ActivityCards({ cards, live }: { cards: ActivityCard[]; live?: boolean }) {
  if (!cards.length) return null;
  return (
    <div className="mt-2 space-y-2" aria-label={live ? "Live activity" : "Agent activity"}>
      {live && (
        <p className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
          <span className="size-1.5 animate-pulse rounded-full bg-primary" aria-hidden />
          Live — what Miraje is doing
        </p>
      )}
      {cards.map((c) =>
        c.kind === "web" ? (
          <WebCardView key={c.id} card={c} />
        ) : c.kind === "code" ? (
          <CodeCardView key={c.id} card={c} />
        ) : (
          <GithubCardView key={c.id} card={c} />
        )
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Task plan panel — the to-do list of steps: what the agent DID       */
/* (action log, timestamped) and what it WILL DO NEXT (the model's     */
/* declared plan, checked off as it progresses). Shown live while the  */
/* run streams, and persisted in the Process panel after.             */
/* ------------------------------------------------------------------ */

function stepTime(at: number): string {
  if (!at) return "";
  try {
    return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return "";
  }
}

export function TaskStepsPanel({ steps, live }: { steps: TaskStep[]; live?: boolean }) {
  const todos = steps.filter((s) => s.kind === "todo");
  const logs = steps.filter((s) => s.kind === "log");
  const [logOpen, setLogOpen] = useState(false);
  if (!todos.length && !logs.length) return null;

  const doneCount = todos.filter((t) => t.status === "done").length;
  const pct = todos.length ? Math.round((doneCount / todos.length) * 100) : 0;
  const activeStep = todos.find((t) => t.status === "active");

  return (
    <div
      className="mt-2 overflow-hidden rounded-xl border border-border/70 bg-card"
      aria-label={live ? "Live task plan" : "Task plan"}
    >
      {/* header: title + progress */}
      <div className="flex items-center gap-2 px-3 py-2">
        <ListTodo className="size-3.5 shrink-0 text-primary" />
        <span className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
          Task plan
        </span>
        {todos.length > 0 && (
          <span className="text-[11px] tabular-nums text-muted-foreground">
            {doneCount}/{todos.length} done
          </span>
        )}
        {live && activeStep && (
          <span className="max-w-[240px] truncate text-[11px] text-foreground/70">— {activeStep.label}</span>
        )}
        {logs.length > 0 && (
          <button
            type="button"
            onClick={() => setLogOpen((v) => !v)}
            aria-expanded={logOpen}
            className="ml-auto flex items-center gap-1 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
          >
            Activity log ({logs.length})
            <ChevronDown className={cn("size-3 transition-transform", logOpen && "rotate-180")} />
          </button>
        )}
      </div>

      {/* to-do list */}
      {todos.length > 0 && (
        <ul className="space-y-1 px-3 pb-2" aria-label="Steps">
          {todos.map((t) => (
            <li key={t.id} className="flex items-start gap-2 text-[12px] leading-5">
              {t.status === "done" ? (
                <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-primary" />
              ) : t.status === "active" ? (
                <Loader2 className="mt-0.5 size-3.5 shrink-0 animate-spin text-primary" />
              ) : (
                <Circle className="mt-0.5 size-3.5 shrink-0 text-muted-foreground/50" />
              )}
              <span
                className={cn(
                  "min-w-0 flex-1",
                  t.status === "done" && "text-muted-foreground/70 line-through",
                  t.status === "active" && "font-medium text-foreground",
                  t.status === "pending" && "text-muted-foreground"
                )}
              >
                {t.label}
              </span>
            </li>
          ))}
        </ul>
      )}

      {/* thin progress bar */}
      {todos.length > 1 && (
        <div className="h-0.5 w-full bg-secondary" aria-hidden>
          <div className="h-full bg-primary transition-all duration-500" style={{ width: `${pct}%` }} />
        </div>
      )}

      {/* activity log — what actually ran, newest first */}
      {logOpen && logs.length > 0 && (
        <ul className="max-h-44 space-y-1 overflow-y-auto border-t border-border/60 bg-secondary/20 px-3 py-2">
          {[...logs].reverse().map((l) => (
            <li key={l.id} className="flex items-start gap-2 text-[11px] leading-4">
              {l.status === "error" ? (
                <X className="mt-0.5 size-3 shrink-0 text-destructive" />
              ) : (
                <Check className="mt-0.5 size-3 shrink-0 text-primary" />
              )}
              <span className="shrink-0 font-mono text-foreground/80">{l.label}</span>
              {l.detail && <span className="min-w-0 flex-1 truncate text-muted-foreground">{l.detail}</span>}
              {stepTime(l.at) && <span className="shrink-0 tabular-nums text-muted-foreground/60">{stepTime(l.at)}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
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
    case "search-failed":
      return "Search came back empty — answering from the model";
    case "skills":
      return "Checking workspace skills…";
    case "agent":
      return "Working with tools…";
    case "thinking":
      return "Thinking…";
    case "queued":
      return "Queued — starts when the current task finishes…";
    case "streaming":
      return "Writing the answer…";
    default:
      return null;
  }
}

function phaseIcon(phase: string): typeof Globe {
  if (phase.startsWith("search")) return Globe;
  if (phase === "skills") return Wrench;
  if (phase === "queued") return Clock;
  return Brain;
}

function formatSecs(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}

/* ------------------------------------------------------------------ */
/* Process panel — the persistent record of how an answer was made    */
/* (thinking, web search, OCR/skills, every tool call). It lives with  */
/* the assistant message in the DB, so it survives chat switches and   */
/* page reloads and NEVER disappears.                                  */
/* ------------------------------------------------------------------ */

function ProcessTrace({ trace, defaultOpen = false }: { trace: AgentTrace; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const [thinkOpen, setThinkOpen] = useState(false);

  const steps = trace.tools.length;
  const failed = trace.tools.filter((t) => t.ok === false).length;
  const searched = trace.phases.some((p) => p.phase.startsWith("search"));
  const skills = trace.skills ?? [];

  return (
    <div className="mb-2 overflow-hidden rounded-lg border border-border/70 bg-secondary/30">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
      >
        <Brain className="size-3" />
        Process
        <span className="font-normal opacity-70">
          · {steps > 0 ? `${steps} step${steps > 1 ? "s" : ""}` : "direct"}
          {skills.length > 0 ? ` · skill: ${skills[0].name}` : ""}
          {trace.reasoning ? " · thinking" : ""}
          {searched ? " · web search" : ""}
          {failed > 0 ? ` · ${failed} failed` : ""}
          {trace.durationMs > 0 ? ` · ${formatSecs(trace.durationMs)}` : ""}
        </span>
        {trace.stopped && (
          <span className="rounded-full border border-amber-500/30 bg-amber-500/10 px-1.5 py-px text-[10px] text-amber-600 dark:text-amber-400">
            stopped
          </span>
        )}
        <ChevronDown className={cn("ml-auto size-3 transition-transform", open && "rotate-180")} />
      </button>
      {open && (
        <div className="max-h-72 space-y-2.5 overflow-y-auto border-t border-border/60 px-3 py-2.5">
          {/* the run's to-do list + action log (what it did / would do next) */}
          {trace.steps?.length ? <TaskStepsPanel steps={trace.steps} /> : null}
          {/* skills Miraje auto-selected for this task (the "which skill and
              tool should be used" visibility the user asked for) */}
          {skills.length > 0 && (
            <ul className="space-y-1">
              {skills.map((s, i) => (
                <li key={`s${i}`} className="flex items-center gap-2 text-[11px] text-muted-foreground">
                  <Wrench className="size-3 shrink-0 text-primary" />
                  <span className="shrink-0 font-medium text-foreground">Skill selected: {s.name}</span>
                  <span className="min-w-0 flex-1 truncate opacity-60">
                    — match {s.score}
                    {s.reasons?.length ? ` (${s.reasons.join("; ")})` : ""}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {/* timeline of phases + tools, interleaved by time */}
          <ul className="space-y-1">
            {[...trace.phases.map((p) => ({ at: p.at, kind: "phase" as const, phase: p })),
              ...trace.tools.map((t) => ({ at: t.at, kind: "tool" as const, tool: t }))]
              .sort((a, b) => a.at - b.at)
              .slice(0, 160)
              .map((item, i) =>
                item.kind === "phase" ? (
                  <li key={`p${i}`} className="flex items-center gap-2 text-[11px] text-muted-foreground">
                    {(() => {
                      const Icon = phaseIcon(item.phase.phase);
                      return <Icon className="size-3 shrink-0" />;
                    })()}
                    <span>{phaseLabel(item.phase.phase) ?? item.phase.phase}</span>
                    {item.phase.detail && (
                      <span className="min-w-0 flex-1 truncate opacity-60">— {item.phase.detail}</span>
                    )}
                  </li>
                ) : (
                  <li key={`t${i}`} className="flex items-center gap-2 text-[11px]">
                    {item.tool.ok === false ? (
                      <X className="size-3 shrink-0 text-destructive" />
                    ) : (
                      <Check className="size-3 shrink-0 text-primary" />
                    )}
                    <Wrench className="size-3 shrink-0 text-muted-foreground" />
                    <span className="shrink-0 font-mono">{item.tool.name}</span>
                    {item.tool.summary && (
                      <span className="min-w-0 flex-1 truncate text-muted-foreground">— {item.tool.summary}</span>
                    )}
                  </li>
                )
              )}
          </ul>

          {trace.reasoning && (
            <div className="overflow-hidden rounded-lg border border-border/60">
              <button
                type="button"
                onClick={() => setThinkOpen((v) => !v)}
                aria-expanded={thinkOpen}
                className="flex w-full items-center gap-1.5 bg-secondary/40 px-2.5 py-1.5 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
              >
                <Brain className="size-3" /> Thinking process
                <span className="font-normal opacity-60">({trace.reasoning.length.toLocaleString()} chars)</span>
                <ChevronDown className={cn("ml-auto size-3 transition-transform", thinkOpen && "rotate-180")} />
              </button>
              {thinkOpen && (
                <div className="max-h-48 overflow-y-auto whitespace-pre-wrap border-t border-border/60 px-3 py-2 font-mono text-[11px] leading-relaxed text-muted-foreground">
                  {trace.reasoning}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Run code in chat — executable code fences with live output          */
/* ------------------------------------------------------------------ */

interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  durationMs: number;
  timedOut: boolean;
  runtime: string | null;
  killed?: boolean;
}

interface ExecState {
  running: boolean;
  result: ExecResult | null;
  error: string | null;
  sessionId: string | null;
  live: { stdout: string; stderr: string } | null;
  killed?: boolean;
  runtime: string | null;
}

/** Server snapshot shape returned by GET /api/execute/{id}. */
interface ExecSnapshot {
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

// Markdown fence token → canonical language for /api/execute (null = not runnable here).
const FENCE_LANGS: Record<string, string> = {
  python: "python",
  py: "python",
  python3: "python",
  javascript: "javascript",
  js: "javascript",
  node: "javascript",
  nodejs: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  typescript: "typescript",
  ts: "typescript",
  tsx: "typescript",
  bash: "bash",
  sh: "bash",
  shell: "bash",
  zsh: "bash",
};

function hashText(text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

// Content-hash key — stable across streaming re-parses and stream→message transitions.
function execKeyOf(code: string): string {
  return `exec-${hashText(code)}`;
}

function reactText(node: ReactNode): string {
  if (typeof node === "string") return node;
  if (typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map((n) => reactText(n)).join("");
  if (isValidElement(node)) {
    const props = node.props as { children?: ReactNode };
    return reactText(props.children);
  }
  return "";
}

/** Extract { language, code } from a rendered <pre><code class="language-x">…</code></pre>. */
function fenceInfo(children: ReactNode): { lang: string; code: string } | null {
  const child = Children.toArray(children).find((c) => isValidElement(c));
  if (!child || !isValidElement(child)) return null;
  const props = child.props as { className?: unknown; children?: unknown };
  const cls = typeof props.className === "string" ? props.className : "";
  const lang = /(?:^|\s)language-([\w#+.-]+)/.exec(cls)?.[1]?.toLowerCase() ?? "";
  return { lang, code: reactText((props.children ?? null) as ReactNode).replace(/\n$/, "") };
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
}

// Live-execution poll registry — one poller per running code fence (keyed by exec key).
interface ExecPoller {
  disposed: boolean;
  sessionId: string | null;
  timer: number | null;
}
const execPollers = new Map<string, ExecPoller>();
const EXEC_POLL_MS = 450;

function disposePoller(key: string): string | null {
  const poller = execPollers.get(key);
  if (!poller) return null;
  poller.disposed = true;
  if (poller.timer !== null) window.clearTimeout(poller.timer);
  execPollers.delete(key);
  return poller.sessionId;
}

/** Fire-and-forget kill so a dismissed panel stops its orphan process. */
async function killSession(sessionId: string): Promise<void> {
  try {
    await fetch(`/api/execute/${encodeURIComponent(sessionId)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kill: true }),
    });
  } catch {
    /* best effort */
  }
}

function CodeFence({
  lang,
  code,
  apiLang,
  exec,
  onRun,
  onClear,
  onInput,
  onStop,
}: {
  lang: string;
  code: string;
  apiLang: string | null;
  exec: ExecState | undefined;
  onRun: () => void;
  onClear: () => void;
  onInput?: (text: string) => void;
  onStop?: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [inputValue, setInputValue] = useState("");
  const livePreRef = useRef<HTMLPreElement | null>(null);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      toast.error("Could not copy to the clipboard");
    }
  };

  const running = exec?.running ?? false;
  const result = exec?.result ?? null;
  const error = exec?.error ?? null;
  const live = exec?.live ?? null;

  // Keep the streaming output pinned to the newest line while the program runs.
  useEffect(() => {
    const pre = livePreRef.current;
    if (running && pre) pre.scrollTop = pre.scrollHeight;
  }, [running, live?.stdout, live?.stderr]);

  const submitInput = (e: FormEvent) => {
    e.preventDefault();
    if (!onInput) return;
    onInput(inputValue);
    setInputValue("");
  };

  return (
    <div className="my-3 overflow-hidden rounded-xl border border-border bg-card/60">
      {/* Header: language label · Copy · Run */}
      <div className="flex flex-wrap items-center gap-1.5 border-b border-border bg-muted/40 px-2.5 py-1">
        <span className="min-w-0 truncate font-mono text-[10px] font-medium uppercase tracking-widest text-muted-foreground">
          {lang || "code"}
        </span>
        <div className="flex-1" />
        <Button
          variant="ghost"
          size="sm"
          onClick={() => void copy()}
          aria-label="Copy code"
          className="h-9 gap-1.5 rounded-lg px-2.5 text-xs text-muted-foreground hover:text-foreground"
        >
          {copied ? <Check className="size-3.5 text-primary" /> : <Copy className="size-3.5" />}
          <span className="hidden sm:inline">{copied ? "Copied" : "Copy"}</span>
        </Button>
        {apiLang && (
          <Button
            variant="ghost"
            size="sm"
            onClick={onRun}
            disabled={running}
            aria-label={running ? "Code is running" : `Run ${apiLang} code`}
            className="h-9 gap-1.5 rounded-lg px-2.5 text-xs font-medium text-emerald-600 hover:bg-emerald-500/10 hover:text-emerald-600 dark:text-emerald-400 dark:hover:text-emerald-400"
          >
            {running ? <Loader2 className="size-3.5 animate-spin" /> : <Play className="size-3.5" />}
            <span>{running ? "Running…" : "Run"}</span>
          </Button>
        )}
      </div>

      {/* Code body (inline style resets the .md-body pre rules for the framed layout) */}
      <pre
        className="overflow-x-auto font-mono text-xs leading-relaxed"
        style={{ margin: 0, background: "transparent", border: "none", borderRadius: 0, padding: "0.85rem 1rem" }}
      >
        {code}
      </pre>

      {/* Live execution — streaming output + stdin while the program runs */}
      {running && (
        <div className="px-3 pb-3">
          <div className="overflow-hidden rounded-lg border border-border bg-background/60">
            <div className="flex flex-wrap items-center gap-1.5 border-b border-border bg-muted/40 px-2.5 py-1.5">
              <span className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                <Terminal className="size-3.5" /> Output
              </span>
              <span className="flex items-center gap-1 text-[11px] text-muted-foreground">
                <Loader2 className="size-3 animate-spin" /> running
              </span>
              {exec?.runtime && (
                <Badge variant="outline" className="font-normal text-muted-foreground">
                  {exec.runtime}
                </Badge>
              )}
              <div className="flex-1" />
              {onStop && (
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={onStop}
                  aria-label="Stop execution"
                  className="size-9 shrink-0 rounded-lg text-destructive hover:bg-destructive/10 hover:text-destructive"
                >
                  <Square className="size-3.5" />
                </Button>
              )}
            </div>
            <div className="space-y-2 p-2.5">
              {live?.stdout ? (
                <pre
                  ref={livePreRef}
                  className="max-h-64 overflow-y-auto whitespace-pre-wrap break-words font-mono text-xs leading-relaxed"
                  style={{ margin: 0, background: "var(--muted)", border: "none", borderRadius: "8px", padding: "0.75rem" }}
                >
                  {live.stdout}
                </pre>
              ) : null}
              {live?.stderr ? (
                <pre
                  className="max-h-64 overflow-y-auto whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-red-600 dark:text-red-400"
                  style={{
                    margin: 0,
                    background: "color-mix(in oklch, var(--destructive) 8%, transparent)",
                    border: "1px solid color-mix(in oklch, var(--destructive) 30%, transparent)",
                    borderRadius: "8px",
                    padding: "0.75rem",
                  }}
                >
                  {live.stderr}
                </pre>
              ) : null}
              {!live?.stdout && !live?.stderr && (
                <p className="text-xs text-muted-foreground">
                  Waiting for output — if the program asks for input, type it below and press Enter.
                </p>
              )}
            </div>
            {onInput && (
              <form
                onSubmit={submitInput}
                className="flex items-center gap-2 border-t border-border bg-muted/30 px-2.5 py-2"
              >
                <Input
                  value={inputValue}
                  onChange={(e) => setInputValue(e.target.value)}
                  placeholder="Input for the program — press Enter to send"
                  aria-label="Program input"
                  autoComplete="off"
                  className="h-9 flex-1 font-mono text-xs"
                />
                <Button
                  type="submit"
                  variant="ghost"
                  size="icon"
                  aria-label="Send input"
                  className="size-9 shrink-0 rounded-lg text-muted-foreground hover:text-foreground"
                >
                  <CornerDownLeft className="size-3.5" />
                </Button>
              </form>
            )}
          </div>
        </div>
      )}

      {error && !running && (
        <div className="flex items-center gap-2 border-t border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          <span className="min-w-0 flex-1 break-words">{error}</span>
          <Button
            variant="ghost"
            size="icon"
            onClick={onClear}
            aria-label="Dismiss error"
            className="size-9 shrink-0 rounded-lg text-destructive hover:text-foreground"
          >
            <X className="size-3.5" />
          </Button>
        </div>
      )}

      {result && !running && <ExecOutput result={result} onClear={onClear} />}
    </div>
  );
}

function ExecOutput({ result, onClear }: { result: ExecResult; onClear: () => void }) {
  const stopped = result.killed === true;
  const ok = result.exitCode === 0 && !result.timedOut;
  return (
    <div className="px-3 pb-3">
      <div className="overflow-hidden rounded-lg border border-border bg-background/60">
        <div className="flex flex-wrap items-center gap-1.5 border-b border-border bg-muted/40 px-2.5 py-1.5">
          <span className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            <Terminal className="size-3.5" /> Output
          </span>
          {stopped ? (
            <Badge className="border-amber-500/30 bg-amber-500/10 font-normal text-amber-600 dark:text-amber-400">
              stopped
            </Badge>
          ) : (
            <Badge
              variant="outline"
              className={cn(
                "font-normal tabular-nums",
                ok
                  ? "border-emerald-500/30 text-emerald-600 dark:text-emerald-400"
                  : "border-red-500/30 text-red-600 dark:text-red-400"
              )}
            >
              exit {result.exitCode ?? "—"}
            </Badge>
          )}
          <Badge variant="outline" className="font-normal tabular-nums text-muted-foreground">
            {formatDuration(result.durationMs)}
          </Badge>
          {result.timedOut && (
            <Badge className="border-amber-500/30 bg-amber-500/10 font-normal text-amber-600 dark:text-amber-400">
              timed out
            </Badge>
          )}
          {result.runtime && (
            <Badge variant="outline" className="font-normal text-muted-foreground">
              {result.runtime}
            </Badge>
          )}
          <div className="flex-1" />
          <Button
            variant="ghost"
            size="icon"
            onClick={onClear}
            aria-label="Clear output"
            className="size-9 shrink-0 rounded-lg text-muted-foreground hover:text-foreground"
          >
            <X className="size-3.5" />
          </Button>
        </div>
        <div className="space-y-2 p-2.5">
          {result.stdout ? (
            <pre
              className="max-h-64 overflow-y-auto whitespace-pre-wrap break-words font-mono text-xs leading-relaxed"
              style={{ margin: 0, background: "var(--muted)", border: "none", borderRadius: "8px", padding: "0.75rem" }}
            >
              {result.stdout}
            </pre>
          ) : null}
          {result.stderr ? (
            <pre
              className="max-h-64 overflow-y-auto whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-red-600 dark:text-red-400"
              style={{
                margin: 0,
                background: "color-mix(in oklch, var(--destructive) 8%, transparent)",
                border: "1px solid color-mix(in oklch, var(--destructive) 30%, transparent)",
                borderRadius: "8px",
                padding: "0.75rem",
              }}
            >
              {result.stderr}
            </pre>
          ) : null}
          {!result.stdout && !result.stderr && (
            <p className="text-xs text-muted-foreground">The code ran but produced no output.</p>
          )}
        </div>
      </div>
    </div>
  );
}

/** Shared markdown renderer — identical code-fence behavior for final messages and streaming. */
function MarkdownContent({
  content,
  exec,
  onRun,
  onClear,
  onInput,
  onStop,
}: {
  content: string;
  exec: Record<string, ExecState>;
  onRun: (apiLang: string, code: string) => void;
  onClear: (key: string) => void;
  onInput: (key: string, text: string) => void;
  onStop: (key: string) => void;
}) {
  return (
    <ReactMarkdown
      components={{
        pre: ({ children }) => {
          const info = fenceInfo(children);
          if (!info) return <pre>{children}</pre>;
          const apiLang = FENCE_LANGS[info.lang] ?? null;
          const key = execKeyOf(info.code);
          return (
            <CodeFence
              lang={info.lang}
              code={info.code}
              apiLang={apiLang}
              exec={exec[key]}
              onRun={() => {
                if (apiLang) onRun(apiLang, info.code);
              }}
              onClear={() => onClear(key)}
              onInput={(text) => onInput(key, text)}
              onStop={() => onStop(key)}
            />
          );
        },
      }}
    >
      {content}
    </ReactMarkdown>
  );
}

/* ----------------------- streaming markdown -----------------------
 * Re-parsing a 250k-char bubble with react-markdown on EVERY token blocked
 * the browser's main thread for most of a long run (measured: >50% of the
 * time at 260k chars — the UI half of "long tasks freeze the app"). The
 * text is split at its last finished block: the stable head is rendered by
 * a memoized parser (re-parsed only when a block completes), only the small
 * growing tail is re-parsed per update. A split never lands inside an open
 * code fence (odd number of fence markers → move it before the fence). */
const MemoMarkdown = memo(MarkdownContent, (a, b) => a.content === b.content && a.exec === b.exec);

const STREAM_SPLIT_MIN = 4000;
/** The streaming DOM is bounded: only the newest part of the stable head is
 *  laid out while the answer streams (layout cost of a 250k-char DOM was the
 *  remaining jank). The complete text renders the moment the answer is done. */
const STREAM_HEAD_MAX = 20_000;

function splitStableMarkdown(text: string): { head: string; tail: string; folded: boolean } {
  if (text.length < STREAM_SPLIT_MIN) return { head: "", tail: text, folded: false };
  let cut = text.lastIndexOf("\n\n");
  if (cut <= 0) return { head: "", tail: text, folded: false };
  cut += 2;
  // Count fence markers before the cut: an odd count means we would split
  // inside a code block being typed — move the cut to the fence's opening.
  const head = text.slice(0, cut);
  let fences = 0;
  for (let i = head.indexOf("```"); i >= 0; i = head.indexOf("```", i + 3)) fences++;
  if (fences % 2 === 1) {
    cut = head.lastIndexOf("```");
    if (cut <= 0) return { head: "", tail: text, folded: false };
  }
  let headText = text.slice(0, cut);
  let folded = false;
  if (headText.length > STREAM_HEAD_MAX) {
    // Keep only the newest blocks of the head; the cut must not land inside
    // a code fence either (count markers in the dropped part).
    let from = headText.indexOf("\n\n", headText.length - STREAM_HEAD_MAX);
    if (from > 0) {
      from += 2;
      let droppedFences = 0;
      const dropped = headText.slice(0, from);
      for (let i = dropped.indexOf("```"); i >= 0; i = dropped.indexOf("```", i + 3)) droppedFences++;
      if (droppedFences % 2 === 1) {
        const fenceAt = headText.lastIndexOf("```", from);
        const fenceLineStart = fenceAt > 0 ? headText.lastIndexOf("\n", fenceAt) : -1;
        from = fenceLineStart > 0 ? fenceLineStart + 1 : 0;
      }
      if (from > 0) {
        headText = headText.slice(from);
        folded = true;
      }
    }
  }
  return { head: headText, tail: text.slice(cut), folded };
}

function StreamingMarkdown(props: {
  content: string;
  exec: Record<string, ExecState>;
  onRun: (apiLang: string, code: string) => void;
  onClear: (key: string) => void;
  onInput: (key: string, text: string) => void;
  onStop: (key: string) => void;
}) {
  const { content, ...rest } = props;
  const { head, tail, folded } = useMemo(() => splitStableMarkdown(content), [content]);
  return (
    <>
      {folded && (
        <p className="mb-2 text-xs italic text-muted-foreground/70">
          Earlier text is folded while the answer streams — the complete answer appears when it finishes.
        </p>
      )}
      {head ? <MemoMarkdown content={head} {...rest} /> : null}
      <MarkdownContent content={tail} {...rest} />
    </>
  );
}

/* ----------------------- GitHub work strip ------------------------
 * Conversation-level GitHub tracking: every github_* call of this chat
 * (files read, files modified, branches, PRs) as a live log, plus the
 * recovery card when a task ended WITHOUT the pull request it owed —
 * "create the PR manually from the work done so far", which also writes a
 * [GITHUB LOG] message so the AI knows the PR exists and is incomplete. */

interface GhWorkEntry {
  id: string;
  repo: string;
  kind: string;
  detail: string;
  path: string;
  branch: string;
  ok: boolean;
  createdAt: string;
}

interface GhManualPr {
  available: boolean;
  reason: string;
  mode?: "commits" | "pending";
  fromChat?: boolean;
  repo?: { id: string; fullName: string; defaultBranch: string; htmlUrl: string };
  branch?: string;
  files?: string[];
  commits?: string[];
  aheadBy?: number;
  existingPr?: { number: number; url: string };
}

function ghKindIcon(kind: string) {
  if (kind === "write") return <PencilLine className="size-3 shrink-0 text-primary" aria-hidden />;
  if (kind === "branch") return <GitBranch className="size-3 shrink-0 text-sky-600 dark:text-sky-400" aria-hidden />;
  if (kind === "pr" || kind === "merge") return <GitPullRequest className="size-3 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden />;
  if (kind === "issue") return <CircleDot className="size-3 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />;
  return <FileText className="size-3 shrink-0 text-muted-foreground" aria-hidden />;
}

function GithubWorkStrip({ sessionId, running, maxWidth, onPrCreated }: { sessionId: string; running: boolean; maxWidth: string; onPrCreated: (msg: { id: string; content: string }) => void }) {
  const [log, setLog] = useState<GhWorkEntry[]>([]);
  const [open, setOpen] = useState(false);
  const [manual, setManual] = useState<GhManualPr | null>(null);
  const [creating, setCreating] = useState(false);
  const [createdPr, setCreatedPr] = useState<{ number: number; url: string; existed?: boolean } | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const wasRunning = useRef(false);

  const loadLog = useCallback(async () => {
    try {
      const res = await fetch(`/api/github/worklog?sessionId=${encodeURIComponent(sessionId)}`, { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as { entries: GhWorkEntry[] };
      setLog(data.entries ?? []);
    } catch {
      /* offline — the next tick retries */
    }
  }, [sessionId]);

  const checkManual = useCallback(async () => {
    try {
      const res = await fetch(`/api/github/manual-pr?sessionId=${encodeURIComponent(sessionId)}`, { cache: "no-store" });
      if (!res.ok) return;
      setManual((await res.json()) as GhManualPr);
    } catch {
      /* offline */
    }
  }, [sessionId]);

  useEffect(() => {
    setLog([]);
    setManual(null);
    setCreatedPr(null);
    setCreateError(null);
    setDismissed(false);
    void loadLog();
    void checkManual();
  }, [loadLog, checkManual]);

  // Live updates while the agent works, and a manual-PR re-check when a run ends.
  useEffect(() => {
    const iv = window.setInterval(() => void loadLog(), running ? 4000 : 15000);
    return () => window.clearInterval(iv);
  }, [loadLog, running]);
  useEffect(() => {
    if (wasRunning.current && !running) {
      void checkManual();
      void loadLog();
    }
    wasRunning.current = running;
  }, [running, checkManual, loadLog]);

  // Auto-open the log while the agent is doing GitHub work.
  useEffect(() => {
    if (running && log.some((e) => e.createdAt > new Date(Date.now() - 10_000).toISOString())) setOpen(true);
  }, [running, log]);

  const createPr = async () => {
    setCreating(true);
    setCreateError(null);
    try {
      const res = await fetch("/api/github/manual-pr", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        pr?: { number: number; url: string };
        alreadyExisted?: boolean;
        logMessage?: string;
        error?: string;
      };
      if (!res.ok || !data.pr) throw new Error(data.error || "Could not create the pull request");
      setCreatedPr({ ...data.pr, existed: data.alreadyExisted });
      setManual(null);
      if (data.logMessage) onPrCreated({ id: crypto.randomUUID(), content: data.logMessage });
      toast.success(
        data.alreadyExisted
          ? `Pull request #${data.pr.number} already existed — linked`
          : `Pull request #${data.pr.number} created from the work done so far`
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : "Could not create the pull request";
      setCreateError(message);
      toast.error(message);
      // The state on GitHub changed under us (merged branch, deleted branch…) —
      // re-analyze so the card reflects the real situation.
      void checkManual();
    } finally {
      setCreating(false);
    }
  };

  if (!log.length && !manual?.available && !createdPr && !createError) return null;

  return (
    <div className="mx-auto w-full px-4 pb-2" style={{ maxWidth }}>
      {createdPr ? (
        <div className="flex flex-col gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2.5 text-sm text-emerald-700 dark:text-emerald-400 sm:flex-row sm:flex-wrap sm:items-center sm:gap-2">
          <CheckCircle2 className="size-4 shrink-0" />
          <span className="min-w-0 flex-1">
            {createdPr.existed ? (
              <>
                A pull request for this branch <strong>already existed</strong> —{" "}
                <a href={createdPr.url} target="_blank" rel="noreferrer" className="underline hover:text-foreground">
                  PR #{createdPr.number} on GitHub
                </a>{" "}
                is now linked to the task.
              </>
            ) : (
              <>
                Pull request #{createdPr.number} created from the unfinished task —{" "}
                <a href={createdPr.url} target="_blank" rel="noreferrer" className="underline hover:text-foreground">
                  open it on GitHub
                </a>
                .
              </>
            )}{" "}
            The log below tells Miraje it is incomplete and what was done so far.
          </span>
        </div>
      ) : manual?.available && !dismissed ? (
        <div className="flex flex-col gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3.5 py-2.5 text-sm sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-3">
          <GitPullRequest className="hidden size-4 shrink-0 text-amber-600 dark:text-amber-400 sm:block" />
          <span className="min-w-0 flex-1">
            {manual.mode === "pending" ? (
              <>
                {manual.fromChat ? (
                  <>
                    The AI wrote code <strong>in the chat but never pushed it</strong> — {manual.files?.length ?? 0} file
                    {manual.files?.length === 1 ? "" : "s"}
                    {manual.files?.length ? ` (${manual.files.slice(0, 4).join(", ")}${manual.files.length > 4 ? "…" : ""})` : ""} found in its messages can be pushed for it.
                  </>
                ) : (
                  <>
                    The task wrote code but <strong>nothing reached GitHub</strong> — {manual.files?.length ?? 0} drafted
                    file{manual.files?.length === 1 ? "" : "s"}
                    {manual.files?.length ? ` (${manual.files.slice(0, 4).join(", ")}${manual.files.length > 4 ? "…" : ""})` : ""} never got pushed.
                  </>
                )}
              </>
            ) : (
              <>
                The task ended <strong>without a pull request</strong> — work is sitting on{" "}
                <span className="font-mono text-xs">{manual.branch}</span>
                {manual.aheadBy ? ` (${manual.aheadBy} commit${manual.aheadBy === 1 ? "" : "s"} ahead of ${manual.repo?.defaultBranch ?? "main"}` : " ("}
                {manual.files?.length ? `${manual.files.length} file${manual.files.length === 1 ? "" : "s"}: ${manual.files.slice(0, 4).join(", ")}${manual.files.length > 4 ? "…" : ""}` : "no file changes"}).
              </>
            )}{" "}
            Creating it also tells Miraje the task is incomplete and exactly what was done.
          </span>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <Button
              variant="default"
              size="sm"
              className="h-9 rounded-lg text-xs sm:h-8"
              disabled={creating}
              onClick={() => void createPr()}
            >
              {creating ? <Loader2 className="size-3.5 animate-spin" /> : <GitPullRequest className="size-3.5" />}
              {creating
                ? "Creating…"
                : manual.mode === "pending"
                  ? `Create pull request from ${manual.files?.length ?? ""} drafted file${manual.files?.length === 1 ? "" : "s"}`
                  : "Create pull request from work done"}
            </Button>
            <Button variant="ghost" size="icon" className="size-9 shrink-0 sm:size-7" aria-label="Dismiss" onClick={() => setDismissed(true)}>
              <X className="size-3.5" />
            </Button>
          </div>
        </div>
      ) : manual && !manual.available && manual.existingPr && !dismissed ? (
        <div className="flex flex-col gap-2 rounded-xl border border-border/70 bg-secondary/30 px-3.5 py-2.5 text-sm sm:flex-row sm:flex-wrap sm:items-center sm:gap-2">
          <GitPullRequest className="hidden size-4 shrink-0 text-emerald-500 sm:block" />
          <span className="min-w-0 flex-1">
            This branch already has an open pull request —{" "}
            <a href={manual.existingPr.url} target="_blank" rel="noreferrer" className="underline hover:text-foreground">
              PR #{manual.existingPr.number} on GitHub
            </a>
            {manual.reason ? ` · ${manual.reason}` : ""}
          </span>
          <Button variant="ghost" size="icon" className="size-9 shrink-0 sm:size-7 sm:ml-auto" aria-label="Dismiss" onClick={() => setDismissed(true)}>
            <X className="size-3.5" />
          </Button>
        </div>
      ) : null}

      {createError && !createdPr && (
        <p role="alert" className="mb-2 break-words rounded-lg border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">
          {createError}
        </p>
      )}

      {/* Why there is no recovery button — the user should never wonder. */}
      {manual && !manual.available && !manual.existingPr && !createdPr && !createError && !dismissed && manual.reason && (
        <p className="mb-2 text-[11px] leading-4 text-muted-foreground">
          Manual pull request not possible: {manual.reason}
        </p>
      )}

      {log.length > 0 && (
        <div className="mt-2 overflow-hidden rounded-xl border border-border/70 bg-secondary/20">
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
          >
            <GitBranch className="size-3" />
            GitHub log
            <span className="font-normal opacity-70">
              · {log.length} action{log.length === 1 ? "" : "s"} · {log.filter((e) => e.kind === "write").length} write
              {log.filter((e) => e.kind === "write").length === 1 ? "" : "s"} · {log.filter((e) => !e.ok).length} failed
            </span>
            <ChevronDown className={cn("ml-auto size-3 transition-transform", open && "rotate-180")} />
          </button>
          {open && (
            <ul className="max-h-64 space-y-1 overflow-y-auto border-t border-border/60 px-3 py-2" aria-label="GitHub work log">
              {log.map((e) => (
                <li key={e.id} className="flex items-start gap-2 text-[11px] leading-4">
                  {e.ok ? (
                    ghKindIcon(e.kind)
                  ) : (
                    <X className="mt-0.5 size-3 shrink-0 text-destructive" aria-label="failed" />
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="rounded bg-muted/70 px-1 py-px font-mono text-[10px] uppercase text-muted-foreground">{e.kind}</span>{" "}
                    <span className={cn("break-words", !e.ok && "text-destructive")}>{e.detail}</span>
                  </span>
                  <span className="shrink-0 tabular-nums text-muted-foreground/70">{relativeTime(e.createdAt)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

export default function ChatView() {
  const { chatSessionId } = useMiraje();

  const [sessions, setSessions] = useState<SessionRow[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [query, setQuery] = useState("");

  // composer/header controls (defaults for a new chat, synced to the active session)
  const [model, setModel] = useState("miraje-core");
  const [persona, setPersona] = useState("assistant");
  const [effort, setEffort] = useState("default"); // per-chat effort selector
  const [personaOptions, setPersonaOptions] = useState<PersonaDef[]>(PERSONAS);
  const [customPrompt, setCustomPrompt] = useState("");
  const [webSearch, setWebSearch] = useState(false);
  const [deepSearch, setDeepSearch] = useState(false);

  // attachments (uploaded before sending, linked to the message on send)
  const [pending, setPending] = useState<AttachmentMeta[]>([]);
  const [uploading, setUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // drag & drop onto the conversation column
  const [dragOver, setDragOver] = useState(false);
  const dragDepthRef = useRef(0);

  // voice recording (speech-to-text via /api/chat/transcribe)
  const [recording, setRecording] = useState(false);
  const [recSecs, setRecSecs] = useState(0);
  const [transcribing, setTranscribing] = useState(false);
  const recRef = useRef<MediaRecorder | null>(null);
  const recChunksRef = useRef<BlobPart[]>([]);
  const recCancelRef = useRef(false);
  const recTimerRef = useRef<number | null>(null);

  // Gallery → chat handoff: an image generated in the Gallery that should be
  // attached to the next message here. Picked up once on mount.
  useEffect(() => {
    const handoff = useMiraje.getState().chatHandoff;
    if (handoff) {
      useMiraje.setState({ chatHandoff: null });
      setPending((prev) => (prev.some((p) => p.id === handoff.id) ? prev : [...prev, handoff].slice(0, 8)));
    }
  }, []);

  // Streaming state lives in the GLOBAL chat-stream store: the SSE loop keeps
  // running and updating it while the user is in any other section, and the
  // thinking box / tool steps / live text are all here when they come back.
  const liveMap = useChatStream((st) => st.live);
  const storeMessages = useChatStream((st) => st.messages);
  const sessionsVersion = useChatStream((st) => st.sessionsVersion);
  const activeChatId = useChatStream((st) => st.activeChatId);

  const messages = activeId ? storeMessages[activeId] ?? [] : [];
  const live = activeId ? liveMap[activeId] : undefined;
  const streaming = live?.running ?? false;
  const queued = live?.queued ?? false;
  const liveSources = live?.sources ?? [];
  const streamText = live?.streamText ?? "";
  const phase = live?.phase ?? null;
  const statusDetail = live?.statusDetail ?? null;
  const reasoningText = live?.reasoningText ?? "";
  const errorText = live?.error ?? null;
  const toolActivity = live?.tools ?? [];
  const liveActivity = live?.activity ?? [];
  const liveSteps = live?.steps ?? [];

  const [thinkOpen, setThinkOpen] = useState(false);
  const [engineMode, setEngineMode] = useState<AiEngineInfo["provider"]["mode"]>("openai");

  // run-code-in-chat: execution state keyed by code content hash
  const [codeExec, setCodeExec] = useState<Record<string, ExecState>>({});

  const [displayName, setDisplayName] = useState("");
  const [sendOnEnter, setSendOnEnter] = useState(true);
  const [showTimestamps, setShowTimestamps] = useState(false);
  const [bubbleStyle, setBubbleStyle] = useState<"bubble" | "flat">("bubble");
  const [chatWidth, setChatWidth] = useState<"narrow" | "medium" | "wide">("medium");
  const [atBottom, setAtBottom] = useState(true);

  const [promptsOpen, setPromptsOpen] = useState(false);
  const [prompts, setPrompts] = useState<PromptItem[] | null>(null);

  const [renameId, setRenameId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const taRef = useRef<HTMLTextAreaElement | null>(null);
  const activeIdRef = useRef<string | null>(null);

  activeIdRef.current = activeId;

  // elapsed seconds of the live run (re-rendered by a 1s ticker)
  const [, setNowTick] = useState(0);
  const elapsedSec = live ? Math.max(0, Math.floor((Date.now() - live.startedAt) / 1000)) : 0;

  const refreshSessions = useCallback(async (): Promise<SessionRow[]> => {
    try {
      const rows = await apiGet<SessionRow[]>("/api/chat/sessions");
      setSessions(rows);
      // Remote (re-attached) live states were seeded with a fallback title —
      // now the real session title is known: name the running task properly.
      for (const row of rows) {
        useChatStream.setState((s) => {
          const live = s.live[row.id];
          if (!live?.remote || live.sessionTitle === row.title) return s;
          return { live: { ...s.live, [row.id]: { ...live, sessionTitle: row.title } } };
        });
      }
      return rows;
    } catch {
      toast.error("Could not load conversations");
      return [];
    }
  }, []);

  const loadSession = useCallback(async (id: string) => {
    // NOTE: a stream still running in ANOTHER session is intentionally left
    // alive — live state is per-session in the global store now.
    try {
      const s = await apiGet<FullSession>(`/api/chat/sessions/${id}`);
      setActiveId(s.id);
      useChatStream.getState().setActiveChat(s.id);
      // Only replace the cached messages when the session isn't mid-stream
      // (a running stream owns the tail of that list).
      if (!useChatStream.getState().live[id]?.running) {
        useChatStream.getState().setMessages(id, s.messages);
      }
      setModel(s.model);
      setPersona(s.persona);
      setEffort(s.effort || "default");
      setCustomPrompt(s.systemPrompt);
      setWebSearch(s.webSearch);
      setDeepSearch(Boolean(s.deepSearch));
      setAtBottom(true);
    } catch {
      toast.error("Could not open conversation");
    }
  }, []);

  // initial load: local settings + session list (+ deep-linked or last-open session)
  useEffect(() => {
    const s = loadSettings();
    setDisplayName(s.displayName);
    setSendOnEnter(s.sendOnEnter);
    setShowTimestamps(Boolean(s.showTimestamps));
    setBubbleStyle(s.bubbleStyle ?? "bubble");
    setChatWidth(s.chatWidth ?? "medium");
    void refreshSessions();
    // Restore the last open conversation so coming back to Chat feels native.
    const restore = chatSessionId ?? useChatStream.getState().activeChatId;
    if (restore) void loadSession(restore);
    void apiGet<AiEngineInfo>("/api/ai-engine")
      .then((info) => setEngineMode(info.provider.mode))
      .catch(() => {});
    // merged persona list (built-ins + custom) + default persona for new chats
    void apiGet<PersonasResponse>("/api/personas")
      .then((data) => {
        if (data.personas?.length) setPersonaOptions(data.personas);
        if (!chatSessionId && data.default) setPersona(data.default);
      })
      .catch(() => {});
    // Live-reload appearance while the Settings view is open in another tab.
    const syncAppearance = () => {
      const cur = loadSettings();
      setBubbleStyle(cur.bubbleStyle ?? "bubble");
      setChatWidth(cur.chatWidth ?? "medium");
      setShowTimestamps(Boolean(cur.showTimestamps));
    };
    window.addEventListener("miraje-theme-change", syncAppearance);
    return () => window.removeEventListener("miraje-theme-change", syncAppearance);
  }, []);

  // Prefill dropped by another view (e.g. GitHub "Ask AI to work on this").
  useEffect(() => {
    const prefill = useMiraje.getState().chatPrefill;
    if (prefill) {
      useMiraje.setState({ chatPrefill: null });
      setInput(prefill);
      const ta = taRef.current;
      if (ta) {
        ta.style.height = "auto";
        ta.style.height = `${Math.min(ta.scrollHeight, 144)}px`;
        ta.focus();
      }
    }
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
  }, [messages, streamText, phase, toolActivity, reasoningText, liveActivity, atBottom]);

  // 1s ticker while a reply is being generated/streamed (drives elapsedSec)
  useEffect(() => {
    if (!streaming) return;
    const t = window.setInterval(() => setNowTick((n) => n + 1), 1000);
    return () => window.clearInterval(t);
  }, [streaming]);

  // thinking strip: opens while the model reasons, folds once prose arrives
  useEffect(() => {
    if (streaming && reasoningText && !streamText) setThinkOpen(true);
    if (streamText) setThinkOpen(false);
  }, [reasoningText, streamText, streaming]);

  // a stream finished (or a title landed) while we were mounted — or before we
  // mounted: refresh the session list so titles/order/counters are current.
  useEffect(() => {
    if (sessionsVersion > 0) void refreshSessions();
  }, [sessionsVersion, refreshSessions]);

  // returning to the Chat section with a stream still running elsewhere:
  // nothing to do — the store already holds the live state.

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

  // The persona driving the current conversation: its picture + name replace
  // the default bot branding in the message list.
  const activePersonaDef = personaOptions.find((p) => p.id === persona) ?? null;
  const botName = activePersonaDef && activePersonaDef.id !== "assistant" ? activePersonaDef.name : "Miraje";
  const botAvatar = activePersonaDef?.avatarUrl || "/miraje-logo.png";
  const botAvatarCls = botAvatar === "/miraje-logo.png" ? "rounded-md" : "rounded-full object-cover";

  // ---------- session actions ----------

  const newChat = useCallback(
    async (overrides?: {
      persona?: string;
      model?: string;
      webSearch?: boolean;
      deepSearch?: boolean;
      systemPrompt?: string;
    }) => {
      try {
        const created = await apiSend<ChatSessionMeta>("/api/chat/sessions", "POST", {
          persona: overrides?.persona ?? persona,
          model: overrides?.model ?? model,
          webSearch: overrides?.webSearch ?? webSearch,
          deepSearch: overrides?.deepSearch ?? deepSearch,
          systemPrompt: overrides?.systemPrompt ?? (persona === "custom" ? customPrompt : ""),
        });
        setSessions((prev) => [created, ...prev]);
        setActiveId(created.id);
        useChatStream.getState().setActiveChat(created.id);
        useChatStream.getState().setMessages(created.id, []);
        return created;
      } catch {
        toast.error("Could not start a new chat");
        return null;
      }
    },
    [persona, model, webSearch, deepSearch, customPrompt]
  );

  const patchActive = useCallback(
    async (data: Partial<Pick<ChatSessionMeta, "model" | "persona" | "systemPrompt" | "webSearch" | "deepSearch" | "effort">>) => {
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

  const changeEffort = (v: string) => {
    setEffort(v);
    if (activeId) void patchActive({ effort: v });
    toast.success(
      v === "none"
        ? "Effort: none — quick answers, at most 5 tool calls"
        : v === "medium"
          ? "Effort: medium — thorough, verifies its work"
          : v === "high"
            ? "Effort: high — maximum rigor, no round or time limit (Stop ends it)"
            : "Effort: default — follows the Task effort setting"
    );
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

  const toggleDeepSearch = () => {
    const next = !deepSearch;
    setDeepSearch(next);
    if (next) setWebSearch(false);
    if (activeId) void patchActive({ deepSearch: next, ...(next ? { webSearch: false } : {}) });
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
      // Kill any stream still running in that session, then drop its state.
      if (useChatStream.getState().live[s.id]?.running) useChatStream.getState().stopStream(s.id);
      useChatStream.getState().dropSession(s.id);
      setSessions((prev) => prev.filter((x) => x.id !== s.id));
      if (s.id === activeIdRef.current) setActiveId(null);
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

  const stop = () => {
    // Aborts the SSE fetch AND tells the server to break the agent loop.
    if (activeId) useChatStream.getState().stopStream(activeId);
  };

  // ---------- run code in chat (interactive: streamed output + live stdin) ----------

  const runCodeBlock = useCallback(async (apiLang: string, code: string) => {
    const key = execKeyOf(code);
    disposePoller(key);
    const poller: ExecPoller = { disposed: false, sessionId: null, timer: null };
    execPollers.set(key, poller);

    // Guarded patch — ignore updates for a fence that was dismissed or re-run.
    const patchRunning = (patch: (cur: ExecState) => ExecState) => {
      setCodeExec((prev) => {
        const cur = prev[key];
        if (!cur || !cur.running) return prev;
        return { ...prev, [key]: patch(cur) };
      });
    };

    setCodeExec((prev) => ({
      ...prev,
      [key]: {
        running: true,
        result: prev[key]?.result ?? null,
        error: null,
        sessionId: null,
        live: null,
        runtime: null,
      },
    }));

    const tick = async (): Promise<void> => {
      if (poller.disposed || !poller.sessionId) return;
      const sessionId = poller.sessionId;
      try {
        const res = await fetch(`/api/execute/${encodeURIComponent(sessionId)}`, { cache: "no-store" });
        if (res.status === 404) throw new Error("Execution session expired");
        if (!res.ok) throw new Error(`Execution poll failed (${res.status})`);
        const snap = (await res.json()) as ExecSnapshot;
        if (poller.disposed) return;
        if (snap.running) {
          patchRunning((cur) => ({ ...cur, live: { stdout: snap.stdout, stderr: snap.stderr } }));
          poller.timer = window.setTimeout(() => void tick(), EXEC_POLL_MS);
          return;
        }
        execPollers.delete(key);
        patchRunning((cur) => ({
          ...cur,
          running: false,
          result: {
            stdout: snap.stdout,
            stderr: snap.stderr,
            exitCode: snap.exitCode,
            durationMs: snap.durationMs,
            timedOut: snap.timedOut,
            runtime: snap.runtime,
            killed: snap.killed || undefined,
          },
          error: null,
          live: null,
          killed: snap.killed || undefined,
        }));
      } catch (err) {
        if (poller.disposed) return;
        execPollers.delete(key);
        const msg = err instanceof Error ? err.message : "Execution failed";
        patchRunning(() => ({
          running: false,
          result: null,
          error: msg,
          sessionId: null,
          live: null,
          runtime: null,
        }));
      }
    };

    try {
      const data = await apiSend<{ ok?: boolean; sessionId?: string; runtime?: string; error?: string }>(
        "/api/execute",
        "POST",
        { code, language: apiLang, interactive: true }
      );
      if (!data.ok || !data.sessionId) throw new Error(data.error ?? "Execution failed");
      const sessionId = data.sessionId;
      if (poller.disposed) {
        // Panel dismissed while starting — don't leave an orphan process behind.
        void killSession(sessionId);
        return;
      }
      poller.sessionId = sessionId;
      patchRunning((cur) => ({ ...cur, sessionId, runtime: data.runtime ?? null }));
      poller.timer = window.setTimeout(() => void tick(), EXEC_POLL_MS);
    } catch (err) {
      if (poller.disposed) return;
      execPollers.delete(key);
      const msg = err instanceof Error ? err.message : "Execution failed";
      patchRunning(() => ({
        running: false,
        result: null,
        error: msg,
        sessionId: null,
        live: null,
        runtime: null,
      }));
    }
  }, []);

  const clearCodeBlock = useCallback((key: string) => {
    // Stop polling and kill the process so dismissing the panel leaves no orphans.
    const sessionId = disposePoller(key);
    if (sessionId) void killSession(sessionId);
    setCodeExec((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, []);

  const sendExecStdin = useCallback((key: string, text: string) => {
    const sessionId = execPollers.get(key)?.sessionId;
    if (!sessionId) return;
    void (async () => {
      try {
        const res = await fetch(`/api/execute/${encodeURIComponent(sessionId)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ stdin: `${text}\n` }),
        });
        if (!res.ok) {
          const data = (await res.json().catch(() => null)) as { error?: string } | null;
          toast.error(data?.error ?? "Could not send input to the program");
        }
      } catch {
        toast.error("Could not send input to the program");
      }
    })();
  }, []);

  const stopCodeBlock = useCallback((key: string) => {
    const sessionId = execPollers.get(key)?.sessionId;
    if (sessionId) void killSession(sessionId);
  }, []);

  // ---------- attachments ----------

  const pickFiles = () => fileInputRef.current?.click();

  /** Shared upload path for the paperclip picker AND drag & drop. */
  const uploadFiles = async (files: File[]) => {
    if (!files.length || uploading) return;
    setUploading(true);
    try {
      const fd = new FormData();
      for (const f of files) fd.append("files", f);
      const res = await fetch("/api/attachments", { method: "POST", body: fd });
      const data = (await res.json().catch(() => null)) as {
        attachments?: (AttachmentMeta & { hasText?: boolean })[];
        error?: string;
      } | null;
      if (!res.ok || !data?.attachments) throw new Error(data?.error ?? `Upload failed (${res.status})`);
      setPending((prev) => [...prev, ...data.attachments!].slice(0, 8));
      const noText = data.attachments.filter((a) => !a.hasText && a.kind === "document");
      if (noText.length) {
        toast(
          `${noText.length} file${noText.length > 1 ? "s" : ""} stored without readable text (e.g. scanned or binary) — Miraje will still see the file names.`
        );
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not upload the files");
    } finally {
      setUploading(false);
    }
  };

  const onFilesPicked = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = ""; // allow re-picking the same file
    void uploadFiles(files);
  };

  /* ---------- drag & drop attachments ---------- */

  const dragHasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer.types || []).includes("Files");

  const onDragEnter = (e: React.DragEvent) => {
    if (!dragHasFiles(e)) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setDragOver(true);
  };

  const onDragOverZone = (e: React.DragEvent) => {
    if (!dragHasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    setDragOver(true);
  };

  const onDragLeave = (e: React.DragEvent) => {
    if (!dragHasFiles(e)) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragOver(false);
  };

  const onDrop = (e: React.DragEvent) => {
    if (!dragHasFiles(e)) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setDragOver(false);
    void uploadFiles(Array.from(e.dataTransfer.files));
  };

  /* ---------- voice recording (speech-to-text) ---------- */

  const transcribeBlob = async (blob: Blob) => {
    setTranscribing(true);
    try {
      const ext = blob.type.includes("mp4") ? "m4a" : "webm";
      const fd = new FormData();
      fd.append("audio", blob, `voice-note.${ext}`);
      const res = await fetch("/api/chat/transcribe", { method: "POST", body: fd });
      const data = (await res.json().catch(() => null)) as { text?: string; error?: string } | null;
      if (!res.ok || !data?.text) throw new Error(data?.error ?? `Transcription failed (${res.status})`);
      const text = data.text.trim();
      if (!text) throw new Error("The recording came back empty");
      setInput((prev) => (prev.trim() ? `${prev.trimEnd()} ${text}` : text));
      const ta = taRef.current;
      if (ta) {
        ta.style.height = "auto";
        ta.style.height = `${Math.min(ta.scrollHeight, 144)}px`;
        ta.focus();
      }
      toast.success("Voice note transcribed — review and send");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Transcription failed");
    } finally {
      setTranscribing(false);
    }
  };

  const startRecording = async () => {
    if (recording || transcribing) return;
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      toast.error("Voice input is not supported in this browser");
      return;
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      toast.error("Microphone access was denied — check the browser's site permissions");
      return;
    }
    const mime = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"].find(
      (t) => typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(t)
    );
    let rec: MediaRecorder;
    try {
      rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
    } catch {
      toast.error("Could not start the microphone");
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    recChunksRef.current = [];
    recCancelRef.current = false;
    recRef.current = rec;
    rec.ondataavailable = (ev) => {
      if (ev.data.size > 0) recChunksRef.current.push(ev.data);
    };
    rec.onstop = () => {
      stream.getTracks().forEach((t) => t.stop());
      if (recTimerRef.current) {
        window.clearInterval(recTimerRef.current);
        recTimerRef.current = null;
      }
      setRecording(false);
      const chunks = recChunksRef.current;
      recChunksRef.current = [];
      if (recCancelRef.current) return;
      const blob = new Blob(chunks, { type: rec.mimeType || "audio/webm" });
      if (!blob.size) {
        toast.error("Nothing was recorded");
        return;
      }
      void transcribeBlob(blob);
    };
    rec.start(250); // timeslice so chunks arrive even on hard stops
    setRecording(true);
    setRecSecs(0);
    recTimerRef.current = window.setInterval(() => setRecSecs((s) => s + 1), 1000);
  };

  const stopRecording = () => {
    try {
      recRef.current?.stop();
    } catch {
      /* already stopped */
    }
  };

  const cancelRecording = () => {
    recCancelRef.current = true;
    try {
      recRef.current?.stop();
    } catch {
      /* already stopped */
    }
  };

  const removePending = async (id: string) => {
    setPending((prev) => prev.filter((p) => p.id !== id));
    try {
      await apiSend(`/api/attachments/${id}`, "DELETE");
    } catch {
      /* orphaned rows are cleaned up when the session ends; ignore */
    }
  };

  const send = async () => {
    const content = input.trim();
    if ((!content && pending.length === 0) || streaming || queued) return;

    let sessionId = activeId;
    if (!sessionId) {
      const created = await newChat();
      if (!created) return;
      sessionId = created.id;
    }
    const sid = sessionId;

    setInput("");
    const ta = taRef.current;
    if (ta) ta.style.height = "auto";

    const sentAttachments = pending;
    setPending([]);

    const userMsg: ChatMessage = {
      id: crypto.randomUUID(),
      sessionId: sid,
      role: "user",
      content,
      model: "",
      attachments: sentAttachments.length ? sentAttachments : undefined,
      createdAt: new Date().toISOString(),
    };
    setThinkOpen(false);
    setAtBottom(true);

    // The SSE loop lives in the global store: it keeps running (and updating)
    // while the user switches to any other section and comes back. If another
    // task is already running, this one is QUEUED and starts automatically
    // when it finishes (tasks run one by one).
    useChatStream.getState().startStream({
      sessionId: sid,
      content,
      attachmentIds: sentAttachments.map((a) => a.id),
      userMessage: userMsg,
      model,
      sessionTitle: sessions.find((x) => x.id === sid)?.title,
    });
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
                      {(liveMap[s.id]?.running || liveMap[s.id]?.queued) && (
                        <span
                          className="ml-auto size-1.5 shrink-0 animate-pulse rounded-full bg-primary"
                          title={liveMap[s.id]?.remote ? "Task running in the background" : "Task running"}
                        />
                      )}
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

      {/* Conversation column — files dropped anywhere on it become attachments */}
      <div
        data-dropzone="chat"
        className="relative flex min-w-0 flex-1 flex-col"
        onDragEnter={onDragEnter}
        onDragOver={onDragOverZone}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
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
              className="h-8 w-[150px] rounded-lg border-border/70 text-xs xl:w-[176px]"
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
              {personaOptions.map((p) => (
                <SelectItem key={p.id} value={p.id} className="text-xs">
                  {p.avatarUrl ? (
                    <img src={p.avatarUrl} alt="" className="mr-1.5 size-4 rounded-full object-cover" />
                  ) : (
                    <span className="mr-1.5">{p.emoji}</span>
                  )}
                  {p.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Select value={effort} onValueChange={changeEffort}>
            <SelectTrigger
              size="sm"
              aria-label="Effort"
              className={cn(
                "h-8 w-[140px] rounded-lg border-border/70 text-xs xl:w-[160px]",
                effort === "high" ? "text-primary" : effort === "none" ? "text-muted-foreground" : undefined
              )}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="default" className="text-xs">
                <span className="mr-1.5 text-muted-foreground/70">·</span>Default effort
              </SelectItem>
              <SelectItem value="none" className="text-xs">
                <Zap className="mr-1.5 size-3.5" />None — quick
              </SelectItem>
              <SelectItem value="medium" className="text-xs">
                <Gauge className="mr-1.5 size-3.5" />Medium — thorough
              </SelectItem>
              <SelectItem value="high" className="text-xs">
                <Rocket className="mr-1.5 size-3.5" />High — unlimited
              </SelectItem>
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
                aria-label="Toggle deep search"
                aria-pressed={deepSearch}
                onClick={toggleDeepSearch}
                className={cn(
                  "size-8 rounded-lg",
                  deepSearch ? "text-primary" : "text-muted-foreground hover:text-foreground"
                )}
              >
                <Telescope className="size-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Deep search {deepSearch ? "on" : "off"} — multi-angle research with citations</TooltipContent>
          </Tooltip>

          {/* AI settings — every model knob in one window */}
          <Tooltip>
            <TooltipTrigger asChild>
              <span>
                <AiSettingsPopover />
              </span>
            </TooltipTrigger>
            <TooltipContent>AI settings — effort, temperature, tokens, context</TooltipContent>
          </Tooltip>

          <ContextPill sessionId={activeId} live={live?.context ?? null} running={streaming} />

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
                <div className="size-20 overflow-hidden rounded-[18px] border border-border bg-card shadow-xs">
                  <img src="/miraje-logo.png" alt="Miraje" className="size-full" />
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
              <div
                className="mx-auto flex w-full flex-col gap-6 px-4 py-6"
                style={{ maxWidth: CHAT_WIDTHS[chatWidth] }}
              >
                {messages.map((m) =>
                  m.role === "user" ? (
                    <div key={m.id} className="flex justify-end">
                      <div className="max-w-[85%]">
                        {m.attachments && m.attachments.length > 0 && (
                          <div className="mb-1.5 flex flex-wrap justify-end gap-1.5">
                            {m.attachments.map((a) => (
                              <AttachmentChip key={a.id} att={a} />
                            ))}
                          </div>
                        )}
                        {m.content && (
                          <div
                            className={cn(
                              "whitespace-pre-wrap text-sm",
                              bubbleStyle === "flat"
                                ? "border-l-2 border-border pl-3"
                                : "rounded-2xl bg-secondary px-4 py-2.5"
                            )}
                          >
                            {m.content}
                          </div>
                        )}
                        {showTimestamps && (
                          <p className="mt-0.5 text-right text-[10px] text-muted-foreground">
                            {new Date(m.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                          </p>
                        )}
                      </div>
                    </div>
                  ) : (
                    <div key={m.id} className="flex gap-3">
                      <img
                        src={botAvatar}
                        alt={botName}
                        className={cn("mt-0.5 size-6 shrink-0 border border-border bg-card", botAvatarCls)}
                      />
                      <div className="min-w-0 max-w-[85%]">
                        <div className="mb-1 flex items-center gap-1.5 text-xs text-muted-foreground">
                          <span className="font-medium text-foreground/80">{botName}</span>
                          <span>·</span>
                          <span>{modelShort(m.model) || "Core"}</span>
                          {showTimestamps && (
                            <>
                              <span>·</span>
                              <span>{new Date(m.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
                            </>
                          )}
                        </div>
                        {/* The persistent process panel: every step the AI took
                            (thinking, search, OCR/skills, tool calls) stays
                            attached to this answer forever. */}
                        {(() => {
                          const tr = parseTrace(m.trace);
                          return (
                            <>
                              {tr ? <ProcessTrace trace={tr} /> : null}
                              {tr?.activities?.length ? <ActivityCards cards={tr.activities} /> : null}
                            </>
                          );
                        })()}
                        <div className="md-body text-sm">
                          <MarkdownContent
                            content={m.content}
                            exec={codeExec}
                            onRun={(lang, code) => void runCodeBlock(lang, code)}
                            onClear={clearCodeBlock}
                            onInput={sendExecStdin}
                            onStop={stopCodeBlock}
                          />
                        </div>
                        <SourcesRow sources={parseMessageSources(m.sources)} />
                      </div>
                    </div>
                  )
                )}

                {/* Download progress cards — visible while the agent downloads
                    (live bar + preview image) and for a few minutes after. */}
                <DownloadCards sessionId={activeId} active={streaming || queued} />

                {(streaming || queued) && (
                  <div className="flex gap-3">
                    <img
                      src={botAvatar}
                      alt={botName}
                      className={cn("mt-0.5 size-6 shrink-0 border border-border bg-card", botAvatarCls)}
                    />
                    <div className="min-w-0 max-w-[85%]">
                      {queued && !streaming ? (
                        <div className="flex items-center gap-2">
                          <p className="anim-pulse-soft flex items-center gap-1.5 text-sm text-muted-foreground">
                            <Clock className="size-3.5" />
                            Queued — starts when the current task finishes…
                          </p>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={stop}
                            className="h-7 rounded-lg px-2 text-[11px] text-muted-foreground"
                          >
                            Cancel
                          </Button>
                        </div>
                      ) : (
                        <>
                          {/* live activity line: phase + detail + elapsed seconds */}
                          {phaseLabel(phase) && (
                            <p className="anim-pulse-soft flex flex-wrap items-center gap-x-1.5 text-sm text-muted-foreground">
                              <span>{phaseLabel(phase)}</span>
                              {statusDetail && (
                                <span className="max-w-[380px] truncate text-foreground/60">{statusDetail}</span>
                              )}
                              {elapsedSec > 3 && (
                                <span className="text-xs tabular-nums opacity-60">· {elapsedSec}s</span>
                              )}
                            </p>
                          )}
                      {/* live to-do list — what it did / what it'll do next */}
                      {liveSteps.length > 0 && <TaskStepsPanel steps={liveSteps} live />}
                      {reasoningText && (
                        <div className="mt-2 overflow-hidden rounded-lg border border-border/70 bg-secondary/30">
                          <button
                            type="button"
                            onClick={() => setThinkOpen((v) => !v)}
                            aria-expanded={thinkOpen}
                            className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
                          >
                            <Brain className="size-3" />
                            Thinking process
                            <ChevronDown className={cn("ml-auto size-3 transition-transform", thinkOpen && "rotate-180")} />
                          </button>
                          {thinkOpen && (
                            <div className="max-h-48 overflow-y-auto whitespace-pre-wrap border-t border-border/60 px-3 py-2 font-mono text-[11px] leading-relaxed text-muted-foreground">
                              {reasoningText}
                              <span className="anim-pulse-soft">▍</span>
                            </div>
                          )}
                        </div>
                      )}
                      {liveActivity.length > 0 && <ActivityCards cards={liveActivity} live />}
                      {toolActivity.length > 0 && (
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {toolActivity.map((t) => (
                            <span
                              key={t.id}
                              className={cn(
                                "inline-flex max-w-[320px] items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px]",
                                t.status === "running" && "border-border bg-secondary/60 text-muted-foreground",
                                t.status === "done" && "border-primary/30 bg-primary/10 text-foreground",
                                t.status === "error" && "border-destructive/30 bg-destructive/10 text-destructive"
                              )}
                              title={t.summary || t.detail}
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
                              {t.detail && t.status === "running" && (
                                <span className="hidden max-w-[160px] truncate opacity-70 sm:inline">· {t.detail}</span>
                              )}
                              {t.summary && t.status !== "running" && (
                                <span className="hidden truncate opacity-70 sm:inline">· {t.summary}</span>
                              )}
                            </span>
                          ))}
                        </div>
                      )}
                      {streamText ? (
                        <>
                          {liveSources.length > 0 && <SourcesRow sources={liveSources} />}
                          <div className="md-body md-caret mt-1 text-sm">
                            <StreamingMarkdown
                              content={streamText}
                              exec={codeExec}
                              onRun={(lang, code) => void runCodeBlock(lang, code)}
                              onClear={clearCodeBlock}
                              onInput={sendExecStdin}
                              onStop={stopCodeBlock}
                            />
                          </div>
                        </>
                      ) : (
                        !phaseLabel(phase) && (
                          <p className="anim-pulse-soft flex items-center gap-1.5 text-sm text-muted-foreground">
                            Thinking…
                          </p>
                        )
                      )}
                        </>
                      )}
                    </div>
                  </div>
                )}

                {errorText && !streaming && (
                  <div className="flex flex-wrap items-center gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-sm text-destructive">
                    <span className="min-w-0 flex-1 break-words">{errorText}</span>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() =>
                        useChatStream.getState().continueStream({
                          sessionId: activeId!,
                          sessionTitle: sessions.find((s) => s.id === activeId)?.title,
                        })
                      }
                      className="h-8 shrink-0 rounded-lg border-destructive/40 bg-card px-2.5 text-xs font-normal text-destructive hover:bg-destructive/15 hover:text-destructive"
                    >
                      <Play className="size-3" /> Continue task
                    </Button>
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

        {/* GitHub work strip: the conversation's GitHub log + the
            manual-PR recovery card for tasks that ended without a PR. */}
        {activeId && (
          <GithubWorkStrip
            sessionId={activeId}
            running={Boolean(live?.running || live?.queued)}
            maxWidth={CHAT_WIDTHS[chatWidth]}
            onPrCreated={(m) => {
              useChatStream.getState().setMessages(activeId, [
                ...(useChatStream.getState().messages[activeId] ?? []),
                { id: m.id, sessionId: activeId, role: "assistant", content: m.content, model: "", createdAt: new Date().toISOString() },
              ]);
              useChatStream.setState((s) => ({ sessionsVersion: s.sessionsVersion + 1 }));
            }}
          />
        )}

        {/* Composer */}
        <div className="border-t border-border">
          <div className="mx-auto w-full px-4 py-3" style={{ maxWidth: CHAT_WIDTHS[chatWidth] }}>
            <div className="rounded-2xl border border-border bg-card px-3 py-2 transition-shadow focus-within:ring-1 focus-within:ring-ring/40">
              {(pending.length > 0 || uploading || recording) && (
                <div className="mb-1.5 flex flex-wrap gap-1.5">
                  {uploading && (
                    <span className="inline-flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1.5 text-xs text-muted-foreground">
                      <Loader2 className="size-3.5 animate-spin" /> Uploading…
                    </span>
                  )}
                  {recording && (
                    <span className="inline-flex items-center gap-1.5 rounded-lg border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">
                      <span className="size-2 animate-pulse rounded-full bg-destructive" aria-hidden />
                      <span className="tabular-nums">
                        {Math.floor(recSecs / 60)}:{String(recSecs % 60).padStart(2, "0")}
                      </span>
                      <button
                        type="button"
                        onClick={cancelRecording}
                        aria-label="Discard recording"
                        className="rounded p-0.5 transition-colors hover:bg-destructive/20"
                      >
                        <X className="size-3" />
                      </button>
                    </span>
                  )}
                  {pending.map((a) => (
                    <span
                      key={a.id}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-secondary/60 py-1 pl-1.5 pr-1 text-xs text-muted-foreground"
                    >
                      {a.kind === "image" ? (
                        <img src={`/api/attachments/${a.id}/file`} alt="" className="size-6 rounded object-cover" />
                      ) : a.mime?.startsWith("video/") ? (
                        <FileVideo className="size-3.5 shrink-0" />
                      ) : a.mime?.startsWith("audio/") ? (
                        <FileAudio className="size-3.5 shrink-0" />
                      ) : (
                        <FileText className="size-3.5 shrink-0" />
                      )}
                      <span className="max-w-40 truncate">{a.name}</span>
                      <button
                        type="button"
                        onClick={() => void removePending(a.id)}
                        aria-label={`Remove ${a.name}`}
                        className="rounded p-0.5 transition-colors hover:bg-accent hover:text-foreground"
                      >
                        <X className="size-3" />
                      </button>
                    </span>
                  ))}
                </div>
              )}
              <div className="flex items-end gap-2">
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
                    aria-label="Attach images or documents"
                    onClick={pickFiles}
                    disabled={uploading || pending.length >= 8}
                    className="size-8 rounded-full text-muted-foreground hover:text-foreground"
                  >
                    {uploading ? <Loader2 className="size-4 animate-spin" /> : <Paperclip className="size-4" />}
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label="Prompt library"
                    onClick={() => void openPrompts()}
                    className="size-8 rounded-full text-muted-foreground hover:text-foreground"
                  >
                    <BookOpen className="size-4" />
                  </Button>
                  {recording ? (
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label="Stop recording and transcribe"
                      title="Stop recording and transcribe"
                      onClick={stopRecording}
                      className="relative size-8 rounded-full text-destructive hover:bg-destructive/10 hover:text-destructive"
                    >
                      <span className="absolute inset-0 rounded-full bg-destructive/20 animate-pulse" aria-hidden />
                      <Mic className="relative size-4" />
                    </Button>
                  ) : (
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label="Record a voice note"
                      title="Record a voice note — transcribed to text"
                      onClick={() => void startRecording()}
                      disabled={transcribing || uploading}
                      className="size-8 rounded-full text-muted-foreground hover:text-foreground"
                    >
                      {transcribing ? <Loader2 className="size-4 animate-spin" /> : <Mic className="size-4" />}
                    </Button>
                  )}
                  {streaming || queued ? (
                    <Button
                      size="icon"
                      aria-label={queued ? "Cancel queued task" : "Stop generating"}
                      title={queued ? "Cancel queued task" : "Stop generating"}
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
                      disabled={(!input.trim() && pending.length === 0) || uploading}
                      className="size-9 rounded-full"
                    >
                      <ArrowUp className="size-4" />
                    </Button>
                  )}
                </div>
              </div>
            </div>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept="image/*,video/*,audio/*,.pdf,.doc,.docx,.txt,.md,.markdown,.csv,.tsv,.xlsx,.xls,.pptx,.odt,.ods,.json,.xml,.html,.htm,.log,.rtf,.py,.js,.ts,.sh,.yml,.yaml,.sql"
              className="hidden"
              onChange={onFilesPicked}
              tabIndex={-1}
              aria-hidden
            />
            <p className="mt-1.5 flex items-center justify-center gap-1 text-center text-[11px] text-muted-foreground">
              <MessageSquare className="size-3" />
              Enter to send · Shift + Enter for a new line · drop files or use the paperclip · mic for voice
            </p>
          </div>
        </div>

        {/* Drop zone overlay — visible while files hover the conversation */}
        {dragOver && (
          <div
            className="pointer-events-none absolute inset-0 z-30 m-3 flex flex-col items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-primary/60 bg-primary/10 backdrop-blur-[1px]"
            aria-hidden
          >
            <Paperclip className="size-8 text-primary" />
            <p className="text-sm font-medium text-primary">Drop files to attach</p>
            <p className="text-xs text-muted-foreground">Images, videos, PDFs, documents — up to 8 files · 64 MB each</p>
          </div>
        )}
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
