# Project Wellbeing — web app image. Built by `docker compose build` (see docker-compose.yml).
# Node is pinned to the 22 LTS major; the image is architecture-neutral (amd64 + arm64, no native pinning).
FROM node:22-bookworm-slim AS base
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1

FROM base AS deps
COPY package.json package-lock.json ./
# BuildKit cache mount: repeat builds reuse the npm download cache instead of re-fetching.
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund

FROM deps AS build
COPY . .
RUN npm run build

FROM base AS runtime
# HOME=/tmp so tools that want a writable home work for ANY uid (compose runs the container as the host user).
ENV NODE_ENV=production HOME=/tmp
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/.next ./.next
COPY --from=build /app/package.json /app/next.config.ts /app/tsconfig.json ./
COPY --from=build /app/src ./src
COPY --from=build /app/scripts ./scripts
COPY --from=build /app/migrations ./migrations
COPY --from=build /app/prompts ./prompts
COPY --from=build /app/skills ./skills
COPY --from=build /app/public ./public
COPY --from=build /app/knowledge/manifest.yaml ./knowledge/manifest.yaml
COPY docker/entrypoint.sh /entrypoint.sh
# `sed` strips CRs so a Windows checkout (CRLF) can never break the shebang; dirs are world-writable so the
# container works whatever uid it is started with (bind mounts bring their own host ownership).
RUN sed -i 's/\r$//' /entrypoint.sh \
 && chmod 755 /entrypoint.sh \
 && mkdir -p /app/.next/cache /app/data /app/knowledge \
 && chmod -R a+rwX /app/.next/cache /app/data /app/knowledge
USER node
EXPOSE 3000
ENTRYPOINT ["/entrypoint.sh"]
