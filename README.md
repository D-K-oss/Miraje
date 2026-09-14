# Miraje

<p align="center">
  <img src="public/miraje-logo.png" alt="Miraje" width="96">
</p>

<p align="center">
  <strong>A self-hosted AI workspace.</strong> Chat, deep research, documents, notes, tasks, calendar, gallery, brain and mail — minimal, elegant, yours.
</p>

---

## Quick Start

```bash
git clone https://github.com/Dark4331/Miraje.git
cd Miraje
docker compose up -d
```

Then open **http://localhost:8000** and enjoy.

All data (SQLite database + generated images) persists in the `miraje-data` Docker volume.

## Features

- **Chat** — streaming AI chat with sessions, pinning, renaming, Markdown, personas (Assistant, Writer, Engineer, Analyst, Tutor, custom), three model profiles (Core / Reason / Swift), optional **web-grounded answers**, prompt library, export to Markdown.
- **Deep Research** — multi-step web research: plans search angles, queries the web, reads sources and synthesizes a cited Markdown report (quick / standard / deep).
- **Compare** — blind side-by-side answers (concise vs. thorough profile) with identity reveal and an AI synthesis.
- **Documents** — writing-first editor with auto-save, preview, tags, pinning, export, and AI actions: continue, improve, summarize, outline, suggest title.
- **Notes** — quick-capture wall with colors, pinning, search, AI polish, and "extract tasks" into the task manager.
- **Tasks** — priorities, due dates, progress bar, filters, and AI goal breakdown.
- **Calendar** — month grid with colored events, times, locations and notes.
- **Brain** — long-term memory injected into every conversation; curate what Miraje remembers.
- **Mail** — drafts with AI drafting, polishing and shortening (no external IMAP/SMTP required).
- **Gallery** — AI image generation in five sizes, favorites, lightbox, download.
- **Quality of life** — ⌘K command palette, global search across everything, focus mode, hash deep-links, light/dark/system themes, six accent colors, full backup export/import, toasts, keyboard-first composer, responsive mobile layout.

## Configuration

Environment variables (set in `docker-compose.yml` or `.env`):

| Variable         | Default                 | Description                        |
| ---------------- | ----------------------- | ---------------------------------- |
| `PORT`           | `8000`                  | HTTP port inside the container     |
| `DATABASE_URL`   | `file:/app/db/miraje.db`| SQLite location (persistent volume) |

## Development (without Docker)

```bash
bun install
cp .env.example .env
bun run db:push
bun run dev
```

Then open http://localhost:3000.

## Security notes

Miraje is designed for self-hosting. Keep it behind your firewall or a reverse proxy with auth; do not expose raw ports publicly. All data stays in your own volume.

## License

MIT — see [LICENSE](LICENSE).
