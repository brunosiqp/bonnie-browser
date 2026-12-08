# Bonnie agent platform, server mode: the HTTP API, the CDP gateway and headless browser sessions.
# Build from the repository root:  docker build -f deploy/Dockerfile -t bonnie-platform .
FROM node:24-bookworm-slim AS build
WORKDIR /src
RUN corepack enable
COPY . .
# The desktop app and the test packages are not part of the server image.
RUN pnpm install --frozen-lockfile --filter "@bonnie/cli..." \
 && pnpm --filter "@bonnie/cli..." build

FROM node:24-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium ffmpeg fonts-liberation fonts-noto-color-emoji ca-certificates tini \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --create-home --uid 10001 bonnie \
 && mkdir /data && chown bonnie:bonnie /data
COPY --from=build --chown=bonnie:bonnie /src /app
USER bonnie
WORKDIR /app
ENV NODE_ENV=production \
    BONNIE_DATA_DIR=/data \
    BONNIE_HOST=0.0.0.0 \
    BONNIE_PORT=4780 \
    BONNIE_HEADLESS=1 \
    BONNIE_CHROMIUM=/usr/bin/chromium \
    BONNIE_CHROMIUM_ARGS="--no-sandbox --disable-dev-shm-usage --disable-gpu"
VOLUME /data
EXPOSE 4780
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4780/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
ENTRYPOINT ["tini", "--", "node", "packages/cli/dist/cli.js", "serve"]