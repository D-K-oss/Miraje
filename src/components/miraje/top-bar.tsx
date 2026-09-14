"use client";

import { Menu, Maximize2, Minimize2, Command } from "lucide-react";
import { useMiraje } from "@/lib/miraje/store";
import { NAV_ITEMS } from "./nav-config";
import { Button } from "@/components/ui/button";

export function TopBar() {
  const { view, setMobileNavOpen, focusMode, toggleFocusMode, setPaletteOpen } = useMiraje();
  const current = NAV_ITEMS.find((i) => i.id === view);

  return (
    <header className="shrink-0 h-12 flex items-center gap-2 px-3 md:px-5 border-b border-border bg-background/80 backdrop-blur supports-[backdrop-filter]:bg-background/60">
      {/* Mobile menu */}
      <Button
        variant="ghost"
        size="icon"
        className="lg:hidden size-8"
        onClick={() => setMobileNavOpen(true)}
        aria-label="Open navigation menu"
      >
        <Menu className="size-4" />
      </Button>

      <h1 className="text-sm font-medium truncate flex items-center gap-2">
        {current && <current.icon className="size-3.5 text-primary" aria-hidden />}
        {current?.label ?? "Miraje"}
        <span className="hidden md:inline text-xs text-muted-foreground font-normal">· {current?.hint}</span>
      </h1>

      <div className="ml-auto flex items-center gap-1">
        <Button
          variant="ghost"
          size="sm"
          className="h-8 gap-1.5 text-xs text-muted-foreground hidden md:inline-flex"
          onClick={() => setPaletteOpen(true)}
          aria-label="Open command palette"
        >
          <Command className="size-3" /> ⌘K
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="size-8"
          onClick={toggleFocusMode}
          aria-label={focusMode ? "Exit focus mode" : "Enter focus mode"}
          title={focusMode ? "Exit focus mode" : "Focus mode"}
        >
          {focusMode ? <Minimize2 className="size-4" /> : <Maximize2 className="size-4" />}
        </Button>
      </div>
    </header>
  );
}
