# ============================================================
# Miraje — self-hosted AI workspace
# builder: bun (fast installs, lockfile-exact)
# runtime: node 22 on Debian trixie (official image, glibc 2.41 —
#          covers the GLIBC_2.38 that the prebuilt stable-diffusion.cpp
#          image engine needs, and ≥ the builder's glibc so Prisma
#          engines + node-llama-cpp bindings run as-is)
#          + python3 → .py skills
#          + bun     → .ts skills (copied from the builder image)
#
# Base images are overridable: if your network can't resolve tags on
# Docker Hub (or you prefer a mirror), set these in .env —
# docker-compose passes them straight through, e.g.:
#   BUN_IMAGE=docker.m.daocloud.io/oven/bun:1
#   NODE_IMAGE=docker.m.daocloud.io/library/node:22-trixie
#   DOCKER_CLI_IMAGE=docker.m.daocloud.io/library/docker:27.5.1-cli
# ============================================================

ARG BUN_IMAGE=oven/bun:1
ARG DOCKER_CLI_IMAGE=docker:27.5.1-cli
ARG NODE_IMAGE=node:22-trixie

FROM ${BUN_IMAGE} AS builder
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
# Docker CLI — powers Settings → Web search → "Install SearXNG
# automatically". Only the client: it talks to the host daemon through
# the socket mounted by docker-compose.
# Copied from the official multi-arch Docker Hub image instead of
# downloading a tarball from download.docker.com — that CDN is blocked
# or flaky on many networks (curl exit 22) and was a recurring build
# failure. Docker Hub itself is always reachable at build time, since
# the base images come from it. Works on amd64 and arm64.
FROM ${DOCKER_CLI_IMAGE} AS docker-cli

# ------------------------------------------------------------
# node:22-trixie = Node 22 on Debian 13 (glibc 2.41). Needed by the
# on-demand Gallery image engine: stable-diffusion.cpp ships
# Ubuntu-24.04 Linux builds requiring GLIBC_2.38 — Debian bookworm's
# 2.36 would abort the binary at startup; trixie's 2.41 runs it fine.
# (There is no node:22-noble — Node publishes Debian/Alpine variants
# only — which is exactly what broke the build before.)
FROM ${NODE_IMAGE} AS runner
WORKDIR /app

# WITH_CHROMIUM=1 (default) ships chromium + xvfb in the image so the
# Cloudflare bypass (Settings → Cloudflare bypass / src/lib/miraje/cloudflare.ts)
# can run its headful browser solver out of the box. Set WITH_CHROMIUM=0 in
# .env to skip ~400 MB when you only need the FlareSolverr / pasted-cookie
# bypass layers.
ARG WITH_CHROMIUM=1

# python3         → lets Miraje execute .py skills
# openssl         → libssl.so.3 for the Prisma query engine
# ca-certificates → TLS for HuggingFace model downloads + the GitHub API
# curl            → available to skills / agent shell commands
# git             → the in-container software updater (git fetch / reset --hard)
# yt-dlp          → video downloads for the agent's download_file tool
# unzip           → extracts the on-demand stable-diffusion.cpp engine
# libgomp1        → OpenMP runtime for stable-diffusion.cpp's ggml-cpu libs
# chromium+xvfb   → Cloudflare challenge solver (headful under a virtual display)
# fonts-liberation→ real font metrics for the solver's headful rendering
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 openssl ca-certificates curl git yt-dlp unzip libgomp1 \
       $(if [ "$WITH_CHROMIUM" = "1" ]; then echo "chromium xvfb fonts-liberation"; fi) \
    && rm -rf /var/lib/apt/lists/*

# Docker CLI — powers Settings → Web search → "Install SearXNG
# automatically". Only the client: it talks to the host daemon through
# the socket mounted by docker-compose.
# Static binary from the docker-cli stage above — runs on any libc.
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker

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
    MIRAJE_DATA_DIR=/app/data/workspace \
    CF_BROWSER_PATH=/usr/bin/chromium

# Full node_modules includes the generated Prisma client + engines and the
# llama.cpp prebuilt bindings (the runtime's glibc — trixie 2.41 — is ≥ the
# builder's, so everything downloaded during install runs as-is).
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
COPY --from=builder /app/scripts ./scripts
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
#
# ANTI-FREEZE: scripts/supervisor.mjs is the container's main process. It
# runs `next start` as a child and probes /api/health every 15 s; a server
# that stops answering (or sits at ≥92% of its heap limit, or above
# MIRAJE_MAX_RSS_MB) is restarted automatically — the app self-heals in
# under a minute instead of waiting for a manual container restart.
# Set MIRAJE_NO_SUPERVISOR=1 for the plain `next start` behaviour.
CMD ["sh", "-c", "node node_modules/prisma/build/index.js db push --skip-generate --accept-data-loss && exec node scripts/supervisor.mjs"]
