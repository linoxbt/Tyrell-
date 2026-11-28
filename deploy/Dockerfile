# The hosted Tyrell service: one gateway (apps/service) that runs every hosted account's signer, control and
# sentinel. The image holds code only (and, optionally, an encrypted seed for the first account); every
# passphrase is sealed under TYRELL_SERVICE_SECRET on the volume. See apps/web/content/docs/guides/hosted-service.md.
FROM node:22-bookworm-slim
RUN corepack enable
WORKDIR /app
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 NEXT_TELEMETRY_DISABLED=1
COPY . .
RUN pnpm install --frozen-lockfile
ENV TYRELL_DATA_DIR=/data TYRELL_SEED_DIR=/app/seed
CMD ["node_modules/.bin/tsx", "apps/service/src/main.ts"]
