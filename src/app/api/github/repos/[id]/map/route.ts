import { NextRequest, NextResponse } from "next/server";
import { buildRepoMap, getRepoMap, getGithubAccount, GithubError } from "@/lib/miraje/github";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";
export const maxDuration = 90;

/**
 * The cached repository map — the WHOLE default-branch file list, inspected
 * once (one recursive git-trees call) and reused by every later GitHub task.
 *
 * GET  /api/github/repos/[id]/map — the cached map (no API calls). 200 with
 *      map: null when the repo was never inspected yet.
 * POST /api/github/repos/[id]/map — (re)scan now ("Inspect repository" /
 *      "Re-scan" in the repo detail) and return the fresh map.
 */

async function repoFor(id: string) {
  const account = await getGithubAccount();
  if (!account) throw new GithubError("No GitHub account connected", 400);
  return db.githubRepo.findFirst({ where: { id, accountId: account.id } });
}

export async function GET(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  try {
    if (!(await repoFor(id))) return NextResponse.json({ error: "Repository not found" }, { status: 404 });
    const map = await getRepoMap(id);
    return NextResponse.json({
      map: map
        ? {
            fullName: map.fullName,
            defaultBranch: map.defaultBranch,
            files: map.files,
            count: map.files.length,
            truncated: map.truncated,
            treeSha: map.treeSha,
            updatedAt: map.updatedAt,
          }
        : null,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof GithubError ? err.message : "Could not read the repository map" },
      { status: 400 }
    );
  }
}

export async function POST(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  try {
    if (!(await repoFor(id))) return NextResponse.json({ error: "Repository not found" }, { status: 404 });
    const map = await buildRepoMap(id);
    return NextResponse.json({
      map: {
        fullName: map.fullName,
        defaultBranch: map.defaultBranch,
        files: map.files,
        count: map.files.length,
        truncated: map.truncated,
        treeSha: map.treeSha,
        updatedAt: map.updatedAt,
      },
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof GithubError ? err.message : "Could not scan the repository" },
      { status: 400 }
    );
  }
}
