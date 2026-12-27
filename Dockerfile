# syntax=docker/dockerfile:1
# excalidraw-mcp: shared HTTPS MCP daemon + live canvas + headless export worker.
# Non-root runtime image; no browser, no Chromium, no system fonts required.

FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/package.json
COPY packages/daemon/package.json packages/daemon/package.json
COPY packages/export-worker/package.json packages/export-worker/package.json
COPY packages/browser/package.json packages/browser/package.json
COPY packages/obsidian/package.json packages/obsidian/package.json
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build

FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production \
    HOME=/home/excalidraw \
    EXCALIDRAW_MCP_DATA_DIR=/data
WORKDIR /app

# openssl is only used by `cert`/`doctor` (certificate generation/inspection).
RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl \
    && rm -rf /var/lib/apt/lists/*

# Production dependencies only (ws, @resvg/resvg-js, lz-string and their deps).
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/package.json
COPY packages/daemon/package.json packages/daemon/package.json
COPY packages/export-worker/package.json packages/export-worker/package.json
COPY packages/browser/package.json packages/browser/package.json
COPY packages/obsidian/package.json packages/obsidian/package.json
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

# Built artifacts: daemon CLI, browser UI (incl. self-hosted fonts/locales),
# export worker and its bundled fonts. The daemon discovers both automatically.
COPY --from=build /app/packages/daemon/dist packages/daemon/dist
COPY --from=build /app/packages/browser/dist packages/browser/dist
COPY --from=build /app/packages/export-worker/dist packages/export-worker/dist
COPY --from=build /app/packages/export-worker/fonts packages/export-worker/fonts
COPY --from=build /app/packages/obsidian/dist packages/obsidian/dist
COPY LICENSE NOTICE README.md config.example.json ./

# uid/gid 10001 is unprivileged and deterministic across hosts.
RUN mkdir -p /data /drawings /home/excalidraw \
    && chown -R 10001:10001 /data /drawings /home/excalidraw /app \
    && chmod 0755 /app/packages/daemon/dist/cli.js
USER 10001:10001

# /data/config.json should set dataDir=/data, workspace root(s) under /drawings,
# host 0.0.0.0 and tls.cert/key under /data/certs (generate once with `cert`).
EXPOSE 7823
VOLUME ["/data", "/drawings"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "const https=require('https');const p=process.env.EXCALIDRAW_MCP_PORT||7823;const r=https.get({host:'127.0.0.1',port:+p,path:'/healthz',rejectUnauthorized:false,timeout:4000},res=>{res.resume();process.exit(res.statusCode===200?0:1)});r.on('error',()=>process.exit(1));r.on('timeout',()=>{r.destroy();process.exit(1)})"
ENTRYPOINT ["node", "packages/daemon/dist/cli.js"]
CMD ["serve", "--config", "/data/config.json"]
