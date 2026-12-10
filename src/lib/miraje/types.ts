// Miraje — shared types

import type { SkillSource } from "./skills";

export type ViewId =
  | "home"
  | "chat"
  | "research"
  | "explore"
  | "github"
  | "notes"
  | "tasks"
  | "calendar"
  | "gallery"
  | "brain"
  | "skills"
  | "cookbook"
  | "mail"
  | "prompts"
  | "settings";

/* ---- Skills ---- */

export type SkillType = "instructions" | "tool" | "folder";

export interface SkillTool {
  name: string;
  relPath: string;
  language: string;
  available: boolean;
}

export interface SkillFileNode {
  name: string;
  type: "file" | "dir";
  size?: number;
  children?: SkillFileNode[];
}

export interface SkillItem {
  id: string;
  name: string;
  description: string;
  type: SkillType;
  enabled: boolean;
  instructions: string;
  hasInstructions: boolean;
  tools: SkillTool[];
  files: SkillFileNode[];
  usage: number;
  source: SkillSource;
  updatedAt: string;
}

export interface SkillsResponse {
  skills: SkillItem[];
  workspacePath: string;
  runtime: { available: boolean; gpu: string | false; loaded: string | null; models: number };
}

export interface ScriptRunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  runtime: string | null;
}

/* ---- Cookbook ---- */

export interface HardwareInfo {
  cpuModel: string;
  cores: number;
  ramGB: number;
  ramFreeGB: number;
  gpu: { name: string; vramGB: number } | null;
  gpuKind: "cuda" | "vulkan" | "metal" | "none";
  diskFreeGB: number;
  platform: string;
  budgetGB: number;
  maxParams: string;
  recommendations: Array<{ label: string; repo: string; file: string; sizeGB: number; note: string }>;
  runtimes: { ollama: boolean; lmstudio: boolean; python: boolean };
}

export interface HfModel {
  repo: string;
  author: string;
  name: string;
  downloads: number;
  likes: number;
  files: Array<{ name: string; sizeGB: number }>;
  pipelineTag?: string;
  bestFile?: { name: string; sizeGB: number };
}

export type ModelKind =
  | "chat"
  | "vision"
  | "text-to-image"
  | "image-to-image"
  | "image-edit"
  | "audio"
  | "embeddings"
  | "video"
  | "tools"
  | "other";

export interface CatalogFile {
  name: string;
  sizeGB: number;
  /** for sharded checkpoints: the other files that complete the set */
  shards?: string[];
}

/** A HuggingFace model in the Cookbook catalog (any kind: chat → image). */
export interface CatalogModel {
  repo: string;
  author: string;
  name: string;
  downloads: number;
  likes: number;
  lastModified: string;
  createdAt: string;
  kinds: ModelKind[];
  isGGUF: boolean;
  files: CatalogFile[];
  bestFile: CatalogFile | null;
  fits: boolean | null;
  installed: boolean;
}

export interface QuantVariant {
  repo: string;
  file: string;
  sizeGB: number;
  quant: string;
  installed: boolean;
  shards?: string[];
}

export interface CatalogModelDetail {
  repo: string;
  kinds: ModelKind[];
  files: CatalogFile[];
  quants: QuantVariant[];
  note: string | null;
}

export interface LocalModel {
  file: string;
  sizeBytes: number;
  sizeGB: number;
  loaded: boolean;
  kind: "llm" | "image";
}

export interface DownloadJob {
  id: string;
  repo: string;
  file: string;
  totalBytes: number;
  loadedBytes: number;
  speedMBs: number;
  status: "downloading" | "done" | "error" | "cancelled";
  error: string | null;
  startedAt: number;
}

export interface LocalRuntimeStatus {
  available: boolean;
  gpu: string | false;
  loaded: string | null;
  error: string | null;
}

/* ---- AI engine (providers / search / learning) ---- */

/** A saved AI engine (OpenAI-compatible endpoint) managed in Settings. */
export interface ProviderEngineInfo {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  maxTokens: number;
  /** manual context-window override in tokens (0 = auto-detect) */
  contextTokens: number;
  hasKey: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AiEngineInfo {
  provider: {
    mode: "builtin" | "openai" | "local";
    baseUrl: string;
    model: string;
    localFile: string;
    contextSize: number;
    maxTokens: number;
    /** manual context-window override for the API model (0 = auto) */
    contextTokens: number;
    hasKey: boolean;
    openaiModels: string[];
  };
  /** the detected context window of the active model */
  context: { tokens: number; source: string; note: string; learned: boolean; learnedTokens: number };
  /** saved engines (multiple providers the user can switch between) */
  providers?: ProviderEngineInfo[];
  activeProviderId?: string;
  search: {
    engine: string;
    searxngUrl: string;
    braveKey: string;
    tavilyKey: string;
    mcpUrl: string;
    mcpToken: string;
    mcpTool: string;
  };
  learning: boolean;
  lastLearning: string;
  agent: {
    maxRounds: string; // "5" | "10" | "25" | "60" | "infinite"
    label: string;
    /** minimum pause between AI requests, milliseconds ("0" = off) */
    apiPacing: string;
    /** sampling temperature — "auto" (provider default) or "0"–"2" */
    temperature: string;
    /** max_tokens floor for agent rounds (512–32768) */
    maxTokens: number;
    /** chat history depth sent to the model (0 = model profile default) */
    maxHistory: number;
  };
}

export interface ChatSessionMeta {
  id: string;
  title: string;
  pinned: boolean;
  persona: string;
  systemPrompt: string;
  model: string;
  webSearch: boolean;
  deepSearch: boolean;
  /** per-chat effort selector: default | none | medium | high */
  effort: string;
  createdAt: string;
  updatedAt: string;
}

export interface AttachmentMeta {
  id: string;
  name: string;
  mime: string;
  kind: "image" | "document";
  size: number;
}

/** A citation shown under an assistant message. `url` empty → non-web source. */
export interface SourceRef {
  title: string;
  url: string;
  snippet: string;
  host: string;
  date: string;
  kind?: "web" | "doc" | "attachment";
  ref?: string;
}

export interface ChatMessage {
  id: string;
  sessionId: string;
  role: "user" | "assistant" | "system";
  content: string;
  model: string;
  sources?: string; // JSON string of SourceRef[] (assistant messages)
  /** JSON string of AgentTrace — the full process behind the answer */
  trace?: string;
  attachments?: AttachmentMeta[]; // user messages
  createdAt: string;
}

/* ---- Agent process trace (persisted with assistant messages) ---- */

export interface TracePhase {
  phase: string;
  detail?: string;
  at: number;
}

export interface TraceTool {
  id: string;
  name: string;
  detail?: string;
  ok?: boolean;
  summary?: string;
  at: number;
}

export interface AgentTrace {
  startedAt: number;
  durationMs: number;
  rounds: number;
  stopped: boolean;
  phases: TracePhase[];
  tools: TraceTool[];
  reasoning: string;
  /** workspace skills auto-selected for this task (name + match score). */
  skills?: { id: string; name: string; score: number; reasons: string[] }[];
  /** live activity cards (web pages with screenshots, code being written,
   *  GitHub operations) collected while the agent worked. */
  activities?: ActivityCard[];
  /** live task plan — the to-do list the model declared ("todo" entries) plus
   *  the log of executed actions ("log" entries), as shown in the UI. */
  steps?: TaskStep[];
}

/* ---- Live task plan — "what it did / what it'll do next" ----
 * The chat renders a to-do list panel while the agent works:
 *  - "todo" steps come from the model (the optional "plan" array it emits
 *    inside every tool call) — the first pending one is the active step;
 *  - "log" steps are the executed actions (tool name + outcome + timestamp).
 * Steps ride the SSE stream (`steps` events, full-replace semantics), are
 * persisted with the trace and on the AgentRun row, so the list survives
 * reloads and interrupted runs can be resumed with their plan intact. */
export interface TaskStep {
  /** "todo" = model-declared plan step; "log" = executed action. */
  kind: "todo" | "log";
  id: string;
  label: string;
  status: "active" | "pending" | "done" | "error";
  detail?: string;
  at: number;
}

/** Defensive parse for step lists (old traces, hand-edited DBs). */
export function parseSteps(raw: unknown): TaskStep[] {
  if (!Array.isArray(raw)) return [];
  const out: TaskStep[] = [];
  for (const s of raw) {
    if (!s || typeof s !== "object") continue;
    const o = s as Record<string, unknown>;
    if (typeof o.label !== "string" || !o.label.trim()) continue;
    const status =
      o.status === "active" || o.status === "pending" || o.status === "error"
        ? o.status
        : "done";
    out.push({
      kind: o.kind === "log" ? "log" : "todo",
      id: typeof o.id === "string" && o.id ? o.id : `s${out.length}`,
      label: o.label.slice(0, 160),
      status,
      detail: typeof o.detail === "string" ? o.detail.slice(0, 200) : undefined,
      at: typeof o.at === "number" && Number.isFinite(o.at) ? o.at : 0,
    });
    if (out.length >= 200) break;
  }
  return out;
}

/* ---- Live activity cards — what the agent is DOING, made visible ----
 * While a task runs, every meaningful tool action emits a card the chat
 * renders live: pages it reads (with a real browser screenshot), files it
 * writes (a live coding view — the code streams in as the model types it
 * inside the tool call), and GitHub operations (branch / commit / PR …).
 * Cards ride the SSE stream (`activity` events, upserted by id) and are
 * persisted in the trace, so they stay attached to the answer forever. */

export interface ActivityCardBase {
  /** stable id — the same id replaces its card (live draft → final). */
  id: string;
  /** "live" while forming (code still streaming); "done" once the tool
   *  finished; "error" when the action failed. */
  status: "live" | "done" | "error";
  at: number;
}

/** A web page the agent fetched / analyzed. May carry a real screenshot. */
export interface WebActivityCard extends ActivityCardBase {
  kind: "web";
  url: string;
  host: string;
  title?: string;
  note?: string;
  /** /api/chat/screenshot?id=… — a captured browser screenshot of the page. */
  screenshotUrl?: string;
  /** true once the screenshot capture settled (set or failed). */
  shotDone?: boolean;
}

/** A file the agent is writing — live coding view. */
export interface CodeActivityCard extends ActivityCardBase {
  kind: "code";
  path: string;
  /** language id for syntax highlighting (extension-derived). */
  language?: string;
  /** what this write targets — e.g. "owner/repo · branch" or "skill". */
  target?: string;
  /** link to the commit / branch / PR when known. */
  url?: string;
  content: string;
  truncated?: boolean;
  lines: number;
}

/** A GitHub operation (branch, PR, issue, commit, review …). */
export interface GithubActivityCard extends ActivityCardBase {
  kind: "github";
  /** short action label — "branch", "PR", "commit", "issue", "merge", "read”… */
  action: string;
  title: string;
  repo?: string;
  detail?: string;
  url?: string;
}

export type ActivityCard = WebActivityCard | CodeActivityCard | GithubActivityCard;

/** Defensive parse for trace-loaded activities (old messages, hand-edited DBs). */
export function parseActivities(raw: unknown): ActivityCard[] {
  if (!Array.isArray(raw)) return [];
  const out: ActivityCard[] = [];
  for (const c of raw) {
    if (!c || typeof c !== "object") continue;
    const k = (c as Record<string, unknown>).kind;
    if (k === "web" || k === "code" || k === "github") {
      out.push({ ...(c as ActivityCard), status: (c as ActivityCard).status === "live" ? "live" : (c as ActivityCard).status === "error" ? "error" : "done" });
    }
  }
  return out;
}

export function parseTrace(json?: string): AgentTrace | null {
  if (!json) return null;
  try {
    const t = JSON.parse(json) as AgentTrace;
    if (!t || typeof t !== "object" || !Array.isArray(t.phases) || !Array.isArray(t.tools)) return null;
    return { ...t, reasoning: t.reasoning ?? "", rounds: t.rounds ?? 0, durationMs: t.durationMs ?? 0, activities: parseActivities(t.activities), steps: parseSteps(t.steps) };
  } catch {
    return null;
  }
}

export interface DocumentItem {
  id: string;
  title: string;
  content: string;
  tags: string;
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface NoteItem {
  id: string;
  title: string;
  content: string;
  color: string;
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface TaskItem {
  id: string;
  title: string;
  done: boolean;
  priority: "low" | "medium" | "high";
  dueDate: string;
  list: string;
  createdAt: string;
  completedAt: string | null;
}

export interface EventItem {
  id: string;
  title: string;
  date: string; // YYYY-MM-DD
  time: string;
  color: string;
  location: string;
  notes: string;
  createdAt: string;
}

export interface ResearchItem {
  id: string;
  query: string;
  status: "pending" | "running" | "done" | "error";
  depth: "quick" | "standard" | "deep";
  progress: string;
  report: string;
  sources: string; // JSON string of Source[]
  createdAt: string;
  updatedAt: string;
}

export interface ResearchSource {
  title: string;
  url: string;
  snippet: string;
}

export interface GalleryImageItem {
  id: string;
  prompt: string;
  negative: string;
  model: string;
  mode: "txt2img" | "img2img" | string;
  size: string;
  steps: number;
  cfgScale: number;
  sampler: string;
  seed: number;
  strength: number;
  sourceId: string;
  durationMs: number;
  path: string;
  favorite: boolean;
  createdAt: string;
}

/* ---- Gallery engine (stable-diffusion.cpp) ---- */

export interface ImageModelInfo {
  file: string;
  sizeGB: number;
  isFlux: boolean;
  missingCompanions: string[];
}

export interface ImageEngineInfo {
  binary: { ready: boolean; version: string | null };
  models: ImageModelInfo[];
}

export interface GalleryJob {
  id: string;
  type: "install" | "generate";
  status: "queued" | "running" | "done" | "error";
  stage: string;
  progress: number;
  logs: string[];
  error: string | null;
  imageId: string | null;
  startedAt: number;
}

export interface MemoryFactItem {
  id: string;
  content: string;
  tags: string;
  source: string;
  createdAt: string;
}

export interface MailDraftItem {
  id: string;
  to: string;
  subject: string;
  body: string;
  folder: "drafts" | "sent" | "archive";
  createdAt: string;
  updatedAt: string;
}

export type MailProviderId = "gmail" | "proton" | "other";

export interface MailAccountInfo {
  address: string;
  name: string;
  provider: MailProviderId;
  imapHost: string;
  imapPort: number;
  smtpHost: string;
  smtpPort: number;
}

export interface InboxMessage {
  uid: number;
  fromName: string;
  fromAddr: string;
  subject: string;
  date: string;
  seen: boolean;
  size: number;
  hasAttachments: boolean;
}

export interface InboxMessageDetail extends InboxMessage {
  to: string;
  text: string;
  attachmentNames: string[];
  summary?: string;
}

export interface MailAutomateLogItem {
  id: string;
  fromAddr: string;
  fromName: string;
  subject: string;
  action: "replied" | "skipped" | "seen";
  reason: string;
  replySubject: string;
  replyBody: string;
  createdAt: string;
}

export interface MailAutomateStatus {
  enabled: boolean;
  account: string | null;
  lastRunAt: string | null;
  today: { replied: number; skipped: number };
  cap: number;
  log: MailAutomateLogItem[];
}

export interface PromptItem {
  id: string;
  title: string;
  content: string;
  category: string;
  createdAt: string;
}

/* ---- GitHub ---- */

export interface GithubAccountInfo {
  id: string;
  login: string;
  name: string;
  email: string;
  avatarUrl: string;
  htmlUrl: string;
  plan: string;
  createdAt: string;
}

export interface GithubRepoItem {
  id: string;
  owner: string;
  name: string;
  fullName: string;
  private: boolean;
  fork: boolean;
  role: string;
  description: string;
  htmlUrl: string;
  defaultBranch: string;
  pushedAt: string;
  lastSyncedAt: string;
  activityCount: number;
  openTasks: number;
}

export interface GithubActivityItem {
  id: string;
  repoId: string;
  kind: string; // commit | branch | pull_request | merge | fork | changelog | review | sync
  title: string;
  detail: string;
  status: "pending" | "running" | "done" | "failed" | string;
  refUrl: string;
  payload: string;
  sessionId: string;
  createdAt: string;
}

export interface GithubBranch {
  name: string;
  protected: boolean;
}

export interface GithubTreeEntry {
  name: string;
  path: string;
  type: "file" | "dir";
  size: number;
}

export interface GithubCommit {
  sha: string;
  message: string;
  author: string;
  date: string;
  url: string;
}

export interface GithubPullRequest {
  number: number;
  title: string;
  state: "open" | "closed" | string;
  user: string;
  head: string;
  base: string;
  url: string;
  createdAt: string;
  draft: boolean;
  merged: boolean;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  checks?: GithubCheckStatus[];
}

export interface GithubCheckStatus {
  name: string;
  status: "queued" | "in_progress" | "success" | "failure" | "neutral" | string;
  conclusion: string | null;
}

export interface GithubStatusResponse {
  connected: boolean;
  account: GithubAccountInfo | null;
  repos: GithubRepoItem[];
  recentActivity: GithubActivityItem[];
}

export interface GithubRepoDetail {
  repo: GithubRepoItem;
  activity: GithubActivityItem[];
  branches: GithubBranch[];
  commits: GithubCommit[];
  pulls: GithubPullRequest[];
}

export interface AppStats {
  chats: number;
  messages: number;
  documents: number;
  notes: number;
  tasksOpen: number;
  tasksDone: number;
  events: number;
  research: number;
  images: number;
  memories: number;
  words: number;
}

export interface SearchHit {
  type: "chat" | "message" | "document" | "note" | "task" | "event" | "research" | "memory" | "mail" | "prompt";
  id: string;
  title: string;
  snippet: string;
  view: ViewId;
  at: string;
}

export const PERSONAS: { id: string; name: string; emoji: string; system: string }[] = [
  {
    id: "assistant",
    name: "Assistant",
    emoji: "◈",
    system:
      "You are Miraje, a thoughtful, precise AI assistant. Be clear and concise. Use Markdown for structure. When you give code, use fenced code blocks with language tags.",
  },
  {
    id: "writer",
    name: "Writer",
    emoji: "✎",
    system:
      "You are a world-class writing partner inside Miraje. Help with drafting, editing and refining prose. Favor vivid, tight writing; avoid clichés and filler.",
  },
  {
    id: "engineer",
    name: "Engineer",
    emoji: "⌘",
    system:
      "You are a senior software engineer inside Miraje. Give production-grade answers with working code, edge cases, and trade-offs. Prefer modern best practices.",
  },
  {
    id: "analyst",
    name: "Analyst",
    emoji: "▥",
    system:
      "You are a rigorous data analyst inside Miraje. Structure answers, quantify claims, state assumptions, and highlight uncertainty. Use tables when helpful.",
  },
  {
    id: "tutor",
    name: "Tutor",
    emoji: "◎",
    system:
      "You are a patient tutor inside Miraje. Explain from first principles with intuitive examples, then check understanding with a short question at the end.",
  },
  {
    id: "custom",
    name: "Custom",
    emoji: "✧",
    system: "",
  },
];

export const PERSONA_MAP = Object.fromEntries(PERSONAS.map((p) => [p.id, p]));

/** A chat persona: built-ins come from PERSONAS, customs live in the Setting table. */
export interface PersonaDef {
  id: string;
  name: string;
  emoji: string;
  system: string;
  builtin?: boolean;
  /** Profile picture URL (/api/personas/<id>/avatar?v=…) — set when the user uploaded one. */
  avatarUrl?: string;
}

/** GET /api/personas response shape. */
export interface PersonasResponse {
  personas: PersonaDef[];
  default: string;
}
