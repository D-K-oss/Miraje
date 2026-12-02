import { NextRequest, NextResponse } from "next/server";
import { AsrError, transcribeAudio } from "@/lib/miraje/asr";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * POST /api/chat/transcribe — multipart/form-data with an "audio" field.
 * Returns { text } — the transcription of the voice note. Used by the chat
 * composer's microphone button; the text lands in the input box so the user
 * can review/edit it before sending.
 */
export async function POST(req: NextRequest) {
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return NextResponse.json({ error: "expected multipart/form-data with an 'audio' field" }, { status: 400 });
  }
  const file = form.get("audio");
  if (!(file instanceof File)) {
    return NextResponse.json({ error: "expected multipart/form-data with an 'audio' field" }, { status: 400 });
  }
  if (file.size > 25 * 1024 * 1024) {
    return NextResponse.json({ error: "Recording too large — keep voice notes under 25 MB" }, { status: 413 });
  }

  const buf = Buffer.from(await file.arrayBuffer());
  try {
    const text = await transcribeAudio(buf, file.type || "audio/webm", file.name || "voice.webm");
    return NextResponse.json({ text });
  } catch (err) {
    const status = err instanceof AsrError ? err.status : 500;
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Transcription failed" },
      { status }
    );
  }
}
