# ============================================================
# Miraje — self-hosted AI workspace
# builder: bun (fast installs, lockfile-exact)
# runtime: node 20 (Debian bookworm, same glibc platform as builder
#          so Prisma engines generated during install work as-is)
# ============================================================

FROM oven/bun:1 AS builder
WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
# Placeholder at build time; the real value is injected at runtime.
ENV DATABASE_URL=file:/app/db/miraje.db

RUN bunx prisma generate && bun run build

# ------------------------------------------------------------
FROM node:20-bookworm-slim AS runner
WORKDIR /app

ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=8000 \
    HOSTNAME=0.0.0.0 \
    DATABASE_URL=file:/app/db/miraje.db

# Full node_modules includes the generated Prisma client + engines
# (builder and runtime share the Debian bookworm platform).
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/.next ./.next
COPY --from=builder /app/public ./public
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/next.config.ts ./next.config.ts

# Everything persistent (SQLite db + generated images) lives here.
RUN mkdir -p /app/db
VOLUME ["/app/db"]

EXPOSE 8000

# Create/sync tables on first boot, then serve on 0.0.0.0:8000.
CMD ["sh", "-c", "npx prisma db push --skip-generate --accept-data-loss && exec npx next start -p 8000 -H 0.0.0.0"]
