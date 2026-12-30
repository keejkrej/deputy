FROM node:26.13.1-bookworm-slim AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1 DEPUTY_STAGED_RELEASE=1
COPY package.json package-lock.json ./
RUN npm ci --include=dev --no-audit --no-fund
COPY . .
RUN node scripts/release-build.mjs && test -s t3-connect/bundle/client.mjs && npm run assets && npm run build:eve && npm run build:web \
    && npm prune --omit=dev --no-audit --no-fund \
    && rm -rf .eve/cache apps/web/.next/cache

FROM node:26.13.1-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
COPY --from=build --chown=node:node /app ./
# Railway mounts a root-owned volume. The launcher drops privileges before starting the application processes.
CMD ["node", "scripts/start.mjs"]
