import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { verifyGithubToken, syncGithubRepos } from "@/lib/miraje/github";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * POST /api/github/connect — { token, email?, name? }
 *
 * GitHub removed account passwords for API access in Aug 2021 and has no
 * Google sign-in, so the Personal Access Token IS the connection. The token
 * is validated against GET /user before anything is stored, then the repos
 * (owned + collaborator) are synced immediately.
 */
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  const token = String(body.token ?? "").trim();
  const email = String(body.email ?? "").trim();
  const name = String(body.name ?? "").trim();

  if (!token) {
    return NextResponse.json(
      { error: "Paste a GitHub Personal Access Token (github.com/settings/tokens)." },
      { status: 400 }
    );
  }

  let user;
  try {
    user = await verifyGithubToken(token);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Token verification failed" },
      { status: 400 }
    );
  }

  // Single-account design: replace any previous connection.
  const existing = await db.githubAccount.findFirst();
  if (existing) {
    await db.githubAccount.delete({ where: { id: existing.id } });
  }
  const account = await db.githubAccount.create({
    data: {
      login: user.login,
      name: name || user.name || "",
      email: email || user.email || "",
      avatarUrl: user.avatar_url ?? "",
      htmlUrl: user.html_url ?? "",
      plan: user.plan?.name ?? "",
      token,
    },
  });

  let repos = 0;
  try {
    const res = await syncGithubRepos();
    repos = res.count;
  } catch {
    /* connected but sync failed — user can retry from the section */
  }

  return NextResponse.json({
    connected: true,
    account: { id: account.id, login: account.login, name: account.name, avatarUrl: account.avatarUrl },
    repos,
  });
}
