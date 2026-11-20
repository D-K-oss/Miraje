"use client";

import { useEffect } from "react";
import { useMiraje, viewFromHash } from "@/lib/miraje/store";
import { Sidebar } from "@/components/miraje/sidebar";
import { TopBar } from "@/components/miraje/top-bar";
import { StatusFooter } from "@/components/miraje/status-footer";
import { CommandPalette } from "@/components/miraje/command-palette";
import { MobileNav } from "@/components/miraje/mobile-nav";

import { HomeView } from "@/components/miraje/views/home-view";
import ChatView from "@/components/miraje/views/chat-view";
import ResearchView from "@/components/miraje/views/research-view";
import CompareView from "@/components/miraje/views/compare-view";
import BrainView from "@/components/miraje/views/brain-view";
import SkillsView from "@/components/miraje/views/skills-view";
import CookbookView from "@/components/miraje/views/cookbook-view";
import { PromptsView } from "@/components/miraje/views/prompts-view";
import DocumentsView from "@/components/miraje/views/documents-view";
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
  compare: CompareView,
  brain: BrainView,
  skills: SkillsView,
  cookbook: CookbookView,
  prompts: PromptsView,
  documents: DocumentsView,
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
