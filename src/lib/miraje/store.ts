"use client";

import { create } from "zustand";
import type { AttachmentMeta, ViewId } from "./types";

const VALID_VIEWS: ViewId[] = [
  "home", "chat", "research", "documents", "github", "notes", "tasks", "calendar",
  "gallery", "compare", "brain", "skills", "cookbook", "mail", "prompts", "settings",
];

export function viewFromHash(): ViewId {
  if (typeof window === "undefined") return "home";
  const hash = window.location.hash.replace("#", "") as ViewId;
  return VALID_VIEWS.includes(hash) ? hash : "home";
}

function hashFromView(view: ViewId) {
  if (typeof window === "undefined") return;
  if (window.location.hash !== `#${view}`) {
    window.history.replaceState(null, "", `#${view}`);
  }
}

interface MirajeState {
  view: ViewId;
  sidebarOpen: boolean;
  paletteOpen: boolean;
  focusMode: boolean;
  chatSessionId: string | null; // active chat session (cross-view navigation)
  researchId: string | null;
  globalSearch: string;
  mobileNavOpen: boolean;
  /** Gallery → chat: an attachment waiting to be picked up by the chat composer. */
  chatHandoff: AttachmentMeta | null;
  /** Text dropped into the chat composer by other views (e.g. GitHub "Ask AI"). */
  chatPrefill: string | null;

  setView: (v: ViewId) => void;
  toggleSidebar: () => void;
  setSidebar: (v: boolean) => void;
  setPaletteOpen: (v: boolean) => void;
  togglePaletteOpen: () => void;
  toggleFocusMode: () => void;
  openChat: (id: string | null) => void;
  openResearch: (id: string | null) => void;
  setGlobalSearch: (q: string) => void;
  setMobileNavOpen: (v: boolean) => void;
  setChatPrefill: (text: string | null) => void;
}

export const useMiraje = create<MirajeState>((set) => ({
  view: "home",
  sidebarOpen: true,
  paletteOpen: false,
  focusMode: false,
  chatSessionId: null,
  researchId: null,
  globalSearch: "",
  mobileNavOpen: false,
  chatHandoff: null,
  chatPrefill: null,

  setView: (view) => {
    hashFromView(view);
    set({ view, mobileNavOpen: false, paletteOpen: false });
  },
  toggleSidebar: () => set((s) => ({ sidebarOpen: !s.sidebarOpen })),
  setSidebar: (sidebarOpen) => set({ sidebarOpen }),
  setPaletteOpen: (paletteOpen) => set({ paletteOpen }),
  togglePaletteOpen: () => set((s) => ({ paletteOpen: !s.paletteOpen })),
  toggleFocusMode: () => set((s) => ({ focusMode: !s.focusMode })),
  openChat: (chatSessionId) => {
    hashFromView("chat");
    set({ chatSessionId, view: "chat", paletteOpen: false, mobileNavOpen: false });
  },
  openResearch: (researchId) => {
    hashFromView("research");
    set({ researchId, view: "research", paletteOpen: false, mobileNavOpen: false });
  },
  setGlobalSearch: (globalSearch) => set({ globalSearch }),
  setMobileNavOpen: (mobileNavOpen) => set({ mobileNavOpen }),
  setChatPrefill: (chatPrefill) => set({ chatPrefill }),
}));

// ---- settings (persisted in localStorage, synced to server) ----
export interface MirajeSettings {
  theme: "dark" | "light" | "system";
  accent: string | null;
  displayName: string;
  sendOnEnter: boolean;
  streamTypewriter: boolean;
  compactSidebar: boolean;
  showFooter: boolean;
  reduceMotion: boolean;
  fontScale: number; // 1 = default; scales the whole UI via html font-size
  showTimestamps: boolean;
  fontFamily: "sans" | "serif" | "mono"; // interface typeface
  radius: "sharp" | "soft" | "round"; // corner radius scale
  chatWidth: "narrow" | "medium" | "wide"; // conversation column width
  bubbleStyle: "bubble" | "flat"; // user message presentation
  taskNotifications: boolean; // bottom-right task-complete notifications
}

export const DEFAULT_SETTINGS: MirajeSettings = {
  theme: "dark",
  accent: null,
  displayName: "",
  sendOnEnter: true,
  streamTypewriter: true,
  compactSidebar: false,
  showFooter: true,
  reduceMotion: false,
  fontScale: 1,
  showTimestamps: false,
  fontFamily: "sans",
  radius: "soft",
  chatWidth: "medium",
  bubbleStyle: "bubble",
  taskNotifications: true,
};

export function loadSettings(): MirajeSettings {
  if (typeof window === "undefined") return DEFAULT_SETTINGS;
  try {
    const raw = localStorage.getItem("miraje-settings");
    return raw ? { ...DEFAULT_SETTINGS, ...JSON.parse(raw) } : DEFAULT_SETTINGS;
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function saveSettings(s: MirajeSettings) {
  localStorage.setItem("miraje-settings", JSON.stringify(s));
  window.dispatchEvent(new Event("miraje-theme-change"));
  void fetch("/api/settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(s),
  }).catch(() => {});
}
