"use client";

import { useEffect } from "react";
import { useMiraje } from "@/lib/miraje/store";
import { NAV_ITEMS, GROUP_LABELS, type NavItem } from "./nav-config";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";

const GROUP_ORDER: NavItem["group"][] = ["workspace", "ai", "life", "system"];

export function MobileNav() {
  const { view, setView, mobileNavOpen, setMobileNavOpen } = useMiraje();

  // Close whenever the active view changes.
  useEffect(() => {
    if (mobileNavOpen) setMobileNavOpen(false);
  }, [view]);

  return (
    <Sheet open={mobileNavOpen} onOpenChange={setMobileNavOpen}>
      <SheetContent side="left" className="p-0 w-64 bg-sidebar" aria-describedby={undefined}>
        <SheetTitle className="sr-only">Navigation</SheetTitle>
        <div className="flex items-center gap-3 px-4 h-14 border-b border-sidebar-border">
          <span className="relative block w-8 h-8 rounded-[7px] border border-border bg-card overflow-hidden">
            <img src="/miraje-logo.png" alt="Miraje logo" className="object-cover w-full h-full" />
          </span>
          <span className="font-semibold tracking-tight">Miraje</span>
        </div>
        <nav className="p-3 space-y-4 overflow-y-auto h-[calc(100%-3.5rem)]" aria-label="Mobile navigation">
          {GROUP_ORDER.map((group) => {
            const items = NAV_ITEMS.filter((i) => i.group === group);
            if (!items.length) return null;
            return (
              <div key={group}>
                <div className="px-2 pb-1.5 text-[10px] font-medium uppercase tracking-widest text-muted-foreground/70">
                  {GROUP_LABELS[group]}
                </div>
                <ul className="space-y-0.5">
                  {items.map((item) => {
                    const Icon = item.icon;
                    const active = view === item.id;
                    return (
                      <li key={item.id}>
                        <button
                          onClick={() => setView(item.id)}
                          className={cn(
                            "w-full flex items-center gap-2.5 rounded-lg px-2.5 h-9 text-sm transition-colors",
                            active
                              ? "bg-accent text-accent-foreground font-medium"
                              : "text-muted-foreground hover:text-foreground hover:bg-accent/60"
                          )}
                        >
                          <Icon className={cn("size-4", active && "text-primary")} aria-hidden />
                          {item.label}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            );
          })}
        </nav>
      </SheetContent>
    </Sheet>
  );
}
