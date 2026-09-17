import { NextRequest, NextResponse } from "next/server";
import { listLocalModels, localRuntimeStatus, unloadLocalModel } from "@/lib/miraje/providers";
import { deleteModel, allJobs } from "@/lib/miraje/cookbook";
import { saveProviderSettings } from "@/lib/miraje/providers";

export const dynamic = "force-dynamic";

export async function GET() {
  const [models, runtime] = await Promise.all([listLocalModels(), localRuntimeStatus()]);
  return NextResponse.json({ models, runtime, downloads: allJobs() });
}

/** Actions: delete a model, unload, or "use" a model as the chat engine. */
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  const action = body?.action as string | undefined;

  if (action === "use") {
    const file = (body?.file as string | undefined)?.trim();
    if (!file) return NextResponse.json({ error: "file is required" }, { status: 400 });
    const models = await listLocalModels();
    if (!models.some((m) => m.file === file)) {
      return NextResponse.json({ error: "Model not found" }, { status: 404 });
    }
    await saveProviderSettings({ mode: "local", localFile: file });
    return NextResponse.json({ ok: true, mode: "local", file });
  }

  if (action === "unload") {
    await unloadLocalModel();
    return NextResponse.json({ ok: true });
  }

  return NextResponse.json({ error: "Unknown action" }, { status: 400 });
}

export async function DELETE(req: NextRequest) {
  const file = req.nextUrl.searchParams.get("file");
  if (!file) return NextResponse.json({ error: "file query param is required" }, { status: 400 });
  const result = deleteModel(file);
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: 400 });
  const runtime = await localRuntimeStatus();
  if (runtime.loaded === file) await unloadLocalModel();
  return NextResponse.json({ ok: true });
}
