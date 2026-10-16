import { NextResponse } from "next/server";
import {
  listImageModels,
  sdBinaryReady,
  sdVersion,
  startEngineInstall,
} from "@/lib/miraje/sdengine";
import { ensureWorkspace } from "@/lib/miraje/workspace";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Image-engine status + the image models installed through the Cookbook. */
export async function GET() {
  ensureWorkspace();
  const ready = sdBinaryReady();
  const version = ready ? await sdVersion() : null;
  return NextResponse.json({
    binary: { ready, version },
    models: listImageModels(),
  });
}

/** action=install → download the stable-diffusion.cpp engine (job-based). */
export async function POST(req: Request) {
  const body = await req.json().catch(() => ({}));
  if (body?.action !== "install") {
    return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  }
  return NextResponse.json({ job: startEngineInstall() }, { status: 202 });
}
