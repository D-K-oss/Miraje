"use client";

import Image from "next/image";
import { useEffect } from "react";
import { PanelLeftClose, PanelLeftOpen, Command } from "lucide-react";
import { NAV_ITEMS, GROUP_LABELS, type NavItem } from "./nav-config";
import { loadSettings, useMiraje } from "@/lib/miraje/store";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";

const GROUP_ORDER: NavItem["group"][] = ["workspace", "ai", "life", "system"];

export function Sidebar() {
  const { view, setView, sidebarOpen, toggleSidebar, setSidebar, setPaletteOpen, focusMode } = useMiraje();
  const collapsed = !sidebarOpen || focusMode;

  // Compact sidebar preference: start icon-only until the user expands it.
  useEffect(() => {
    if (loadSettings().compactSidebar) setSidebar(false);
  }, [setSidebar]);

  return (
    <TooltipProvider delayDuration={300}>
      <aside
        data-testid="miraje-sidebar"
        className={cn(
          "h-full shrink-0 flex flex-col border-r border-sidebar-border bg-sidebar transition-[width] duration-300 ease-in-out",
          collapsed ? "w-[68px]" : "w-60"
        )}
      >
        {/* Brand */}
        <div className={cn("flex items-center gap-3 px-4 h-16 shrink-0", collapsed && "justify-center px-0")}>
          <button
            onClick={() => setView("home")}
            className="flex items-center gap-3 rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring"
            aria-label="Miraje home"
          >
            <span className="relative block w-9 h-9 rounded-[8px] border border-border bg-card overflow-hidden shrink-0">
              <Image src="/miraje-logo.png" alt="Miraje logo" fill sizes="36px" className="object-cover" priority />
            </span>
            {!collapsed && (
              <span className="flex flex-col items-start leading-none">
                <span className="text-[15px] font-semibold tracking-tight">Miraje</span>
                <span className="text-[10px] text-muted-foreground tracking-wide uppercase mt-0.5">
                  AI Workspace
                </span>
              </span>
            )}
          </button>
          {!collapsed && (
            <div className="ml-auto">
              <Button
                variant="ghost"
                size="icon"
                onClick={toggleSidebar}
                aria-label="Collapse sidebar"
                className="text-muted-foreground hover:text-foreground"
              >
                <PanelLeftClose className="size-4" />
              </Button>
            </div>
          )}
        </div>

        {collapsed && (
          <div className="flex justify-center pb-2 shrink-0">
            <Button variant="ghost" size="icon" onClick={toggleSidebar} aria-label="Expand sidebar">
              <PanelLeftOpen className="size-4 text-muted-foreground" />
            </Button>
          </div>
        )}

        {/* Command palette trigger */}
        <div className={cn("px-3 pb-3 shrink-0", collapsed && "px-2")}>
          <button
            onClick={() => setPaletteOpen(true)}
            aria-label="Open command palette"
            className={cn(
              "w-full flex items-center gap-2 rounded-lg border border-border bg-card px-2.5 h-8 text-xs text-muted-foreground hover:bg-accent hover:text-foreground transition-colors",
              collapsed && "justify-center px-0"
            )}
          >
            <Command className="size-3.5" />
            {!collapsed && (
              <>
                <span>Search…</span>
                <kbd className="ml-auto font-sans text-[10px] border border-border rounded px-1 py-px bg-secondary">
                  ⌘K
                </kbd>
              </>
            )}
          </button>
        </div>

        {/* Nav */}
        <nav className="flex-1 overflow-y-auto px-3 pb-4 space-y-4" aria-label="Main navigation">
          {GROUP_ORDER.map((group) => {
            const items = NAV_ITEMS.filter((i) => i.group === group);
            if (!items.length) return null;
            return (
              <div key={group}>
                {!collapsed && (
                  <div className="px-2 pb-1.5 text-[10px] font-medium uppercase tracking-widest text-muted-foreground/70">
                    {GROUP_LABELS[group]}
                  </div>
                )}
                {collapsed && group !== "workspace" && <div className="mx-2 mb-2 border-t border-border/60" />}
                <ul className="space-y-0.5">
                  {items.map((item) => {
                    const Icon = item.icon;
                    const active = view === item.id;
                    return (
                      <li key={item.id}>
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <button
                              onClick={() => setView(item.id)}
                              aria-current={active ? "page" : undefined}
                              className={cn(
                                "w-full flex items-center gap-2.5 rounded-lg px-2.5 h-8 text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                                collapsed && "justify-center px-0",
                                active
                                  ? "bg-accent text-accent-foreground font-medium"
                                  : "text-muted-foreground hover:text-foreground hover:bg-accent/60"
                              )}
                            >
                              <Icon
                                className={cn("size-4 shrink-0", active && "text-primary")}
                                aria-hidden
                              />
                              {!collapsed && <span className="truncate">{item.label}</span>}
                            </button>
                          </TooltipTrigger>
                          {collapsed && (
                            <TooltipContent side="right" className="text-xs">
                              {item.label}
                            </TooltipContent>
                          )}
                        </Tooltip>
                      </li>
                    );
                  })}
                </ul>
              </div>
            );
          })}
        </nav>

        {/* Footer version */}
        <div className={cn("shrink-0 border-t border-sidebar-border px-4 py-3", collapsed && "px-0")}>
          <div className={cn("flex items-center text-[11px] text-muted-foreground", collapsed && "justify-center")}>
            {collapsed ? (
              <span aria-hidden>·</span>
            ) : (
              <span>
                Miraje <span className="text-primary">v2.0</span> · self-hosted
              </span>
            )}
          </div>
        </div>
      </aside>
    </TooltipProvider>
  );
}
