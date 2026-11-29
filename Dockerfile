FROM node:22-alpine AS builder
WORKDIR /app

COPY . .
RUN npm ci --ignore-scripts && npm run build -w @passhold/cli

FROM node:22-alpine

LABEL org.opencontainers.image.source="https://github.com/keyrook/passhold" \
      org.opencontainers.image.vendor="Keyrook" \
      org.opencontainers.image.licenses="GPL-3.0-or-later" \
      io.modelcontextprotocol.server.name="io.github.keyrook/passhold"

WORKDIR /app
COPY --from=builder --chown=node:node /app/apps/cli/dist/passhold.mjs /app/passhold.mjs
COPY --from=builder --chown=node:node /app/LICENSE /app/LICENSE

ENV NODE_ENV=production
USER node

ENTRYPOINT ["node", "/app/passhold.mjs", "mcp"]
