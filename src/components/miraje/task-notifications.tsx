"use client";

/**
 * Miraje — bottom-right task notifications.
 *
 * Shows a live queue pill while an agent task is working (plus how many are
 * waiting), and a notification card whenever a background task completes or
 * fails — wherever the user is in the app. Clicking a card jumps to its chat.
 */

import { useEffect, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, ListOrdered, Loader2, MessageSquare, X } from "lucide-react";
import { useChatStream, type ChatLiveState } from "@/lib/miraje/chat-stream";
import { loadSettings, useMiraje } from "@/lib/miraje/store";
import { cn } from "@/lib/utils";

function QueuePill() {
  const live: Record<string, ChatLiveState> = useChatStream((s) => s.live);
  const running = Object.values(live).find((l) => l.running);
  const queued = Object.values(live).filter((l) => l.queued);

  if (!running && queued.length === 0) return null;

  return (
    <button
      type="button"
      onClick={() => running && useMiraje.getState().openChat(running.sessionId)}
      className="pointer-events-auto flex w-full max-w-sm items-center gap-2.5 rounded-xl border border-border bg-card/95 px-3.5 py-2.5 text-left shadow-lg backdrop-blur transition-colors hover:border-primary/40"
      aria-label="Task queue status"
    >
      <Loader2 className="size-4 shrink-0 animate-spin text-primary" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] font-medium">
          {running ? `Working: ${running.sessionTitle}` : "Preparing task…"}
        </span>
        <span className="block text-[11px] text-muted-foreground">
          {running
            ? running.tools.length > 0
              ? `${running.tools.length} steps so far`
              : (running.phase ?? "thinking")
            : "starting"}
          {queued.length > 0 && ` · ${queued.length} queued`}
        </span>
      </span>
      {queued.length > 0 && (
        <span className="flex shrink-0 items-center gap-1 rounded-full border border-border bg-secondary/60 px-2 py-0.5 text-[11px] text-muted-foreground">
          <ListOrdered className="size-3" />
          {queued.length + 1}
        </span>
      )}
    </button>
  );
}

function NotificationCard({
  id,
  sessionId,
  sessionTitle,
  kind,
  preview,
  onDismiss,
}: {
  id: string;
  sessionId: string;
  sessionTitle: string;
  kind: "done" | "error";
  preview: string;
  onDismiss: () => void;
}) {
  const [leaving, setLeaving] = useState(false);
  const timers = useRef<{ fade?: number; remove?: number }>({});

  const dismiss = () => {
    if (leaving) return;
    setLeaving(true);
    timers.current.fade = window.setTimeout(onDismiss, 250);
  };

  // Auto-dismiss after 9s (fade out first).
  useEffect(() => {
    timers.current.remove = window.setTimeout(dismiss, 9000);
    return () => {
      if (timers.current.fade) window.clearTimeout(timers.current.fade);
      if (timers.current.remove) window.clearTimeout(timers.current.remove);
    };
  }, [id]);

  const open = () => {
    dismiss();
    useMiraje.getState().openChat(sessionId);
  };

  return (
    <div
      role="status"
      className={cn(
        "pointer-events-auto flex w-full max-w-sm items-start gap-3 rounded-xl border bg-card/95 px-3.5 py-3 shadow-lg backdrop-blur transition-all duration-300",
        kind === "error" ? "border-destructive/40" : "border-border",
        leaving ? "translate-x-4 opacity-0" : "translate-x-0 opacity-100"
      )}
    >
      {kind === "done" ? (
        <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-500" />
      ) : (
        <AlertTriangle className="mt-0.5 size-4 shrink-0 text-destructive" />
      )}
      <button type="button" onClick={open} className="min-w-0 flex-1 text-left">
        <span className="block truncate text-[13px] font-medium">
          {kind === "done" ? "Task complete" : "Task failed"}
          <span className="text-muted-foreground"> · {sessionTitle}</span>
        </span>
        {preview && (
          <span className="mt-0.5 line-clamp-2 block text-[11px] leading-snug text-muted-foreground">
            {preview}
          </span>
        )}
      </button>
      <div className="flex shrink-0 items-center gap-0.5">
        <button
          type="button"
          onClick={open}
          aria-label="Open the conversation"
          title="Open the conversation"
          className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <MessageSquare className="size-3.5" />
        </button>
        <button
          type="button"
          onClick={dismiss}
          aria-label="Dismiss notification"
          className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <X className="size-3.5" />
        </button>
      </div>
    </div>
  );
}

export function TaskNotifications() {
  const notifications = useChatStream((s) => s.notifications);
  const dismissNotification = useChatStream((s) => s.dismissNotification);
  const [enabled, setEnabled] = useState(true);

  useEffect(() => {
    const sync = () => setEnabled(loadSettings().taskNotifications);
    sync();
    window.addEventListener("miraje-theme-change", sync);
    return () => window.removeEventListener("miraje-theme-change", sync);
  }, []);

  return (
    <div
      aria-label="Task notifications"
      className="pointer-events-none fixed bottom-4 right-4 z-50 flex w-[calc(100vw-2rem)] max-w-sm flex-col gap-2 pb-[env(safe-area-inset-bottom)] sm:bottom-6 sm:right-6"
    >
      <QueuePill />
      {enabled &&
        notifications.map((n) => (
          <NotificationCard
            key={n.id}
            id={n.id}
            sessionId={n.sessionId}
            sessionTitle={n.sessionTitle}
            kind={n.kind}
            preview={n.preview}
            onDismiss={() => dismissNotification(n.id)}
          />
        ))}
    </div>
  );
}
