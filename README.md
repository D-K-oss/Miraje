# Miraje

<p align="center">
  <img width="160" height="160" alt="Screenshot 2026-06-21 at 01-47-38 Miraje — mini" src="https://github.com/user-attachments/assets/5e6568c9-cf9d-4f90-99e8-270afdeb2751" />
</p>

<p align="center">
  <strong>A self-hosted, agentic AI workspace.</strong> Skills, local models, any OpenAI-compatible API, web search and passive learning — minimal, elegant, yours.
</p>


---
[![License: MIT](https://img.shields.io/badge/License-MIT-d4a574?style=flat-square)](LICENSE)
[![Python](https://img.shields.io/badge/Python-3.12+-1a1a1f?style=flat-square&logo=python&logoColor=white)](https://www.python.org)
[![Docker](https://img.shields.io/badge/Docker-Ready-1a1a1f?style=flat-square&logo=docker&logoColor=white)](https://www.docker.com)
[![Privacy](https://img.shields.io/badge/Telemetry-Never-d4a574?style=flat-square)](#-privacy-first)
## Quick Start

```bash
git clone https://github.com/D-K-oss/Miraje.git
cd Miraje
docker compose up -d
```

Then open **http://localhost:8000** and enjoy.

Everything persists on your machine: the SQLite database in the `miraje-data` volume, and your workspace (skills + downloaded models) in `./data/workspace`.

### If the Docker build fails at "load metadata … not found"

Miraje pulls three official base images from Docker Hub — `oven/bun:1`, `node:22-trixie` and `docker:27.5.1-cli`. All three exist (verified); this error means your machine couldn't reach Docker Hub properly, not that a tag is missing. In order:

1. **Retry once.** Docker Hub hiccups are common.
2. **Pull them directly** to see the real error:
   ```bash
   docker pull node:22-trixie
   docker pull oven/bun:1
   docker pull docker:27.5.1-cli
   ```
   - `toomanyrequests` → you hit the anonymous pull rate limit. Run `docker login` (a free account is enough) and rebuild.
   - timeouts / connection reset → your network blocks Docker Hub. Use a mirror (next step).
3. **Mirror override** — create a `.env` file next to `docker-compose.yml` and point the base images at any Docker Hub mirror:
   ```bash
   BUN_IMAGE=docker.m.daocloud.io/oven/bun:1
   NODE_IMAGE=docker.m.daocloud.io/library/node:22-trixie
   DOCKER_CLI_IMAGE=docker.m.daocloud.io/library/docker:27.5.1-cli
   ```
   then `docker compose up -d --build`. (Mirrors come and go — substitute whichever works for you.)

## Highlights

### 🧩 Skills — a real tool system

Drop files into `data/workspace/skills` and Miraje uses them:

- **`.txt` / `.md`** files → instructions the AI reads and follows (frontmatter `name:` / `description:` supported).
- **Scripts** (`.py`, `.js`, `.ts`, `.sh`, `.rb`, `.pl`) → runnable tools; the AI executes them with JSON args + stdin and reads the output. Interpreters are auto-detected.
- **Folders** → skill packs: a `skill.md` plus any nested folders with more tools (e.g. `my-skill/tools/helper.py`).
- The AI discovers skills on its own (`use_skill` / `run_skill`), can **create new skills** on request, and everything is manageable in the **Skills** view (enable/disable, edit, test-run with a live console).

Example skills are seeded on first boot — including a Python text analyzer and a unit converter.

### 📖 Cookbook — local LLMs from HuggingFace

- Scans your machine (CPU, RAM, GPU via CUDA/Metal, free disk) and tells you **which models fit** ("up to ~8B params Q4", with a shortlist).
- Searches **HuggingFace** for GGUF models with real file sizes and downloads them with live progress.
- Runs GGUF models **embedded** via llama.cpp (CUDA/Metal/Vulkan auto-detected, CPU fallback) — or connect **Ollama / LM Studio / llama.cpp-server** in one click if they're already running.

### 🔌 Any OpenAI-compatible API

Point Miraje at **any** `/v1/chat/completions` endpoint — OpenAI, OpenRouter, Groq, Together, vLLM, Ollama, LM Studio… The endpoint is auto-probed for available models and testable with one click. Skills and web search keep working through the engine-agnostic tool protocol.

### 🦆 Web search your way

**DuckDuckGo by default** (no key needed). Switch to SearXNG, Brave, Tavily or an MCP server in *Settings → Web search* — errors surface honestly so you always know what failed.

**One-click SearXNG:** pick SearXNG and press *Install SearXNG automatically* — Miraje pulls the image, starts a private container (JSON API enabled, persistent across reboots) and saves its URL for you. Uninstall is one click too and removes only the container Miraje created. Needs Docker on the host: the compose file mounts `/var/run/docker.sock` and the image bundles the Docker CLI (remove the mount if you'd rather not allow that).

### 📬 Real mail — Gmail, Proton, any IMAP

Open **Mail** and connect a mailbox: Gmail (app password) or Proton Mail (Bridge) with servers preconfigured, or any IMAP/SMTP provider. You get the live inbox, AI **Resume** (condensed version of any mail), one-click **Create draft** AI replies, and real SMTP sending. The **Automate** switch auto-replies to most incoming mail while never touching job-related, no-reply or automated bot mail — enforced by hard-coded gates + AI classification, with a 25/day cap and a full activity log. From Chat, just ask Miraje to send an email and it does (`send_email` tool). Credentials stay in your local database and never leave the machine.

### 🧠 Passive learning

After conversations, Miraje quietly extracts durable facts into the **Brain** and — when it notices a repeated need — **writes new skills** (instructions + scripts) into `data/workspace/skills/auto/`. Fully automatic, toggleable in Settings.

### Everything from v1

Streaming chat with personas & profiles · Web & Deep Search modes with [n]/[D1]/[A1] citations · file attachments (images + documents, vision-described & text-extracted) · Documents library upload the AI can cite · Notes · Tasks · Calendar · Brain memory · Mail drafts · image Gallery · ⌘K palette · global search · themes, accents, font scale & density · full backup/restore.

### 🛟 Anti-freeze self-heal

Long agent tasks (hundreds of tool rounds, big contexts, page screenshots) used to be able to leave the workspace "alive but frozen" — every section hanging until the container was restarted by hand. Miraje now guards itself:

- **Server health** — `GET /api/health` reports event-loop lag, heap/RSS pressure, live agent runs and live browsers (Settings → System → *Server health* shows the same numbers live).
- **Supervisor** — `scripts/supervisor.mjs` is the container's main process. Every 15 s it probes the server; when it stops answering, sits at ≥92% of its heap (GC thrash) or exceeds `MIRAJE_MAX_RSS_MB`, it restarts the server process. The interrupted task is saved and the chat offers **Continue task**. Typical recovery: under a minute, no manual restart.
- **Stream hygiene** — tokens are coalesced server- and client-side, the live answer is rendered in bounded blocks (no full re-parse of a 250k-char bubble per token), screenshot browsers are closed even when a launch times out, and one agent run per conversation is enforced server-side.

```bash
# optional, in .env — see .env.example for the full list
MIRAJE_MAX_RSS_MB=2500   # restart the server above this RSS (MB); 0 = off
MIRAJE_HEAP_MB=1536      # V8 heap cap for small hosts; 0 = Node default
```

## Configuration

Environment variables (set in `docker-compose.yml` or `.env`):

| Variable         | Default                    | Description                                        |
| ---------------- | -------------------------- | -------------------------------------------------- |
| `PORT`           | `8000`                     | HTTP port inside the container                      |
| `DATABASE_URL`   | `file:/app/db/miraje.db`   | SQLite location (persistent volume)                 |
| `MIRAJE_DATA_DIR`| `/app/data/workspace`      | Skills + models root (mounted from `./data`)        |
| `MIRAJE_MAX_DOWNLOAD_MB` | `0` (no cap)       | Optional per-file download cap in MB; `0`/unset = unlimited, free disk space is the only limit |
| `MIRAJE_MAX_RSS_MB` | `0` (off)             | Supervisor: restart the server above this RSS in MB |
| `MIRAJE_HEAP_MB` | `0` (Node default)         | Supervisor: V8 heap cap (`--max-old-space-size`) in MB |
| `MIRAJE_NO_SUPERVISOR` | `0`                  | `1` = plain `next start` without the self-heal supervisor |

## Development (without Docker)

```bash
bun install
cp .env.example .env
bun run db:push
bun run dev
```

Then open http://localhost:3000.

## Security notes

Miraje is designed for self-hosting. It executes skill scripts on your machine by design (that's the point) — only add scripts you understand, and keep the instance behind your firewall or a reverse proxy with auth.

## License

MIT — see [LICENSE](LICENSE).
