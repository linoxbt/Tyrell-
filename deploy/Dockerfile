# One always-on Tyrell server: signer, control (with the hosted console's view API) and the sentinel.
# The image holds code and an encrypted seed only; passphrases arrive as platform secrets (scripts/serve.ts).
FROM node:22-bookworm-slim
RUN corepack enable
WORKDIR /app
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 NEXT_TELEMETRY_DISABLED=1
COPY . .
RUN pnpm install --frozen-lockfile
ENV TYRELL_HOME=/data/tyrell TYRELL_SEED_DIR=/app/seed
CMD ["node_modules/.bin/tsx", "scripts/serve.ts"]
