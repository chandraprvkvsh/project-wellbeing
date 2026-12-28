# Native encrypted persistence; pin includes the gocryptfs directory-fsync fix (#1033).
FROM golang:1.25-bookworm AS crypto
RUN apt-get update && apt-get install -y --no-install-recommends git libssl-dev && rm -r /var/lib/apt/lists/*
WORKDIR /src
RUN git init && git remote add origin https://github.com/rfjakob/gocryptfs.git \
 && git fetch --depth 1 origin 842af4463989ee6808d397433e9aba8517e49c89 \
 && git checkout --detach FETCH_HEAD \
 && CGO_ENABLED=0 go build -tags without_openssl -trimpath -o /gocryptfs .

FROM node:22-bookworm-slim AS node
FROM node AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund
FROM deps AS build
COPY . .
# A source checkout may have a restrictive umask (for example 077). Normalize copied source before
# building; pruning dependencies avoids an expensive overlay copy of node_modules.
RUN find . -path ./node_modules -prune -o -type f -exec chmod a+r {} + -o -type d -exec chmod a+rx {} +
ENV NEXT_TELEMETRY_DISABLED=1 NEXT_PUBLIC_SECURE_MODE=1
RUN npm run build

FROM pgvector/pgvector:pg17 AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends fuse3 libfuse2 util-linux ca-certificates \
 && rm -r /var/lib/apt/lists/* \
 && groupadd -g 1000 app && useradd -u 1000 -g app -M app \
 && mkdir -p /app /vault /run/private /run/postgresql /app/.next/cache \
 && chmod 000 /run/private && echo user_allow_other >> /etc/fuse.conf
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=crypto /gocryptfs /usr/local/bin/gocryptfs
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/.next ./.next
COPY --from=build /app/package.json /app/next.config.ts /app/tsconfig.json ./
COPY --from=build /app/src ./src
COPY --from=build /app/scripts ./scripts
COPY --from=build /app/migrations ./migrations
COPY --from=build /app/prompts ./prompts
COPY --from=build /app/skills ./skills
COPY --from=build /app/public ./public
COPY docker/secure /secure
RUN chmod -R a+rX /secure
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOME=/tmp SECURE_MODE=true AI_PROVIDER=ollama \
 DATA_DIR=/run/private/data KNOWLEDGE_DIR=/run/private/knowledge \
 DATABASE_URL=postgres://wellbeing@localhost/wellbeing?host=/run/postgresql
EXPOSE 8080
ENTRYPOINT ["node", "/secure/gateway.mjs"]
