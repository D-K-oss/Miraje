// Miraje — shared types

export type ViewId =
  | "home"
  | "chat"
  | "research"
  | "documents"
  | "notes"
  | "tasks"
  | "calendar"
  | "gallery"
  | "compare"
  | "brain"
  | "mail"
  | "prompts"
  | "settings";

export interface ChatSessionMeta {
  id: string;
  title: string;
  pinned: boolean;
  persona: string;
  systemPrompt: string;
  model: string;
  webSearch: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ChatMessage {
  id: string;
  sessionId: string;
  role: "user" | "assistant" | "system";
  content: string;
  model: string;
  createdAt: string;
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
  size: string;
  path: string;
  favorite: boolean;
  createdAt: string;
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

export interface PromptItem {
  id: string;
  title: string;
  content: string;
  category: string;
  createdAt: string;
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
