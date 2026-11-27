"use client";

import { useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  Download,
  FileArchive,
  FileAudio,
  FileCode2,
  FileText,
  FileVideo,
  Loader2,
} from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * Live download cards — shown in the chat while the agent downloads files.
 * Polls /api/downloads, renders one card per download with the page's social
 * image (or the image itself), a progress bar, speed and status.
 */

interface DownloadItem {
  id: string;
  url: string;
  host: string;
  filename: string;
  received: number;
  total: number;
  status: "running" | "done" | "error";
  via: "direct" | "yt-dlp";
  speed: number;
  startedAt: number;
  updatedAt: number;
  error?: string;
  sessionId?: string;
  hasPreview: boolean;
}

function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function speedLabel(bps: number): string {
  if (bps <= 0) return "";
  return `${humanSize(bps)}/s`;
}

function etaLabel(received: number, total: number, speed: number): string {
  if (total <= 0 || speed <= 0 || received >= total) return "";
  const secs = Math.round((total - received) / speed);
  if (secs < 60) return `${secs}s left`;
  const m = Math.floor(secs / 60);
  return `${m}m ${secs % 60}s left`;
}

function FileIcon({ name, className }: { name: string; className?: string }) {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  const Icon = /mp4|webm|mkv|mov|avi|m4v/.test(ext)
    ? FileVideo
    : /mp3|wav|ogg|flac|m4a|opus/.test(ext)
      ? FileAudio
      : /zip|rar|7z|tar|gz/.test(ext)
        ? FileArchive
        : /\.(js|ts|py|jsx|tsx|css|html|json|sh|go|rs|c|cpp|java|rb|php)$/.test(name)
          ? FileCode2
          : FileText;
  return <Icon className={className} aria-hidden />;
}

function DownloadCard({ item }: { item: DownloadItem }) {
  const pct = item.total > 0 ? Math.min(100, Math.round((item.received / item.total) * 100)) : 0;
  const indeterminate = item.status === "running" && item.total === 0;

  return (
    <div
      className="flex w-full max-w-md items-stretch gap-3 rounded-xl border border-border bg-card p-2.5 shadow-xs transition-colors"
      data-download-id={item.id}
      data-status={item.status}
    >
      {/* preview image or file-type icon */}
      <div className="relative size-16 shrink-0 overflow-hidden rounded-lg border border-border bg-secondary/40">
        {item.hasPreview ? (
          <img
            src={`/api/downloads/preview?id=${encodeURIComponent(item.id)}`}
            alt={`Preview of ${item.filename}`}
            className="size-full object-cover"
            loading="lazy"
          />
        ) : (
          <div className="flex size-full items-center justify-center">
            <FileIcon name={item.filename} className="size-6 text-muted-foreground" />
          </div>
        )}
        {item.status === "running" && (
          <span className="absolute bottom-1 right-1 flex size-5 items-center justify-center rounded-full bg-background/90 border border-border">
            <Loader2 className="size-3 animate-spin text-primary" />
          </span>
        )}
      </div>

      {/* body */}
      <div className="flex min-w-0 flex-1 flex-col justify-center gap-1.5">
        <div className="flex items-baseline gap-2">
          <p className="truncate text-sm font-medium">{item.filename}</p>
          {item.via === "yt-dlp" && (
            <span className="shrink-0 rounded-full bg-secondary px-1.5 py-0 text-[9px] font-medium text-muted-foreground">yt-dlp</span>
          )}
        </div>

        {item.status === "running" ? (
          <>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-secondary">
              {indeterminate ? (
                <div className="h-full w-1/3 animate-[download-indeterminate_1.6s_ease-in-out_infinite] rounded-full bg-primary" />
              ) : (
                <div
                  className="h-full rounded-full bg-primary transition-[width] duration-300"
                  style={{ width: `${pct}%` }}
                />
              )}
            </div>
            <p className="flex flex-wrap items-center gap-x-2 text-[11px] text-muted-foreground tabular-nums">
              <Download className="size-3 shrink-0" aria-hidden />
              <span>{item.host}</span>
              <span>
                {humanSize(item.received)}
                {item.total > 0 ? ` / ${humanSize(item.total)}` : ""}
              </span>
              {speedLabel(item.speed) && <span>{speedLabel(item.speed)}</span>}
              {etaLabel(item.received, item.total, item.speed) && (
                <span className="opacity-70">{etaLabel(item.received, item.total, item.speed)}</span>
              )}
            </p>
          </>
        ) : item.status === "done" ? (
          <p className="flex items-center gap-1.5 text-[11px] text-emerald-600 dark:text-emerald-500">
            <CheckCircle2 className="size-3.5 shrink-0" aria-hidden />
            Saved to Downloads · {humanSize(item.total > 0 ? item.total : item.received)}
            {item.speed > 0 && <span className="text-muted-foreground">· avg {speedLabel(item.speed)}</span>}
          </p>
        ) : (
          <p className="flex items-start gap-1.5 text-[11px] text-destructive">
            <AlertCircle className="size-3.5 shrink-0 mt-0.5" aria-hidden />
            <span className="line-clamp-2 break-words">{item.error || "Download failed"}</span>
          </p>
        )}
      </div>
    </div>
  );
}

export function DownloadCards({
  sessionId,
  active,
}: {
  /** the chat session the stream belongs to */
  sessionId: string | null;
  /** true while the session's run is live (queued counts as waiting) */
  active: boolean;
}) {
  const [items, setItems] = useState<DownloadItem[]>([]);
  const [hasRunning, setHasRunning] = useState(false);
  const timer = useRef<number | null>(null);

  useEffect(() => {
    let disposed = false;

    const poll = async () => {
      try {
        const res = await fetch("/api/downloads", { cache: "no-store" });
        if (res.ok) {
          const data = (await res.json()) as { downloads: DownloadItem[]; running: boolean };
          if (!disposed) {
            // Cards for THIS chat: its own downloads, plus any running ones
            // while the chat is live (the agent works one task at a time).
            // When idle, only this session's RECENT results stay visible.
            const now = Date.now();
            const relevant = data.downloads.filter((d) => {
              if (sessionId && d.sessionId === sessionId) return active || now - d.updatedAt < 10 * 60_000;
              return active && d.status === "running";
            });
            setItems(relevant.slice(0, 6));
            setHasRunning(data.running);
          }
        }
      } catch {
        /* polling is best-effort */
      }
    };

    // poll fast while something is running or the chat is live; slow otherwise
    const interval = hasRunning || active ? 900 : 5000;
    void poll();
    timer.current = window.setInterval(() => void poll(), interval);
    return () => {
      disposed = true;
      if (timer.current) window.clearInterval(timer.current);
    };
  }, [sessionId, active, hasRunning]);

  if (items.length === 0) return null;

  return (
    <div className="mt-2 flex flex-col gap-2" role="region" aria-label="File downloads">
      {items.map((item) => (
        <DownloadCard key={item.id} item={item} />
      ))}
    </div>
  );
}
