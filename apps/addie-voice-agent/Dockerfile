# Addie LiveKit voice worker (experimental). Its own image: the agent
# framework, ONNX runtime and model weights add roughly 1 GB and must not
# ride along in the main web/worker image.
#
#   fly deploy -c apps/addie-voice-agent/fly.toml apps/addie-voice-agent
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build \
  && npm run download-files \
  && npm prune --omit=dev

FROM node:24-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# Plugin model weights fetched at build time (Hugging Face cache).
COPY --from=build /root/.cache /root/.cache
# Exits 0 without LIVEKIT_* (inert); otherwise registers as agent "addie-voice".
CMD ["node", "dist/livekit-worker.js", "start"]
