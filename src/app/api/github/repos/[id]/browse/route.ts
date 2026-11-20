import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getGithubAccount, listTree, readFile } from "@/lib/miraje/github";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * GET /api/github/repos/[id]/browse?branch=main&path=src — list a directory.
 * GET /api/github/repos/[id]/browse?branch=main&path=src/x.ts&file=1 — read a file.
 */
export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const account = await getGithubAccount();
  if (!account) return NextResponse.json({ error: "No GitHub account connected" }, { status: 400 });

  const repo = await db.githubRepo.findFirst({ where: { id, accountId: account.id } });
  if (!repo) return NextResponse.json({ error: "Repository not found" }, { status: 404 });

  const branch = req.nextUrl.searchParams.get("branch") || repo.defaultBranch;
  const path = (req.nextUrl.searchParams.get("path") || "").replace(/^\/+/, "");
  const wantFile = req.nextUrl.searchParams.get("file") === "1";

  try {
    if (wantFile) {
      const f = await readFile(repo.fullName, account.token, path, branch);
      return NextResponse.json({ file: { path, branch, ...f } });
    }
    const entries = await listTree(repo.fullName, account.token, branch, path);
    return NextResponse.json({ entries, branch, path });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Browse failed" },
      { status: 400 }
    );
  }
}
