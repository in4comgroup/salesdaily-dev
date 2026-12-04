# syntax=docker/dockerfile:1.7
FROM node:22-bookworm-slim AS builder
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
RUN corepack enable && corepack prepare pnpm@10.34.6 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,target=/pnpm/store pnpm install --store-dir /pnpm/store --frozen-lockfile
COPY . .
ARG NEXT_PUBLIC_APP_URL
ENV NEXT_PUBLIC_APP_URL=${NEXT_PUBLIC_APP_URL}
# Import-time SDK configuration for page collection. Runtime credentials come from crm-env.
RUN test -n "$NEXT_PUBLIC_APP_URL" && pnpm db:check && pnpm exec next typegen && \
    NODE_OPTIONS=--max-old-space-size=6500 pnpm exec tsc --noEmit && \
    NYLAS_API_KEY=build-placeholder BETTER_AUTH_SECRET=build-only-placeholder-secret-for-next-build \
    DATABASE_URL=postgresql://build@localhost/build pnpm build
RUN node scripts/migrations/package.cjs /app/migration-runtime/node_modules

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOSTNAME=0.0.0.0 PORT=3000
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg poppler-utils poppler-data && rm -rf /var/lib/apt/lists/*
COPY --from=builder --chown=1001:1001 /app/.next/standalone ./
COPY --from=builder --chown=1001:1001 /app/public ./public
COPY --from=builder --chown=1001:1001 /app/.next/static ./.next/static
COPY --from=builder --chown=1001:1001 /app/migration-runtime ./migration-runtime
COPY --from=builder --chown=1001:1001 /app/scripts/migrations/run.cjs ./migration-runtime/run.cjs
COPY --from=builder --chown=1001:1001 /app/migrations ./migrations
# The existing Kubernetes Deployment runs as 1001:1001.
USER 1001:1001
EXPOSE 3000
CMD ["node", "server.js"]
