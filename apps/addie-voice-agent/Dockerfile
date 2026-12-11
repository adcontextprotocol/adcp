# Addie LiveKit voice worker (experimental). Its own image: the agent
# framework, native inference binaries and model weights add roughly 500 MB
# and must not ride along in the main web/worker image.
#
#   fly deploy -c apps/addie-voice-agent/fly.toml apps/addie-voice-agent
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# The Silero VAD and end-of-turn weights ship inside @livekit/local-inference.
# Exits 0 without LIVEKIT_* (inert); otherwise registers as agent "addie-voice".
CMD ["node", "dist/livekit-worker.js", "start"]
