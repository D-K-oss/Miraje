"use client";

import { useEffect, useMemo, useState } from "react";
import { apiGet, apiSend } from "@/lib/miraje/api";
import type { EventItem } from "@/lib/miraje/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ChevronLeft, ChevronRight, Plus, Trash2, CalendarDays } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

const EVENT_COLORS: Record<string, string> = {
  default: "bg-primary/15 text-primary border-primary/30",
  amber: "bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/30",
  emerald: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30",
  rose: "bg-rose-500/15 text-rose-600 dark:text-rose-400 border-rose-500/30",
  violet: "bg-violet-500/15 text-violet-600 dark:text-violet-400 border-violet-500/30",
};

function isoDate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function CalendarView() {
  const [events, setEvents] = useState<EventItem[]>([]);
  const [cursor, setCursor] = useState(() => new Date());
  const [selected, setSelected] = useState<string>(() => isoDate(new Date()));
  const [editing, setEditing] = useState<Partial<EventItem> | null>(null);
  const [saving, setSaving] = useState(false);

  const load = async () => {
    try {
      setEvents(await apiGet<EventItem[]>("api/events"));
    } catch {
      toast.error("Could not load events");
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const grid = useMemo(() => {
    const first = new Date(cursor.getFullYear(), cursor.getMonth(), 1);
    const startOffset = (first.getDay() + 6) % 7; // Monday-first
    const days: { date: Date; inMonth: boolean }[] = [];
    for (let i = 0; i < 42; i++) {
      const d = new Date(cursor.getFullYear(), cursor.getMonth(), 1 - startOffset + i);
      days.push({ date: d, inMonth: d.getMonth() === cursor.getMonth() });
    }
    return days;
  }, [cursor]);

  const byDate = useMemo(() => {
    const map: Record<string, EventItem[]> = {};
    for (const e of events) {
      (map[e.date] ??= []).push(e);
    }
    return map;
  }, [events]);

  const save = async () => {
    if (!editing?.title?.trim() || !editing?.date) {
      toast.error("Title and date are required");
      return;
    }
    setSaving(true);
    try {
      if (editing.id) {
        await apiSend(`api/events/${editing.id}`, "PATCH", editing);
      } else {
        await apiSend("api/events", "POST", editing);
      }
      setEditing(null);
      await load();
      toast.success("Event saved");
    } catch {
      toast.error("Save failed");
    } finally {
      setSaving(false);
    }
  };

  const remove = async (id: string) => {
    try {
      await apiSend(`api/events/${id}`, "DELETE");
      setEvents((p) => p.filter((e) => e.id !== id));
      setEditing(null);
      toast.success("Event deleted");
    } catch {
      toast.error("Delete failed");
    }
  };

  const todayIso = isoDate(new Date());
  const monthLabel = cursor.toLocaleDateString(undefined, { month: "long", year: "numeric" });
  const selectedEvents = byDate[selected] ?? [];

  return (
    <div className="h-full overflow-y-auto" data-testid="calendar-view">
      <div className="max-w-6xl mx-auto p-6 md:p-8">
        <div className="grid lg:grid-cols-[1fr_300px] gap-6">
          {/* Month grid */}
          <section aria-label="Month calendar">
            <header className="flex items-center gap-3 mb-4">
              <h1 className="text-xl font-semibold tracking-tight min-w-44">{monthLabel}</h1>
              <div className="flex gap-1">
                <Button variant="ghost" size="icon" className="size-8" onClick={() => setCursor(new Date(cursor.getFullYear(), cursor.getMonth() - 1, 1))} aria-label="Previous month">
                  <ChevronLeft className="size-4" />
                </Button>
                <Button variant="ghost" size="icon" className="size-8" onClick={() => setCursor(new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1))} aria-label="Next month">
                  <ChevronRight className="size-4" />
                </Button>
                <Button variant="ghost" size="sm" className="h-8 text-xs" onClick={() => { setCursor(new Date()); setSelected(todayIso); }} aria-label="Go to today">
                  Today
                </Button>
              </div>
              <Button size="sm" className="ml-auto gap-1.5 rounded-full" onClick={() => setEditing({ date: selected, color: "default" })}>
                <Plus className="size-3.5" /> Event
              </Button>
            </header>

            <div className="grid grid-cols-7 gap-1.5">
              {WEEKDAYS.map((d) => (
                <div key={d} className="text-center text-[10px] uppercase tracking-widest text-muted-foreground/70 pb-1">
                  {d}
                </div>
              ))}
              {grid.map(({ date, inMonth }, i) => {
                const iso = isoDate(date);
                const dayEvents = byDate[iso] ?? [];
                const isToday = iso === todayIso;
                const isSelected = iso === selected;
                return (
                  <button
                    key={i}
                    onClick={() => setSelected(iso)}
                    onDoubleClick={() => setEditing({ date: iso, color: "default" })}
                    className={cn(
                      "min-h-16 md:min-h-20 rounded-lg border p-1.5 text-left align-top transition-colors focus-visible:ring-2 focus-visible:ring-ring outline-none",
                      inMonth ? "bg-card border-border hover:bg-accent/50" : "bg-transparent border-transparent opacity-40",
                      isSelected && "ring-2 ring-primary/60 border-primary/40"
                    )}
                    aria-label={`${date.toDateString()}, ${dayEvents.length} events`}
                  >
                    <span
                      className={cn(
                        "text-xs tabular-nums inline-flex items-center justify-center size-5 rounded-full",
                        isToday && "bg-primary text-primary-foreground font-semibold"
                      )}
                    >
                      {date.getDate()}
                    </span>
                    <div className="mt-0.5 space-y-0.5">
                      {dayEvents.slice(0, 2).map((e) => (
                        <div
                          key={e.id}
                          className={cn("text-[9.5px] leading-tight truncate rounded border px-1 py-px", EVENT_COLORS[e.color] ?? EVENT_COLORS.default)}
                        >
                          {e.time ? `${e.time} ` : ""}{e.title}
                        </div>
                      ))}
                      {dayEvents.length > 2 && (
                        <div className="text-[9px] text-muted-foreground">+{dayEvents.length - 2} more</div>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          </section>

          {/* Day detail */}
          <aside aria-label="Selected day" className="rounded-xl border border-border bg-card p-4 h-fit">
            <div className="flex items-center gap-2 mb-3">
              <CalendarDays className="size-4 text-primary" aria-hidden />
              <h2 className="text-sm font-semibold">
                {new Date(selected + "T00:00:00").toLocaleDateString(undefined, {
                  weekday: "long",
                  month: "short",
                  day: "numeric",
                })}
              </h2>
            </div>
            <ul className="space-y-2">
              {selectedEvents.map((e) => (
                <li key={e.id}>
                  <button
                    onClick={() => setEditing(e)}
                    className={cn(
                      "w-full text-left rounded-lg border px-3 py-2 hover:bg-accent/50 transition-colors",
                      EVENT_COLORS[e.color] ?? EVENT_COLORS.default
                    )}
                  >
                    <div className="text-sm font-medium truncate">{e.title}</div>
                    <div className="text-[11px] opacity-80">
                      {e.time || "all-day"}{e.location ? ` · ${e.location}` : ""}
                    </div>
                  </button>
                </li>
              ))}
              {selectedEvents.length === 0 && (
                <li className="text-xs text-muted-foreground py-3">No events. Double-click a day or press “Event”.</li>
              )}
            </ul>
            <Button variant="outline" size="sm" className="w-full mt-3 rounded-lg text-xs" onClick={() => setEditing({ date: selected, color: "default" })}>
              <Plus className="size-3.5 mr-1" /> Add on this day
            </Button>
          </aside>
        </div>
      </div>

      {/* Event editor */}
      <Dialog open={editing !== null} onOpenChange={(open) => !open && setEditing(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{editing?.id ? "Edit event" : "New event"}</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <Input
              placeholder="Title"
              value={editing?.title ?? ""}
              onChange={(e) => setEditing((p) => ({ ...p, title: e.target.value }))}
              aria-label="Event title"
            />
            <div className="grid grid-cols-2 gap-2">
              <Input
                type="date"
                value={editing?.date ?? ""}
                onChange={(e) => setEditing((p) => ({ ...p, date: e.target.value }))}
                aria-label="Event date"
              />
              <Input
                type="time"
                value={editing?.time ?? ""}
                onChange={(e) => setEditing((p) => ({ ...p, time: e.target.value }))}
                aria-label="Event time"
              />
            </div>
            <Input
              placeholder="Location (optional)"
              value={editing?.location ?? ""}
              onChange={(e) => setEditing((p) => ({ ...p, location: e.target.value }))}
              aria-label="Event location"
            />
            <Textarea
              placeholder="Notes (optional)"
              rows={2}
              value={editing?.notes ?? ""}
              onChange={(e) => setEditing((p) => ({ ...p, notes: e.target.value }))}
              aria-label="Event notes"
            />
            <div className="flex gap-1.5" role="radiogroup" aria-label="Event color">
              {Object.entries(EVENT_COLORS).map(([key, cls]) => (
                <button
                  key={key}
                  onClick={() => setEditing((p) => ({ ...p, color: key }))}
                  className={cn("size-6 rounded-full border", cls, editing?.color === key && "ring-2 ring-ring")}
                  aria-label={`Color ${key}`}
                  aria-pressed={editing?.color === key}
                />
              ))}
            </div>
          </div>
          <DialogFooter className="flex sm:justify-between">
            {editing?.id ? (
              <Button variant="ghost" size="sm" className="text-destructive hover:text-destructive gap-1.5" onClick={() => void remove(editing.id!)}>
                <Trash2 className="size-3.5" /> Delete
              </Button>
            ) : (
              <span />
            )}
            <div className="flex gap-2">
              <Button variant="ghost" size="sm" onClick={() => setEditing(null)}>Cancel</Button>
              <Button size="sm" onClick={() => void save()} disabled={saving}>
                {saving ? "Saving…" : "Save"}
              </Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
