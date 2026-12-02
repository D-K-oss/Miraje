import { db } from "@/lib/db";
import { getProviderSettings } from "./providers";

/* ------------------------------------------------------------------ */
/* Miraje — speech-to-text (chat voice button)                        */
/*                                                                    */
/* Uses the configured OpenAI-compatible endpoint's                    */
/* /audio/transcriptions API (Whisper-style). The local GGUF engine   */
/* has no ASR — that case errors honestly instead of pretending.      */
/* ------------------------------------------------------------------ */

const ASR_MODEL_KEY = "provider.asr.model";
const DEFAULT_ASR_MODEL = "whisper-1";
const MAX_AUDIO_BYTES = 25 * 1024 * 1024;

/** Thrown with an HTTP status for the API route to map onto responses. */
export class AsrError extends Error {
  status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = "AsrError";
    this.status = status;
  }
}

async function getAsrModel(): Promise<string> {
  try {
    const row = await db.setting.findUnique({ where: { key: ASR_MODEL_KEY } });
    return (row?.value || "").trim() || DEFAULT_ASR_MODEL;
  } catch {
    return DEFAULT_ASR_MODEL;
  }
}

/**
 * Transcribe an audio buffer (webm/opus from the browser mic, or any
 * common audio format). Returns the plain text.
 */
export async function transcribeAudio(buf: Buffer, mime: string, filename: string): Promise<string> {
  if (!buf.length) throw new AsrError("The recording is empty", 400);
  if (buf.length > MAX_AUDIO_BYTES) {
    throw new AsrError(`Recording is ${(buf.length / 1024 / 1024).toFixed(1)} MB — the cap is 25 MB`, 413);
  }

  const cfg = await getProviderSettings();
  if (cfg.mode === "local") {
    throw new AsrError(
      "The local GGUF engine cannot transcribe audio. Configure an OpenAI-compatible endpoint (Settings → AI engine) that exposes /audio/transcriptions (e.g. Whisper).",
      501
    );
  }
  if (!cfg.baseUrl) {
    throw new AsrError("No AI engine endpoint is configured — set one in Settings → AI engine.", 400);
  }

  const base = cfg.baseUrl.replace(/\/+$/, "");
  const url = `${base}/audio/transcriptions`;

  const ext = filename.includes(".") ? filename.split(".").pop()! : mime.includes("mp4") ? "mp4" : "webm";
  const name = filename || `voice.${ext}`;
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(buf)], { type: mime || "audio/webm" }), name);
  form.append("model", await getAsrModel());

  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : undefined,
      body: form,
      signal: AbortSignal.timeout(110_000),
    });
  } catch (err) {
    const reason = err instanceof Error && err.name === "TimeoutError" ? "timed out" : err instanceof Error ? err.message : "network error";
    throw new AsrError(`Could not reach ${url} — ${reason}`, 502);
  }

  if (!res.ok) {
    if (res.status === 404) {
      throw new AsrError(
        "The configured engine does not expose /audio/transcriptions — it has no speech-to-text API. Point Miraje at an endpoint that does (e.g. an OpenAI-compatible server with Whisper).",
        502
      );
    }
    const detail = (await res.text().catch(() => "")).slice(0, 300);
    throw new AsrError(`Transcription failed (${res.status})${detail ? `: ${detail}` : ""}`, 502);
  }

  // OpenAI-style JSON { text }; some servers answer plain text — accept both.
  const raw = await res.text();
  let text = "";
  try {
    const parsed = JSON.parse(raw) as { text?: string };
    text = typeof parsed.text === "string" ? parsed.text : "";
  } catch {
    text = raw;
  }
  if (!text.trim()) throw new AsrError("The engine returned an empty transcription", 502);
  return text.trim();
}
