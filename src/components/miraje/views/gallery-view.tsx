"use client";

// Gallery — generate images with the local models installed through the
// Cookbook (stable-diffusion.cpp engine, fetched on demand). Full control
// over steps / resolution / guidance / sampler / seed, image-to-image from
// any gallery image, deletion, and "use in chat".

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  BookOpen,
  ChevronDown,
  Copy,
  Dice5,
  Download,
  Heart,
  Image as ImageIcon,
  Loader2,
  MessageCircle,
  Repeat2,
  Sparkles,
  Trash2,
  TriangleAlert,
  Wand2,
  X,
} from "lucide-react";
import { apiGet, apiSend } from "@/lib/miraje/api";
import { useMiraje } from "@/lib/miraje/store";
import type {
  AttachmentMeta,
  GalleryImageItem,
  GalleryJob,
  ImageEngineInfo,
} from "@/lib/miraje/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { Slider } from "@/components/ui/slider";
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
import { cn } from "@/lib/utils";

const SIZES: { value: string; label: string }[] = [
  { value: "512x512", label: "Square · 512×512" },
  { value: "768x768", label: "Square · 768×768" },
  { value: "1024x1024", label: "Square · 1024×1024" },
  { value: "768x512", label: "Landscape · 768×512" },
  { value: "512x768", label: "Portrait · 512×768" },
  { value: "1024x576", label: "Wide · 1024×576" },
  { value: "576x1024", label: "Tall · 576×1024" },
];

const SAMPLERS = ["euler_a", "euler", "heun", "dpm2", "dpm++2s_a", "dpm++2m", "dpm++2mv2", "ipndm", "lcm"];

function aspectOf(size: string): string {
  const m = size.match(/^(\d+)x(\d+)$/);
  return m ? `${m[1]} / ${m[2]}` : "1 / 1";
}

function errMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

export default function GalleryView() {
  const openChat = useMiraje((s) => s.openChat);
  const setView = useMiraje((s) => s.setView);

  const [items, setItems] = useState<GalleryImageItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [engine, setEngine] = useState<ImageEngineInfo | null>(null);
  const [job, setJob] = useState<GalleryJob | null>(null);
  const [showLogs, setShowLogs] = useState(false);

  /* form */
  const [prompt, setPrompt] = useState("");
  const [negative, setNegative] = useState("");
  const [modelFile, setModelFile] = useState("");
  const [size, setSize] = useState("512x512");
  const [steps, setSteps] = useState(20);
  const [cfg, setCfg] = useState(7);
  const [sampler, setSampler] = useState("euler_a");
  const [seed, setSeed] = useState("-1");
  const [strength, setStrength] = useState(0.75);
  const [guidance, setGuidance] = useState(3.5);
  const [sourceId, setSourceId] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [favOnly, setFavOnly] = useState(false);
  const [lightbox, setLightbox] = useState<GalleryImageItem | null>(null);

  const jobRef = useRef<GalleryJob | null>(null);
  useEffect(() => {
    jobRef.current = job;
  }, [job]);

  const imageModels = engine?.models ?? [];
  const selectedModel = imageModels.find((m) => m.file === modelFile) ?? null;
  const isFlux = selectedModel?.isFlux ?? false;
  const engineReady = engine?.binary.ready ?? false;

  /* ---- data loading ---- */

  const loadEngine = useCallback(async () => {
    try {
      const e = await apiGet<ImageEngineInfo>("/api/gallery/models");
      setEngine(e);
      setModelFile((cur) => {
        if (cur && e.models.some((m) => m.file === cur)) return cur;
        return e.models[0]?.file ?? "";
      });
      return e;
    } catch {
      return null;
    }
  }, []);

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
    void loadEngine();
    // resume watching an in-flight generation (e.g. after navigation)
    void apiGet<{ job: GalleryJob | null }>("/api/gallery/generate")
      .then((r) => {
        if (r.job && (r.job.status === "running" || r.job.status === "queued")) setJob(r.job);
      })
      .catch(() => {});
  }, [load, loadEngine]);

  /* ---- job polling ---- */

  useEffect(() => {
    if (!job || (job.status !== "running" && job.status !== "queued")) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const tick = async () => {
      try {
        const r = await apiGet<{ job: GalleryJob | null }>(
          `/api/gallery/generate?id=${encodeURIComponent(job.id)}`
        );
        if (cancelled) return;
        if (r.job) {
          setJob(r.job);
          if (r.job.status === "done") {
            toast.success(r.job.imageId ? "Image ready" : "Done");
            void load();
            if (r.job.type === "install") void loadEngine();
          } else if (r.job.status === "error") {
            toast.error(r.job.error ?? "Generation failed");
            if (r.job.type === "install") void loadEngine();
          } else {
            timer = setTimeout(tick, 1200);
            return;
          }
        } else {
          timer = setTimeout(tick, 1200);
          return;
        }
      } catch {
        if (!cancelled) timer = setTimeout(tick, 2000);
        return;
      }
    };

    timer = setTimeout(tick, 1000);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [job, load, loadEngine]);

  /* ---- actions ---- */

  const installEngine = async () => {
    try {
      const r = await apiSend<{ job: GalleryJob }>("/api/gallery/models", "POST", { action: "install" });
      setJob(r.job);
      setShowLogs(true);
      toast.success("Installing the image engine…");
    } catch (err) {
      toast.error(errMessage(err, "Could not start the engine install"));
    }
  };

  const generate = async () => {
    const [w, h] = size.split("x").map((n) => Number(n));
    try {
      const r = await apiSend<{ job: GalleryJob }>("/api/gallery/generate", "POST", {
        model: modelFile,
        prompt: prompt.trim(),
        negative: negative.trim(),
        width: w,
        height: h,
        steps,
        cfgScale: cfg,
        sampler,
        seed: Number(seed) || -1,
        strength,
        guidance,
        sourceId: sourceId ?? undefined,
      });
      setJob(r.job);
    } catch (err) {
      toast.error(errMessage(err, "Could not start generation"));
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
      if (sourceId === item.id) setSourceId(null);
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

  const setReference = (item: GalleryImageItem) => {
    setSourceId(item.id);
    setLightbox((lb) => (lb && lb.id === item.id ? null : lb));
    toast.success("Reference set — the next generation will paint over this image");
  };

  const sendToChat = async (item: GalleryImageItem) => {
    try {
      const r = await apiSend<{ attachments: AttachmentMeta[] }>("/api/attachments/from-gallery", "POST", {
        id: item.id,
      });
      const att = r.attachments?.[0];
      if (!att) throw new Error("Attachment was not created");
      useMiraje.setState({ chatHandoff: att });
      openChat(null);
      toast.success("Image attached — send it in chat");
    } catch (err) {
      toast.error(errMessage(err, "Could not attach the image to chat"));
    }
  };

  const running = job?.status === "running" || job?.status === "queued";
  const visible = favOnly ? items.filter((i) => i.favorite) : items;
  const lastLog = job?.logs?.[job.logs.length - 1] ?? "";

  const engineBanner = useMemo(() => {
    if (!engine) return null;
    if (!engine.binary.ready) {
      return (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <TriangleAlert className="size-4 shrink-0 text-amber-500" aria-hidden />
            <span className="flex-1">
              The local image engine (stable-diffusion.cpp) isn&apos;t installed yet — it is fetched once, then works offline.
            </span>
            <Button size="sm" variant="outline" className="h-8 gap-1.5" disabled={running} onClick={() => void installEngine()}>
              {job?.type === "install" && running ? (
                <Loader2 className="size-3.5 animate-spin" aria-hidden />
              ) : (
                <Wand2 className="size-3.5" aria-hidden />
              )}
              Install engine
            </Button>
          </div>
        </div>
      );
    }
    if (engine.models.length === 0) {
      return (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <TriangleAlert className="size-4 shrink-0 text-amber-500" aria-hidden />
            <span className="flex-1">
              No image models installed. Install a text-to-image or image-to-image model (SD 1.5 / SDXL / Flux, GGUF or safetensors) from the Cookbook.
            </span>
            <Button size="sm" variant="outline" className="h-8 gap-1.5" onClick={() => setView("cookbook")}>
              <BookOpen className="size-3.5" aria-hidden />
              Open Cookbook
            </Button>
          </div>
        </div>
      );
    }
    return null;
  }, [engine, running, job?.type]);

  return (
    <div className="h-full flex flex-col">
      {/* Composer */}
      <div className="border-b border-border/60 px-5 py-4">
        <div className="mx-auto max-w-3xl space-y-3">
          <div className="flex items-center justify-between">
            <h1 className="text-sm font-medium">Gallery</h1>
            <div className="flex items-center gap-2">
              {engine?.binary.ready && (
                <Badge variant="outline" className="font-mono text-[10px]">
                  {engine.binary.version ?? "engine ready"}
                </Badge>
              )}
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
          </div>

          {engineBanner}

          {engineReady && imageModels.length > 0 && (
            <div className="rounded-xl border border-border bg-card p-3">
              {/* model + mode row */}
              <div className="flex flex-wrap items-center gap-2">
                <Select value={modelFile} onValueChange={setModelFile}>
                  <SelectTrigger className="h-9 min-w-[220px] flex-1 rounded-lg text-xs" aria-label="Image model">
                    <SelectValue placeholder="Pick an image model" />
                  </SelectTrigger>
                  <SelectContent>
                    {imageModels.map((m) => (
                      <SelectItem key={m.file} value={m.file} className="text-xs">
                        {m.file} · {m.sizeGB >= 10 ? Math.round(m.sizeGB) : m.sizeGB} GB
                        {m.isFlux ? " · Flux" : ""}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <div className="flex overflow-hidden rounded-lg border border-border">
                  <button
                    type="button"
                    aria-pressed={!sourceId}
                    className={cn(
                      "px-3 py-1.5 text-xs transition-colors",
                      !sourceId ? "bg-primary/10 text-primary" : "text-muted-foreground hover:bg-accent/40"
                    )}
                    onClick={() => setSourceId(null)}
                  >
                    Text → Image
                  </button>
                  <button
                    type="button"
                    aria-pressed={!!sourceId}
                    className={cn(
                      "px-3 py-1.5 text-xs transition-colors",
                      sourceId ? "bg-primary/10 text-primary" : "text-muted-foreground hover:bg-accent/40"
                    )}
                    onClick={() => {
                      if (!sourceId) toast.message("Pick a reference below", { description: "Use “Use as reference” on any image in the grid." });
                    }}
                  >
                    Image → Image
                  </button>
                </div>
              </div>

              {sourceId && (
                <div className="mt-2 flex items-center gap-2 rounded-lg border border-primary/30 bg-primary/5 px-2.5 py-1.5">
                  <img src={`/api/gallery/${sourceId}`} alt="Reference image" className="size-8 rounded object-cover" />
                  <span className="flex-1 text-xs text-muted-foreground">
                    Painting over this reference (strength {Math.round(strength * 100)}%)
                  </span>
                  <Button variant="ghost" size="icon" className="size-6" aria-label="Remove reference image" onClick={() => setSourceId(null)}>
                    <X className="size-3.5" aria-hidden />
                  </Button>
                </div>
              )}

              {isFlux && selectedModel && selectedModel.missingCompanions.length > 0 && (
                <p className="mt-2 flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-2.5 py-1.5 text-xs text-amber-600 dark:text-amber-400">
                  <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                  <span>
                    Flux needs companions in <span className="font-mono">data/workspace/models</span>:{" "}
                    {selectedModel.missingCompanions.join(", ")} — grab them from any Flux companion repo via the Cookbook.
                  </span>
                </p>
              )}

              <Textarea
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder="Describe an image… e.g. A tiny lighthouse in a sea of clouds, warm dawn light"
                aria-label="Image prompt"
                className="mt-2 min-h-16 resize-none border-0 bg-transparent p-1 text-sm shadow-none focus-visible:ring-0"
              />

              {/* main controls row */}
              <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-2">
                <Select value={size} onValueChange={setSize}>
                  <SelectTrigger className="h-8 w-[170px] rounded-lg text-xs" aria-label="Resolution">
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
                <Badge variant="outline" className="text-[11px]">
                  {steps} steps
                </Badge>
                <Badge variant="outline" className="text-[11px]">
                  CFG {cfg}
                </Badge>
                <button
                  type="button"
                  className="ml-auto flex items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
                  aria-expanded={advancedOpen}
                  onClick={() => setAdvancedOpen((v) => !v)}
                >
                  <ChevronDown className={cn("size-3.5 transition-transform", advancedOpen && "rotate-180")} aria-hidden />
                  Advanced
                </button>
                <Button size="sm" disabled={running || !prompt.trim() || !modelFile} onClick={() => void generate()}>
                  {running ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Sparkles className="size-4" aria-hidden />}
                  {running ? "Dreaming…" : "Generate"}
                </Button>
              </div>

              {advancedOpen && (
                <div className="mt-3 grid gap-x-6 gap-y-3 border-t border-border/60 pt-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <label className="flex items-center justify-between text-xs text-muted-foreground">
                      Steps <span className="font-mono text-foreground">{steps}</span>
                    </label>
                    <Slider value={[steps]} min={1} max={100} step={1} onValueChange={([v]) => setSteps(v)} aria-label="Steps" />
                  </div>
                  <div className="space-y-1.5">
                    <label className="flex items-center justify-between text-xs text-muted-foreground">
                      {isFlux ? "Guidance (distilled)" : "Guidance (CFG)"}{" "}
                      <span className="font-mono text-foreground">{isFlux ? guidance : cfg}</span>
                    </label>
                    <Slider
                      value={[isFlux ? guidance : cfg]}
                      min={0}
                      max={20}
                      step={0.5}
                      onValueChange={([v]) => (isFlux ? setGuidance(v) : setCfg(v))}
                      aria-label="Guidance scale"
                    />
                  </div>
                  {sourceId && (
                    <div className="space-y-1.5">
                      <label className="flex items-center justify-between text-xs text-muted-foreground">
                        Denoise strength <span className="font-mono text-foreground">{strength.toFixed(2)}</span>
                      </label>
                      <Slider value={[strength]} min={0.05} max={1} step={0.05} onValueChange={([v]) => setStrength(v)} aria-label="Denoise strength" />
                    </div>
                  )}
                  <div className="space-y-1.5">
                    <label className="text-xs text-muted-foreground">Negative prompt</label>
                    <Input
                      value={negative}
                      onChange={(e) => setNegative(e.target.value)}
                      placeholder="blurry, low quality, extra fingers…"
                      aria-label="Negative prompt"
                      className="h-8 text-xs"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-xs text-muted-foreground">Sampler</label>
                    <Select value={sampler} onValueChange={setSampler}>
                      <SelectTrigger className="h-8 rounded-lg text-xs" aria-label="Sampler">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {SAMPLERS.map((s) => (
                          <SelectItem key={s} value={s} className="text-xs font-mono">
                            {s}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-xs text-muted-foreground">Seed</label>
                    <div className="flex gap-1.5">
                      <Input
                        value={seed}
                        onChange={(e) => setSeed(e.target.value.replace(/[^\d-]/g, ""))}
                        placeholder="-1 = random"
                        aria-label="Seed (-1 for random)"
                        className="h-8 font-mono text-xs"
                      />
                      <Button
                        type="button"
                        variant="outline"
                        size="icon"
                        className="size-8 shrink-0"
                        aria-label="Randomize seed"
                        onClick={() => setSeed(String(Math.floor(Math.random() * 4294967295)))}
                      >
                        <Dice5 className="size-3.5" aria-hidden />
                      </Button>
                    </div>
                  </div>
                </div>
              )}

              {/* job progress */}
              {running && (
                <div className="mt-3 space-y-1.5 rounded-lg border border-border/60 bg-background/40 p-3">
                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    <Loader2 className="size-3.5 animate-spin" aria-hidden />
                    <span className="flex-1 truncate">{job?.stage || "Working…"}</span>
                    {job?.type === "generate" && <span className="font-mono">{Math.round(job?.progress ?? 0)}%</span>}
                  </div>
                  {job?.type === "generate" && <Progress value={job.progress} aria-label="Generation progress" />}
                  {lastLog && (
                    <button
                      type="button"
                      className="block w-full truncate text-left font-mono text-[10px] text-muted-foreground/70 hover:text-muted-foreground"
                      onClick={() => setShowLogs((v) => !v)}
                    >
                      {lastLog}
                    </button>
                  )}
                  {showLogs && job && job.logs.length > 0 && (
                    <div className="max-h-40 overflow-y-auto rounded bg-muted/40 p-2 font-mono text-[10px] leading-relaxed text-muted-foreground" aria-label="Engine log">
                      {job.logs.map((l, i) => (
                        <div key={i} className="break-all">
                          {l}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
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
        ) : visible.length === 0 ? (
          <div className="flex h-full min-h-64 flex-col items-center justify-center gap-3 text-center">
            <ImageIcon className="size-10 text-muted-foreground/30" aria-hidden />
            <p className="text-sm text-muted-foreground">
              {favOnly
                ? "No favorites yet — tap the heart on an image."
                : "Nothing here yet — install an image model from the Cookbook and dream something up above."}
            </p>
          </div>
        ) : (
          <div className="columns-2 gap-3 md:columns-3 xl:columns-4">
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
                  <div className="w-full space-y-1.5 p-2.5">
                    <p className="line-clamp-2 text-xs text-white/90">{item.prompt}</p>
                    <div className="flex flex-wrap items-center gap-1">
                      <Button
                        variant="ghost"
                        size="icon"
                        className="size-7 text-white/80 hover:bg-white/15 hover:text-white"
                        aria-label={item.favorite ? "Remove from favorites" : "Add to favorites"}
                        onClick={() => void toggleFavorite(item)}
                      >
                        <Heart className={item.favorite ? "size-3.5 fill-red-400 text-red-400" : "size-3.5"} aria-hidden />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="size-7 text-white/80 hover:bg-white/15 hover:text-white"
                        aria-label="Use in chat"
                        title="Attach to a chat message"
                        onClick={() => void sendToChat(item)}
                      >
                        <MessageCircle className="size-3.5" aria-hidden />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="size-7 text-white/80 hover:bg-white/15 hover:text-white"
                        aria-label="Use as image-to-image reference"
                        title="Use as reference (image → image)"
                        onClick={() => setReference(item)}
                      >
                        <Repeat2 className="size-3.5" aria-hidden />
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
                className="max-h-[55vh] w-full rounded-lg border border-border object-contain"
              />
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <p className="text-sm leading-snug">{lightbox.prompt}</p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {lightbox.model ? `${lightbox.model} · ` : ""}
                    {lightbox.mode === "img2img" ? `img2img (strength ${lightbox.strength.toFixed(2)}) · ` : ""}
                    {lightbox.size} · {lightbox.steps} steps · CFG {lightbox.cfgScale} · {lightbox.sampler}
                    {lightbox.seed >= 0 ? ` · seed ${lightbox.seed}` : ""}
                    {lightbox.durationMs ? ` · ${(lightbox.durationMs / 1000).toFixed(1)}s` : ""}
                  </p>
                  {lightbox.negative && (
                    <p className="mt-0.5 truncate text-xs text-muted-foreground" title={lightbox.negative}>
                      negative: {lightbox.negative}
                    </p>
                  )}
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-1">
                  <Button variant="ghost" size="icon" className="size-8" aria-label={lightbox.favorite ? "Remove from favorites" : "Add to favorites"} onClick={() => void toggleFavorite(lightbox)}>
                    <Heart className={lightbox.favorite ? "size-4 fill-red-400 text-red-400" : "size-4"} aria-hidden />
                  </Button>
                  <Button variant="ghost" size="icon" className="size-8" aria-label="Use in chat" onClick={() => void sendToChat(lightbox)}>
                    <MessageCircle className="size-4" aria-hidden />
                  </Button>
                  <Button variant="ghost" size="icon" className="size-8" aria-label="Use as image-to-image reference" onClick={() => setReference(lightbox)}>
                    <Repeat2 className="size-4" aria-hidden />
                  </Button>
                  <a
                    href={`/api/gallery/${lightbox.id}`}
                    download={`miraje-${lightbox.id}.png`}
                    aria-label="Download image"
                    className="inline-flex size-8 items-center justify-center rounded-md transition-colors hover:bg-accent hover:text-accent-foreground"
                  >
                    <Download className="size-4" aria-hidden />
                  </a>
                  <Button variant="ghost" size="icon" className="size-8" aria-label="Copy prompt" onClick={() => void copyPrompt(lightbox.prompt)}>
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
