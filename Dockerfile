# syntax=docker/dockerfile:1.7

# Multi-stage build for the CWM central service.
#
# better-sqlite3 ships prebuilt binaries for linux-x64 and linux-arm64
# (node_modules/better-sqlite3/prebuilds), so nothing here needs a compiler and the final
# image can stay on the slim base. @napi-rs/keyring uses the same mechanism.
#
# --ignore-scripts is required: better-sqlite3 sets `gypfile: false`, but npm does not
# record that field in package-lock.json, so `npm ci` (which builds from the lockfile
# alone) treats it as a node-gyp package and runs `node-gyp rebuild` — which fails on
# slim, since there is no Python. The prebuilds make that build unnecessary anyway.

ARG NODE_VERSION=24

FROM node:${NODE_VERSION}-slim AS build
WORKDIR /app

# Manifests first: dependency installation is cached across source-only changes.
COPY package.json package-lock.json ./
COPY apps/app-server/package.json apps/app-server/
COPY apps/web/package.json apps/web/
COPY apps/assistant/package.json apps/assistant/
COPY packages/contracts/package.json packages/contracts/
COPY packages/core/package.json packages/core/
COPY packages/runtime/package.json packages/runtime/
RUN npm ci --ignore-scripts --no-audit --no-fund

COPY tsconfig.json ./
COPY packages ./packages
COPY apps ./apps
RUN npm run build --workspace @code-workspace/app-server \
  && npm run build --workspace @code-workspace/web

FROM node:${NODE_VERSION}-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production

# Node 24 is required by the assistant; it also keeps the host service aligned with it.
LABEL org.opencontainers.image.title="CWM central service"

# Externalised native modules and the workspace packages resolved at runtime.
# @code-workspace/runtime is imported as bare specifiers from the bundle, and it is plain
# .ts source, so packages/ must ship as-is (Node 24 type-stripping resolves it).
# node_modules already carries @code-workspace/* links from the build stage; -f replaces
# them instead of nesting a link inside them.
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/packages ./packages
RUN ln -sfn ../../packages/contracts /app/node_modules/@code-workspace/contracts \
  && ln -sfn ../../packages/core /app/node_modules/@code-workspace/core \
  && ln -sfn ../../packages/runtime /app/node_modules/@code-workspace/runtime

# app-server resolves static assets as <projectRoot>/apps/web/dist.
COPY --from=build /app/apps/app-server/dist ./apps/app-server/dist
COPY --from=build /app/apps/app-server/package.json ./apps/app-server/package.json
COPY --from=build /app/apps/web/dist ./apps/web/dist

# SQLite persistence. Mount a volume here; CWM_PARENT defaults to it in compose.
ENV CWM_PARENT=/data/workbench
ENV CWM_PORT=46321
VOLUME ["/data/workbench"]

EXPOSE 46321
CMD ["node", "apps/app-server/dist/main.js"]
