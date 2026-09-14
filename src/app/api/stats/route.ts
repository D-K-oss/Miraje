import { NextResponse } from "next/server";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";

function words(text: string): number {
  const t = text?.trim();
  return t ? t.split(/\s+/).length : 0;
}

export async function GET() {
  const [chats, messages, documents, notes, tasks, events, research, images, memories, mail] =
    await Promise.all([
      db.chatSession.count(),
      db.message.count(),
      db.document.findMany({ select: { content: true } }),
      db.note.findMany({ select: { content: true } }),
      db.task.findMany({ select: { done: true } }),
      db.event.count(),
      db.research.count(),
      db.galleryImage.count(),
      db.memoryFact.count(),
      db.mailDraft.count(),
    ]);

  const stats = {
    chats,
    messages,
    documents: documents.length,
    notes: notes.length,
    tasksOpen: tasks.filter((t) => !t.done).length,
    tasksDone: tasks.filter((t) => t.done).length,
    events,
    research,
    images,
    memories,
    mail,
    words:
      documents.reduce((acc, d) => acc + words(d.content), 0) +
      notes.reduce((acc, n) => acc + words(n.content), 0),
  };

  return NextResponse.json(stats);
}
