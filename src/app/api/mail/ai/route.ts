import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { draftReplyForMail, getMailAccount, summarizeMail } from "@/lib/miraje/mail";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

/** POST {action: "summarize" | "draft-reply", uid} — AI actions on a received mail. */
export async function POST(req: NextRequest) {
  const acct = await getMailAccount();
  if (!acct) return NextResponse.json({ error: "No mail account connected." }, { status: 400 });
  const body = await req.json().catch(() => ({}));
  const action = body.action as "summarize" | "draft-reply";
  const uid = Number(body.uid);
  if (!Number.isInteger(uid) || uid <= 0) {
    return NextResponse.json({ error: "uid is required." }, { status: 400 });
  }

  try {
    if (action === "summarize") {
      const summary = await summarizeMail(uid);
      return NextResponse.json({ summary });
    }
    if (action === "draft-reply") {
      const draft = await draftReplyForMail(uid);
      const item = await db.mailDraft.create({
        data: { to: draft.to, subject: draft.subject, body: draft.body, folder: "drafts" },
      });
      return NextResponse.json({ draft: item });
    }
    return NextResponse.json({ error: "Unknown action." }, { status: 400 });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "The AI request failed." },
      { status: 502 }
    );
  }
}
