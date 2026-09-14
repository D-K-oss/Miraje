"use client";

import { useEffect, useState } from "react";
import { useMiraje, loadSettings } from "@/lib/miraje/store";
import { NAV_ITEMS } from "./nav-config";
import { Zap } from "lucide-react";

export function StatusFooter() {
  const { view, togglePaletteOpen } = useMiraje();
  const [showFooter, setShowFooter] = useState(true);
  const [name, setName] = useState("");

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

  if (!showFooter) return null;

  const current = NAV_ITEMS.find((i) => i.id === view);
  const hour = new Date().getHours();
  const greeting = hour < 5 ? "Late night" : hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";

  return (
    <footer className="mt-auto shrink-0 border-t border-border bg-background/80 backdrop-blur supports-[backdrop-filter]:bg-background/60">
      <div className="flex items-center gap-3 px-4 h-8 text-[11px] text-muted-foreground">
        <span className="flex items-center gap-1.5">
          <span className="size-1.5 rounded-full bg-emerald-500 anim-pulse-soft" aria-hidden />
          Miraje online
        </span>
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
