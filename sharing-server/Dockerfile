# syntax=docker/dockerfile:1

# ── Build stage ──────────────────────────────────────────────────────────────
# Uses node:sqlite (built-in, no native compilation needed)
FROM node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS builder

WORKDIR /app

RUN corepack enable && corepack prepare pnpm@11.2.2 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

COPY . .
RUN pnpm run build:production

# ── Runtime stage ─────────────────────────────────────────────────────────────
FROM node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS runtime

# Apply Debian security updates at build time, so OS-package fixes ship with the next
# deploy instead of waiting for a new base-image digest. Then drop the package managers
# bundled with the Node image (npm, npx, corepack, yarn): the server runs only
# `node dist/server.js`, and their vendored dependencies were the bulk of the image's
# CVE findings (sharing-server-image-scan.yml).
RUN apt-get update \
    && apt-get upgrade -y \
    && apt-get install -y --no-install-recommends tini \
    && rm -rf /var/lib/apt/lists/* \
    && rm -rf /usr/local/lib/node_modules /opt/yarn-* \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
             /usr/local/bin/yarn /usr/local/bin/yarnpkg

WORKDIR /app

# Copy the compiled bundle (no node_modules needed — no native deps)
COPY --from=builder /app/dist ./dist

# Run as the image's unprivileged `node` user (uid 1000). Only the data directory is
# handed to it: DATA_DIR=/data holds the SQLite database (Docker volume) or the backup
# copy (Azure Files, with the live database under LOCAL_DATA_DIR=/tmp/db). /app stays
# root-owned so the server cannot rewrite its own code. A fresh named volume inherits
# this ownership; a volume created by an older root image needs a one-time chown (README).
RUN mkdir -p /data && chown -R node:node /data

VOLUME ["/data"]

EXPOSE 3000

ARG DEPLOY_SHA=unknown
ARG DEPLOY_BRANCH=unknown
ARG DEPLOY_DATE=unknown

ENV NODE_ENV=production \
    DATA_DIR=/data \
    PORT=3000 \
    DEPLOY_SHA=$DEPLOY_SHA \
    DEPLOY_BRANCH=$DEPLOY_BRANCH \
    DEPLOY_DATE=$DEPLOY_DATE

USER node

# Use tini as PID 1 for proper signal handling
ENTRYPOINT ["tini", "--"]
CMD ["node", "dist/server.js"]
