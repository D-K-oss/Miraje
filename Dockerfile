# ============================================================
# Miraje — self-hosted AI workspace
# builder: bun (fast installs, lockfile-exact)
# runtime: node 20 (Debian bookworm, same glibc platform as builder
#          so Prisma engines generated during install work as-is)
#          + python3 so .py skills run inside the container
# ============================================================

FROM oven/bun:1 AS builder
WORKDIR /app

COPY package.json bun.lock ./
# --unsafe-perm not needed; trust the native-binding postinstall explicitly
RUN bun install --frozen-lockfile && bun pm trust node-llama-cpp || true

COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
# Placeholder at build time; the real value is injected at runtime.
ENV DATABASE_URL=file:/app/db/miraje.db

RUN bunx prisma generate && bun run build

# ------------------------------------------------------------
FROM node:20-bookworm-slim AS runner
WORKDIR /app

# python3 → lets Miraje execute .py skills; ca-certificates → HF downloads
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 ca-certificates \
    && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=8000 \
    HOSTNAME=0.0.0.0 \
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

# Workspace folders (mounted as ./data on the host by docker-compose).
RUN mkdir -p /app/data/workspace/skills /app/data/workspace/models /app/db

EXPOSE 8000
VOLUME ["/app/db", "/app/data"]

# Create/sync tables on first boot, then serve on 0.0.0.0:8000.
CMD ["sh", "-c", "bunx prisma db push --skip-generate --accept-data-loss && exec node node_modules/next/dist/bin/next start -p 8000 -H 0.0.0.0"]
