import { NextResponse } from "next/server";
import { syncGithubRepos } from "@/lib/miraje/github";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

/** POST /api/github/sync — re-fetch the account's repositories (owner + collaborator). */
export async function POST() {
  try {
    const res = await syncGithubRepos();
    return NextResponse.json({ ok: true, ...res });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Sync failed" },
      { status: 400 }
    );
  }
}
