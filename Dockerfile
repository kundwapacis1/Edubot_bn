# syntax=docker/dockerfile:1.7
# EduBot API image. Stages:
#   deps     every dependency from package-lock.json (npm ci)
#   dev      development server (tsc --watch + node --watch), source mounted by docker-compose.dev.yml
#   build    compiled dist/ + generated Prisma Client; also used for one-off jobs (prisma migrate deploy, jest)
#   runtime  production: production dependencies only, compiled code, non-root, tini as PID 1 (default target)
#
# Debian slim (glibc), not Alpine: @node-rs/argon2 and the Prisma engines ship prebuilt linux-gnu binaries in the lockfile.
# No secret is ever copied into an image: configuration comes from the environment at run time.

FROM node:20-bookworm-slim AS base
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates tini \
 && rm -rf /var/lib/apt/lists/*
ENV NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false \
    NPM_CONFIG_AUDIT=false \
    CHECKPOINT_DISABLE=1
WORKDIR /app
RUN chown node:node /app
USER node

# ── all dependencies (reproducible: npm ci from the lockfile) ─────────────────────────────────────────────────────────
FROM base AS deps
COPY --chown=node:node package.json package-lock.json ./
RUN --mount=type=cache,target=/home/node/.npm,uid=1000,gid=1000 npm ci

# ── development ──────────────────────────────────────────────────────────────────────────────────────────────────────
FROM deps AS dev
ENV NODE_ENV=development
COPY --chown=node:node tsconfig.json tsconfig.build.json ./
COPY --chown=node:node prisma ./prisma
RUN npx prisma generate
COPY --chown=node:node scripts ./scripts
COPY --chown=node:node src ./src
COPY --chown=node:node test ./test
EXPOSE 3000
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "scripts/dev.mjs"]

# ── build (also the image for `migrate` and `backend-test`: it has the Prisma CLI and jest) ───────────────────────────
FROM deps AS build
COPY --chown=node:node tsconfig.json tsconfig.build.json ./
COPY --chown=node:node prisma ./prisma
RUN npx prisma generate
COPY --chown=node:node src ./src
RUN npm run build
COPY --chown=node:node test ./test
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["npx", "prisma", "migrate", "deploy"]

# ── production runtime (default target) ──────────────────────────────────────────────────────────────────────────────
FROM base AS runtime
ENV NODE_ENV=production
COPY --chown=node:node package.json package-lock.json ./
# Production dependencies only. --ignore-scripts: the Prisma Client is generated in `build` and copied below.
RUN --mount=type=cache,target=/home/node/.npm,uid=1000,gid=1000 npm ci --omit=dev --ignore-scripts
COPY --from=build --chown=node:node /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=build --chown=node:node /app/dist ./dist
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/v1/health').then(r=>r.json()).then(b=>process.exit(b.status==='ok'?0:1)).catch(()=>process.exit(1))"]
# tini forwards SIGTERM/SIGINT to Node and reaps zombies; the project's production start is `node dist/main.js`.
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/main.js"]
