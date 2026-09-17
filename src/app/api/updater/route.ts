import { NextRequest, NextResponse } from "next/server";
import { checkForUpdates, currentJob, performUpdate } from "@/lib/miraje/updater";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Software-update state: latest check result + current (possibly finished) job. */
export async function GET() {
  const check = await checkForUpdates();
  return NextResponse.json({ check, job: currentJob() });
}

/** Start an update job. Returns immediately — the job runs detached; poll GET. */
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => null)) as { action?: string; sha?: string } | null;
  if (!body || body.action !== "update") {
    return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  }
  if (currentJob().running) {
    return NextResponse.json({ error: "An update is already running" }, { status: 409 });
  }

  const sha = typeof body.sha === "string" ? body.sha.trim().toLowerCase() : "";
  if (sha && !/^[0-9a-f]{7,40}$/.test(sha)) {
    return NextResponse.json({ error: "Invalid commit sha" }, { status: 400 });
  }

  if (!sha) {
    // No explicit target: make sure there is actually something newer to install.
    const check = await checkForUpdates();
    if (check.error) {
      return NextResponse.json({ error: check.error }, { status: 502 });
    }
    if (check.upToDate || !check.remote) {
      return NextResponse.json({ error: "Already up to date" }, { status: 400 });
    }
    performUpdate(check.remote.sha, () => {});
  } else {
    performUpdate(sha, () => {});
  }

  return NextResponse.json({ ok: true });
}
