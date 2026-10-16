# ============================================================
# Miraje — self-hosted AI workspace
# builder: bun (fast installs, lockfile-exact)
# runtime: node 22 on Ubuntu noble (glibc 2.39 ≥ the 2.38 that the
#          prebuilt stable-diffusion.cpp image engine needs; also ≥
#          the builder's glibc so Prisma engines + node-llama-cpp
#          bindings built during install work as-is)
#          + python3 → .py skills
#          + bun     → .ts skills (copied from the builder image)
# ============================================================

FROM oven/bun:1 AS builder
WORKDIR /app

COPY package.json bun.lock ./
# Trust node-llama-cpp's postinstall explicitly. Parenthesised so a
# failing `trust` can never mask a failing `install`.
RUN bun install --frozen-lockfile \
 && (bun pm trust node-llama-cpp || true)

COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
# Classic (non-standalone) build: the container boots with the standard
# `next start` server on the full node_modules, keeping native deps
# (Prisma engines, node-llama-cpp bindings, sharp) resolvable at runtime.
ENV NEXT_OUTPUT=classic
# Placeholder at build time; the real value is injected at runtime.
ENV DATABASE_URL=file:/app/db/miraje.db

# `bunx next build` — NOT `bun run build`, whose `cp` steps assume
# standalone output that we deliberately don't use inside Docker.
RUN bunx prisma generate && bunx next build

# ------------------------------------------------------------
# node:22-noble = Node 22 on Ubuntu 24.04 (glibc 2.39). Needed by the
# on-demand Gallery image engine (stable-diffusion.cpp publishes only
# Ubuntu-24.04 builds, requiring GLIBC_2.38 — Debian bookworm's 2.36
# would abort the binary at startup).
FROM node:22-noble AS runner
WORKDIR /app

# python3         → lets Miraje execute .py skills
# openssl         → libssl.so.3 for the Prisma query engine
# ca-certificates → TLS for HuggingFace model downloads + the GitHub API
# curl            → available to skills / agent shell commands
# git             → the in-container software updater (git fetch / reset --hard)
# yt-dlp          → video downloads for the agent's download_file tool
# unzip           → extracts the on-demand stable-diffusion.cpp engine
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 openssl ca-certificates curl git yt-dlp unzip \
    && rm -rf /var/lib/apt/lists/*

# Docker CLI — powers Settings → Web search → "Install SearXNG
# automatically". Only the client: it talks to the host daemon through
# the socket mounted by docker-compose.
# Copied from the official multi-arch Docker Hub image instead of
# downloading a tarball from download.docker.com — that CDN is blocked
# or flaky on many networks (curl exit 22) and was a recurring build
# failure. Docker Hub itself is always reachable at build time, since
# the base images above come from it. Works on amd64 and arm64.
COPY --from=docker:27.5.1-cli /usr/local/bin/docker /usr/local/bin/docker

# bun binary from the builder stage — the Skills system probes for `bun`
# to run .ts skills (src/lib/miraje/skills.ts). Copied, not downloaded.
COPY --from=builder /usr/local/bin/bun /usr/local/bin/bun
RUN ln -sf /usr/local/bin/bun /usr/local/bin/bunx

ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=8000 \
    HOSTNAME=0.0.0.0 \
    NEXT_OUTPUT=classic \
    DATABASE_URL=file:/app/db/miraje.db \
    MIRAJE_DATA_DIR=/app/data/workspace

# Full node_modules includes the generated Prisma client + engines and the
# llama.cpp prebuilt bindings (builder and runtime share Debian bookworm).
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/.next ./.next
COPY --from=builder /app/public ./public
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/next.config.ts ./next.config.ts

# ---------------------------------------------------------------
# App source + git metadata — used by the in-container software
# updater (Settings → Software Updates): it runs `git fetch origin
# main` + `git reset --hard <sha>` against this working tree, then
# rebuilds in place (bun install, prisma generate, next build).
#   src / tsconfig.json / postcss.config.mjs / bun.lock → rebuild inputs
#   .git                                                → upstream history
# User data is NEVER touched by an update: data/ and db/ are
# gitignored and volume-mounted (see VOLUME below), and the updater
# only ever resets tracked files — it never runs `git clean`.
# ---------------------------------------------------------------
COPY --from=builder /app/.git ./.git
COPY --from=builder /app/src ./src
COPY --from=builder /app/tsconfig.json ./tsconfig.json
COPY --from=builder /app/postcss.config.mjs ./postcss.config.mjs
COPY --from=builder /app/bun.lock ./bun.lock

# Workspace folders (mounted as ./data on the host by docker-compose).
RUN mkdir -p /app/data/workspace/skills /app/data/workspace/models /app/db

EXPOSE 8000
VOLUME ["/app/db", "/app/data"]

# Create/sync tables on first boot, then serve on 0.0.0.0:8000.
# The boot path is deliberately bun-free: invoke the local Prisma CLI
# directly with node (node_modules/prisma/build/index.js is what
# node_modules/.bin/prisma points to — no bunx, no npx, no network
# access needed at boot; bun is present for skills + the updater).
CMD ["sh", "-c", "node node_modules/prisma/build/index.js db push --skip-generate --accept-data-loss && exec node node_modules/next/dist/bin/next start -p 8000 -H 0.0.0.0"]
