"use client";

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import {
  Copy,
  Download,
  Heart,
  Image as ImageIcon,
  Loader2,
  Sparkles,
  Trash2,
} from "lucide-react";
import { apiGet, apiSend } from "@/lib/miraje/api";
import type { GalleryImageItem } from "@/lib/miraje/types";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

const SIZES: { value: string; label: string }[] = [
  { value: "1024x1024", label: "Square · 1024×1024" },
  { value: "1344x768", label: "Landscape · 1344×768" },
  { value: "768x1344", label: "Portrait · 768×1344" },
  { value: "1440x720", label: "Wide · 1440×720" },
  { value: "720x1440", label: "Tall · 720×1440" },
];

function aspectOf(size: string): string {
  const m = size.match(/^(\d+)x(\d+)$/);
  return m ? `${m[1]} / ${m[2]}` : "1 / 1";
}

export default function GalleryView() {
  const [items, setItems] = useState<GalleryImageItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [prompt, setPrompt] = useState("");
  const [size, setSize] = useState("1024x1024");
  const [generating, setGenerating] = useState(false);
  const [favOnly, setFavOnly] = useState(false);
  const [lightbox, setLightbox] = useState<GalleryImageItem | null>(null);

  const load = useCallback(async () => {
    try {
      setItems(await apiGet<GalleryImageItem[]>("/api/gallery"));
    } catch {
      toast.error("Could not load gallery");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const generate = async () => {
    const p = prompt.trim();
    if (!p) {
      toast.error("Describe the image you want");
      return;
    }
    setGenerating(true);
    try {
      const created = await apiSend<GalleryImageItem>("/api/gallery", "POST", { prompt: p, size });
      setItems((prev) => [created, ...prev]);
      setPrompt("");
      toast.success("Image ready");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Image generation failed");
    } finally {
      setGenerating(false);
    }
  };

  const toggleFavorite = async (item: GalleryImageItem) => {
    try {
      const updated = await apiSend<GalleryImageItem>(`/api/gallery/${item.id}`, "PATCH", {
        favorite: !item.favorite,
      });
      setItems((prev) => prev.map((it) => (it.id === updated.id ? updated : it)));
      setLightbox((lb) => (lb && lb.id === updated.id ? updated : lb));
    } catch {
      toast.error("Could not update favorite");
    }
  };

  const remove = async (item: GalleryImageItem) => {
    if (!window.confirm("Delete this image permanently?")) return;
    try {
      await apiSend(`/api/gallery/${item.id}`, "DELETE");
      setItems((prev) => prev.filter((it) => it.id !== item.id));
      setLightbox((lb) => (lb && lb.id === item.id ? null : lb));
      toast.success("Image deleted");
    } catch {
      toast.error("Delete failed");
    }
  };

  const copyPrompt = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success("Prompt copied");
    } catch {
      toast.error("Copy failed");
    }
  };

  const visible = favOnly ? items.filter((i) => i.favorite) : items;

  return (
    <div className="h-full flex flex-col">
      {/* Composer */}
      <div className="border-b border-border/60 px-5 py-4">
        <div className="mx-auto max-w-3xl">
          <div className="flex items-center justify-between">
            <h1 className="text-sm font-medium">Gallery</h1>
            <Button
              variant={favOnly ? "default" : "outline"}
              size="icon"
              className="size-8"
              aria-label={favOnly ? "Show all images" : "Show favorites only"}
              onClick={() => setFavOnly((v) => !v)}
            >
              <Heart className={favOnly ? "size-4 fill-current" : "size-4"} aria-hidden />
            </Button>
          </div>
          <div className="mt-3 rounded-xl border border-border bg-card p-3">
            <Textarea
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="Describe an image… e.g. A tiny lighthouse in a sea of clouds, warm dawn light"
              aria-label="Image prompt"
              className="min-h-16 resize-none border-0 bg-transparent p-1 text-sm shadow-none focus-visible:ring-0"
            />
            <div className="mt-2 flex items-center justify-between gap-2 border-t border-border/60 pt-2">
              <Select value={size} onValueChange={setSize}>
                <SelectTrigger className="h-8 w-[180px] rounded-lg text-xs" aria-label="Image size">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {SIZES.map((s) => (
                    <SelectItem key={s.value} value={s.value} className="text-xs">
                      {s.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button size="sm" disabled={generating || !prompt.trim()} onClick={() => void generate()}>
                {generating ? (
                  <Loader2 className="size-4 animate-spin" aria-hidden />
                ) : (
                  <Sparkles className="size-4" aria-hidden />
                )}
                {generating ? "Dreaming…" : "Generate"}
              </Button>
            </div>
          </div>
        </div>
      </div>

      {/* Masonry grid */}
      <div className="flex-1 overflow-y-auto p-5">
        {loading ? (
          <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-4">
            {[0, 1, 2, 3, 4, 5].map((i) => (
              <div key={i} className="aspect-square animate-pulse rounded-xl bg-accent/40" />
            ))}
          </div>
        ) : visible.length === 0 && !generating ? (
          <div className="flex h-full min-h-64 flex-col items-center justify-center gap-3 text-center">
            <ImageIcon className="size-10 text-muted-foreground/30" aria-hidden />
            <p className="text-sm text-muted-foreground">
              {favOnly ? "No favorites yet — tap the heart on an image." : "Nothing here yet — dream something up above."}
            </p>
          </div>
        ) : (
          <div className="columns-2 gap-3 md:columns-3 xl:columns-4">
            {generating && (
              <div className="mb-3 flex aspect-square break-inside-avoid flex-col items-center justify-center gap-3 rounded-xl border border-border bg-card">
                <Loader2 className="size-5 animate-spin text-primary" aria-hidden />
                <p className="px-4 text-xs text-muted-foreground anim-pulse-soft">Dreaming up pixels…</p>
              </div>
            )}
            {visible.map((item) => (
              <div
                key={item.id}
                className="group relative mb-3 break-inside-avoid overflow-hidden rounded-xl border border-border bg-card"
              >
                <img
                  src={`/api/gallery/${item.id}`}
                  alt={item.prompt}
                  loading="lazy"
                  style={{ aspectRatio: aspectOf(item.size) }}
                  className="w-full cursor-pointer object-cover transition-transform duration-300 group-hover:scale-[1.02]"
                  onClick={() => setLightbox(item)}
                />
                <div className="pointer-events-none absolute inset-0 flex items-end bg-gradient-to-t from-black/70 via-black/10 to-transparent opacity-0 transition-opacity duration-200 group-hover:pointer-events-auto group-hover:opacity-100">
                  <div className="flex w-full items-center justify-between gap-2 p-2.5">
                    <p className="min-w-0 flex-1 truncate text-xs text-white/90">{item.prompt}</p>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        variant="ghost"
                        size="icon"
                        className="size-7 text-white/80 hover:bg-white/15 hover:text-white"
                        aria-label={item.favorite ? "Remove from favorites" : "Add to favorites"}
                        onClick={() => void toggleFavorite(item)}
                      >
                        <Heart className={item.favorite ? "size-3.5 fill-red-400 text-red-400" : "size-3.5"} aria-hidden />
                      </Button>
                      <a
                        href={`/api/gallery/${item.id}`}
                        download={`miraje-${item.id}.png`}
                        aria-label="Download image"
                        className="inline-flex size-7 items-center justify-center rounded-md text-white/80 transition-colors hover:bg-white/15 hover:text-white"
                      >
                        <Download className="size-3.5" aria-hidden />
                      </a>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="size-7 text-white/80 hover:bg-white/15 hover:text-white"
                        aria-label="Copy prompt"
                        onClick={() => void copyPrompt(item.prompt)}
                      >
                        <Copy className="size-3.5" aria-hidden />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="size-7 text-white/80 hover:bg-white/15 hover:text-white"
                        aria-label="Delete image"
                        onClick={() => void remove(item)}
                      >
                        <Trash2 className="size-3.5" aria-hidden />
                      </Button>
                    </div>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Lightbox */}
      <Dialog open={lightbox !== null} onOpenChange={(open) => !open && setLightbox(null)}>
        <DialogContent className="max-w-3xl p-4">
          <DialogHeader className="sr-only">
            <DialogTitle>Image</DialogTitle>
            <DialogDescription>Generated image details</DialogDescription>
          </DialogHeader>
          {lightbox && (
            <div className="space-y-3">
              <img
                src={`/api/gallery/${lightbox.id}`}
                alt={lightbox.prompt}
                className="max-h-[65vh] w-full rounded-lg border border-border object-contain"
              />
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm leading-snug">{lightbox.prompt}</p>
                  <p className="mt-1 text-xs text-muted-foreground">{lightbox.size}</p>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-8"
                    aria-label={lightbox.favorite ? "Remove from favorites" : "Add to favorites"}
                    onClick={() => void toggleFavorite(lightbox)}
                  >
                    <Heart className={lightbox.favorite ? "size-4 fill-red-400 text-red-400" : "size-4"} aria-hidden />
                  </Button>
                  <a
                    href={`/api/gallery/${lightbox.id}`}
                    download={`miraje-${lightbox.id}.png`}
                    aria-label="Download image"
                    className="inline-flex size-8 items-center justify-center rounded-md transition-colors hover:bg-accent hover:text-accent-foreground"
                  >
                    <Download className="size-4" aria-hidden />
                  </a>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-8"
                    aria-label="Copy prompt"
                    onClick={() => void copyPrompt(lightbox.prompt)}
                  >
                    <Copy className="size-4" aria-hidden />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-8 text-muted-foreground hover:text-red-500"
                    aria-label="Delete image"
                    onClick={() => void remove(lightbox)}
                  >
                    <Trash2 className="size-4" aria-hidden />
                  </Button>
                </div>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
