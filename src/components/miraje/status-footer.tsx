"use client";

import { useEffect, useState } from "react";
import { useMiraje, loadSettings } from "@/lib/miraje/store";
import { useChatStream, type ChatLiveState } from "@/lib/miraje/chat-stream";
import { NAV_ITEMS } from "./nav-config";
import { Zap, Bot } from "lucide-react";

export function StatusFooter() {
  const { view, togglePaletteOpen } = useMiraje();
  const [showFooter, setShowFooter] = useState(true);
  const [name, setName] = useState("");
  const liveMap: Record<string, ChatLiveState> = useChatStream((st) => st.live);
  const [nowTick, setNowTick] = useState(0);

  useEffect(() => {
    const sync = () => {
      const s = loadSettings();
      setShowFooter(s.showFooter);
      setName(s.displayName);
    };
    sync();
    window.addEventListener("miraje-theme-change", sync);
    return () => window.removeEventListener("miraje-theme-change", sync);
  }, []);

  // The running-task pill ticks every second (elapsed time, live phase).
  const running = Object.values(liveMap).find((l) => l?.running || l?.queued);

  useEffect(() => {
    if (!running) return;
    const t = window.setInterval(() => setNowTick((n) => n + 1), 1000);
    return () => window.clearInterval(t);
  }, [running]);

  if (!showFooter) return null;

  const current = NAV_ITEMS.find((i) => i.id === view);
  const hour = new Date().getHours();
  const greeting = hour < 5 ? "Late night" : hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";

  // Global task indicator — the AI is working in the background while the
  // user is anywhere in the app (workplace requirement: switch freely).
  const elapsed = running ? Math.max(0, Math.floor((Date.now() - running.startedAt) / 1000)) : 0;
  const elapsedLabel = running
    ? elapsed >= 3600
      ? `${Math.floor(elapsed / 3600)}h ${Math.floor((elapsed % 3600) / 60)}m`
      : elapsed >= 60
        ? `${Math.floor(elapsed / 60)}m ${elapsed % 60}s`
        : `${elapsed}s`
    : "";
  void nowTick;

  return (
    <footer className="mt-auto shrink-0 border-t border-border bg-background/80 backdrop-blur supports-[backdrop-filter]:bg-background/60">
      <div className="flex items-center gap-3 px-4 h-8 text-[11px] text-muted-foreground">
        <span className="flex items-center gap-1.5">
          <span className="size-1.5 rounded-full bg-emerald-500 anim-pulse-soft" aria-hidden />
          Miraje online
        </span>
        {running && (
          <>
            <span className="text-border" aria-hidden>|</span>
            <button
              type="button"
              onClick={() => useMiraje.getState().openChat(running.sessionId)}
              className="flex min-w-0 items-center gap-1.5 rounded-md px-1.5 py-0.5 -my-0.5 hover:bg-accent hover:text-foreground transition-colors"
              title={`Open the conversation — ${running.sessionTitle}`}
            >
              <span className="relative flex size-2" aria-hidden>
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-primary opacity-60" />
                <span className="relative inline-flex size-2 rounded-full bg-primary" />
              </span>
              <span className="truncate max-w-[220px]">
                {running.queued
                  ? `Task queued — ${running.sessionTitle}`
                  : running.remote
                    ? `AI working in background — ${running.sessionTitle}`
                    : `AI working — ${running.sessionTitle}`}
              </span>
              {running.phase && !running.queued && (
                <span className="hidden md:inline text-muted-foreground/80">
                  · {running.statusDetail || running.phase}
                </span>
              )}
              <span className="tabular-nums text-muted-foreground/80">{elapsedLabel}</span>
              <Bot className="size-3 shrink-0" aria-hidden />
            </button>
          </>
        )}
        <span className="text-border" aria-hidden>|</span>
        <span className="truncate">
          {greeting}{name ? `, ${name}` : ""} · {current?.label ?? "Home"}
        </span>
        <span className="ml-auto hidden sm:flex items-center gap-3">
          <button onClick={togglePaletteOpen} className="flex items-center gap-1 hover:text-foreground transition-colors" aria-label="Open command palette">
            <Zap className="size-3" />
            <kbd className="font-sans text-[10px] border border-border rounded px-1 py-px bg-secondary">⌘K</kbd> anywhere
          </button>
          <span className="text-border" aria-hidden>|</span>
          <span>Local-first · your data stays yours</span>
        </span>
      </div>
    </footer>
  );
}
