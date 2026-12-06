"use client";

import { useEffect } from "react";
import { useMiraje, viewFromHash } from "@/lib/miraje/store";
import { syncRemoteRuns } from "@/lib/miraje/chat-stream";
import { Sidebar } from "@/components/miraje/sidebar";
import { TopBar } from "@/components/miraje/top-bar";
import { StatusFooter } from "@/components/miraje/status-footer";
import { CommandPalette } from "@/components/miraje/command-palette";
import { MobileNav } from "@/components/miraje/mobile-nav";

import { HomeView } from "@/components/miraje/views/home-view";
import ChatView from "@/components/miraje/views/chat-view";
import ResearchView from "@/components/miraje/views/research-view";
import { ExploreView } from "@/components/miraje/views/explore-view";
import { BrowserView } from "@/components/miraje/views/browser-view";
import BrainView from "@/components/miraje/views/brain-view";
import SkillsView from "@/components/miraje/views/skills-view";
import CookbookView from "@/components/miraje/views/cookbook-view";
import { PromptsView } from "@/components/miraje/views/prompts-view";
import GithubView from "@/components/miraje/views/github-view";
import NotesView from "@/components/miraje/views/notes-view";
import TasksView from "@/components/miraje/views/tasks-view";
import { CalendarView } from "@/components/miraje/views/calendar-view";
import MailView from "@/components/miraje/views/mail-view";
import GalleryView from "@/components/miraje/views/gallery-view";
import { SettingsView } from "@/components/miraje/views/settings-view";
import { TaskNotifications } from "@/components/miraje/task-notifications";

const VIEWS = {
  home: HomeView,
  chat: ChatView,
  research: ResearchView,
  explore: ExploreView,
  browser: BrowserView,
  brain: BrainView,
  skills: SkillsView,
  cookbook: CookbookView,
  prompts: PromptsView,
  github: GithubView,
  notes: NotesView,
  tasks: TasksView,
  calendar: CalendarView,
  mail: MailView,
  gallery: GalleryView,
  settings: SettingsView,
} as const;

export function MirajeApp() {
  const { view, focusMode } = useMiraje();
  const ActiveView = VIEWS[view];

  // Restore the last view from the URL hash and keep back/forward working.
  useEffect(() => {
    const sync = () => {
      const fromHash = viewFromHash();
      if (fromHash !== useMiraje.getState().view) useMiraje.setState({ view: fromHash });
    };
    sync();
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);

  // Usage tracking — every section visit is recorded so Home can adapt
  // (most-used sections surface first with their latest activity).
  useEffect(() => {
    void fetch("/api/usage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ view }),
    }).catch(() => {});
  }, [view]);

  // Re-attach to any server-side agent run this tab doesn't know about (a
  // page reload kills the SSE stream but NOT the task). The poller keeps
  // the run alive and its live to-do list visible — a workplace task must
  // survive the user reloading or switching sections.
  useEffect(() => {
    void syncRemoteRuns();
  }, []);

  // Focus mode hides the footer via settings; keep Escape as a quick exit.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && focusMode) useMiraje.getState().toggleFocusMode();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [focusMode]);

  return (
    <div className="h-screen flex flex-col bg-background text-foreground">
      <div className="flex-1 flex min-h-0">
        <div className="hidden lg:block h-full">
          <Sidebar />
        </div>
        <main id="main" className="flex-1 flex flex-col min-w-0 min-h-0">
          {!focusMode && <TopBar />}
          <div className="flex-1 min-h-0">
            <ActiveView />
          </div>
        </main>
      </div>
      {!focusMode && <StatusFooter />}
      <CommandPalette />
      <MobileNav />
      <TaskNotifications />
    </div>
  );
}
