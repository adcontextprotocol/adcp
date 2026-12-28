FROM node:24.22.1-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205 AS builder

# Set working directory
WORKDIR /app

# Copy package files
COPY package*.json ./

# Install ALL dependencies (including dev dependencies for TypeScript build)
RUN npm ci --ignore-scripts

# Copy source code
COPY . .

# Build the TypeScript server (increase heap for large tsc compilation)
RUN NODE_OPTIONS=--max-old-space-size=4096 npm run build

# Preserve every immutable release path and byte while storing identical files
# only once. COPY carries these hard links into the final image. Mutable latest
# output is excluded so rebuilding it cannot change a released artifact.
RUN node scripts/deduplicate-runtime-artifacts.cjs

# Historical releases remain immutable in git and in the public R2 artifact
# CDN. Fly retains every hosted compliance bundle, configured docs snapshot and
# required schema bundle. A superseded prerelease (its GA is published and no
# docs snapshot, schema alias or training bundle names it) leaves the image;
# hosted grading refuses it by name and points at the GA line and the CDN copy.
# Versioned protocol tarball bodies are offloaded only after byte
# verification against the CDN; a required release's archive that R2 does not
# list yet stays local, and every sidecar plus a discovery inventory stays local.
# Prune only the builder copy, never Git records.
FROM builder AS runtime-artifacts
RUN node scripts/prune-runtime-artifacts.cjs --offload-protocol \
 && DOCS_SMOKE_APP_ROOT=/app node scripts/smoke-docs-index-runtime.mjs \
 && HOSTED_COMPLIANCE_SMOKE_APP_ROOT=/app node scripts/smoke-hosted-compliance-runtime.mjs

# Pre-clone external repos in parallel, then strip .git metadata.
# Only markdown files are indexed at runtime so .git dirs are dead weight.
# IMPORTANT: Keep in sync with EXTERNAL_REPOS in server/src/addie/mcp/external-repos.ts
FROM alpine:3.19 AS repos
ARG SKIP_PRECLONE_REPOS=false

RUN if [ "$SKIP_PRECLONE_REPOS" = "true" ]; then \
      echo "Skipping git install for local repo-cache build"; \
    else \
      apk add --no-cache git \
      && git config --global http.version HTTP/1.1; \
    fi

WORKDIR /repos

# Bust the Docker layer cache for the clone step on every deploy.
# Without this, the clone script layer is cached indefinitely because its
# content never changes, causing search_repos to serve stale repo content.
# Deployment builds pass a unique value (commit SHA plus run ID) via
# --build-arg REPOS_CACHE_BUST=...; this RUN must stay before the clone step.
# Builds that omit it keep the static default and may reuse cached clones.
ARG REPOS_CACHE_BUST=static
RUN echo "$REPOS_CACHE_BUST" > /tmp/_cachebust && rm /tmp/_cachebust

COPY <<'CLONE' /repos/clone.sh
#!/bin/sh
set -e
clone_repo() {
  branch="$1"
  url="$2"
  dir="$3"
  attempt=1
  while [ "$attempt" -le 3 ]; do
    rm -rf "$dir"
    if git clone --depth=1 --branch "$branch" "$url" "$dir"; then
      return 0
    fi
    echo "Clone failed for $dir (attempt $attempt/3), retrying..." >&2
    attempt=$((attempt + 1))
    sleep 2
  done
  echo "ERROR: clone failed for $dir after 3 attempts" >&2
  return 1
}
fail=0
pids=""
batch_count=0
wait_batch() {
  for pid in $pids; do wait "$pid" || fail=1; done
  pids=""
  batch_count=0
}
run_clone() {
  clone_repo "$1" "$2" "$3" &
  pids="$pids $!"
  batch_count=$((batch_count + 1))
  if [ "$batch_count" -ge 4 ]; then
    wait_batch
  fi
}
run_clone main https://github.com/adcontextprotocol/adcp.git adcp
run_clone main https://github.com/prebid/salesagent.git salesagent
run_clone main https://github.com/adcontextprotocol/signals-agent.git signals-agent
run_clone main https://github.com/adcontextprotocol/adcp-client.git adcp-client
run_clone main https://github.com/adcontextprotocol/adcp-client-python.git adcp-client-python
run_clone main https://github.com/adcontextprotocol/adcp-go.git adcp-go
run_clone main https://github.com/a2aproject/A2A.git a2a
run_clone main https://github.com/a2aproject/a2a-samples.git a2a-samples
run_clone main https://github.com/modelcontextprotocol/modelcontextprotocol.git mcp-spec
run_clone main https://github.com/modelcontextprotocol/typescript-sdk.git mcp-typescript-sdk
run_clone main https://github.com/modelcontextprotocol/python-sdk.git mcp-python-sdk
run_clone main https://github.com/modelcontextprotocol/servers.git mcp-servers
run_clone main https://github.com/IABTechLab/agentic-rtb-framework.git iab-artf
run_clone main https://github.com/IABTechLab/user-context-protocol.git iab-ucp
run_clone main https://github.com/InteractiveAdvertisingBureau/openrtb2.x.git iab-openrtb2
run_clone main https://github.com/InteractiveAdvertisingBureau/openrtb.git iab-openrtb3
run_clone main https://github.com/InteractiveAdvertisingBureau/AdCOM.git iab-adcom
run_clone main https://github.com/InteractiveAdvertisingBureau/OpenDirect.git iab-opendirect
run_clone main https://github.com/InteractiveAdvertisingBureau/Global-Privacy-Platform.git iab-gpp
run_clone master https://github.com/InteractiveAdvertisingBureau/GDPR-Transparency-and-Consent-Framework.git iab-tcf
run_clone master https://github.com/InteractiveAdvertisingBureau/USPrivacy.git iab-usprivacy
run_clone main https://github.com/IABTechLab/uid2docs.git iab-uid2-docs
run_clone master https://github.com/InteractiveAdvertisingBureau/vast.git iab-vast
run_clone main https://github.com/IABTechLab/adscert.git iab-adscert
run_clone master https://github.com/prebid/Prebid.js.git prebid-js
run_clone master https://github.com/prebid/prebid-server.git prebid-server
run_clone master https://github.com/prebid/prebid.github.io.git prebid-docs
run_clone main https://github.com/langchain-ai/langgraph.git langgraph
wait_batch
if [ "$fail" -eq 1 ]; then
  echo "ERROR: one or more clones failed" >&2
  exit 1
fi
find /repos -name ".git" -type d -exec rm -rf {} +
# Verify no .git dirs survived
remaining=$(find /repos -name ".git" -type d | wc -l)
if [ "$remaining" -gt 0 ]; then
  echo "ERROR: $remaining .git dirs remain after stripping" >&2
  exit 1
fi
# Git repositories can contain tracked symbolic links. Remove every link before
# the cache is copied into the runtime image; runtime indexing independently
# enforces the same no-link boundary.
find /repos -type l -exec rm -f {} +
remaining_links=$(find /repos -type l | wc -l)
if [ "$remaining_links" -gt 0 ]; then
  echo "ERROR: $remaining_links symbolic links remain after sanitizing" >&2
  exit 1
fi
rm /repos/clone.sh
# Only markdown/MDX files are indexed by search_repos at runtime. Keep this
# in sync with EXTERNAL_REPOS indexPatterns if non-markdown sources are added.
find /repos -type f ! \( -name "*.md" -o -name "*.mdx" \) -delete
# AdCP's indexPatterns only include README.md, CHANGELOG.md and docs/**.
# Its released dist/docs snapshots otherwise add hundreds of MiB of unindexed
# duplicates to this cache. Public release artifacts remain in /app/dist.
find /repos/adcp -type f ! \( -path "/repos/adcp/docs/*" -o -path "/repos/adcp/README.md" -o -path "/repos/adcp/CHANGELOG.md" \) -delete
find /repos -type d -empty -delete
CLONE

# hadolint ignore=DL3003
RUN if [ "$SKIP_PRECLONE_REPOS" = "true" ]; then \
      echo "Skipping external repo preclone for local build"; \
      rm /repos/clone.sh; \
    else \
      sh /repos/clone.sh; \
    fi

# Production stage
FROM node:24.22.1-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205

WORKDIR /app

# unzip is used by the Tranco ingestion path at runtime. Alpine bundled it via
# busybox; Debian slim does not. ca-certificates is present in the base image
# but reinstalled here as belt-and-suspenders for TLS trust. The upgrade picks
# up Debian security fixes published after the pinned base image was built
# (apt 2.6.2 and tzdata 2026f are newer than the ones in this digest).
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends \
 && apt-get install -y --no-install-recommends unzip ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# The npm bundled with Node 24.22.1 (11.19.1) ships vulnerable copies of
# undici, ip-address, brace-expansion and postcss-selector-parser. Replace it
# with a release that bundles fixed versions before it installs the app.
RUN npm install -g npm@11.21.3 \
 && npm cache clean --force

COPY package*.json ./

# --ignore-scripts blocks arbitrary postinstall lifecycle scripts from the full
# dep tree; native deps are rebuilt explicitly per-package.
RUN npm ci --omit=dev --ignore-scripts \
 && npm rebuild sharp \
 && npm cache clean --force

# Copy built files from builder. Runtime assets under server/src/** (JSON
# format catalogs, SQL migrations, Addie rule markdown, etc.) are mirrored
# into dist/ by scripts/copy-server-assets.cjs during `npm run build`, so
# `COPY ... /dist` is sufficient — no per-directory asset lines needed here.
# Adding an asset to server/src/** is a one-place change.
COPY --from=runtime-artifacts /app/dist ./dist
COPY --from=builder /app/server/public ./server/public
COPY --from=builder /app/static ./static
COPY --from=builder /app/docs ./docs
# Addie's version-aware docs search derives its public version/snapshot mapping
# from the same Mintlify configuration used by the docs site.
COPY --from=builder /app/docs.json ./docs.json

# The reporting-subscription coverage reference model and its pinned tzdata.
# The training agent computes subscription obligations with it
# (server/src/training-agent/reporting-coverage-model.ts).
COPY --from=builder /app/scripts/reference/reporting-coverage ./scripts/reference/reporting-coverage

# Skill docs read at runtime by Addie's ask_about_adcp_task / call_adcp_task loader.
COPY --from=builder /app/skills ./skills

# Shared agent-infrastructure read at Addie prompt-assembly time (rules/index.ts)
# and by the triage routines. These are committed repo files; without them,
# loadRules() silently degrades.
COPY --from=builder /app/.agents ./.agents
COPY --from=builder /app/.claude/agents ./.claude/agents

# Re-run the compiled runtime-asset guard after final-image assembly. The
# builder check catches source-vs-dist path drift; this check also catches a
# missing COPY or .dockerignore regression before the image can deploy.
RUN npm run verify:training-agent-runtime

# Copy pre-cloned repos (warm cache for Addie)
COPY --from=repos /repos ./.addie-repos

# Fly unpacks images onto an 8 GiB root filesystem. Reserve space for the
# base image and runtime writes; preserve the current application ceiling.
RUN app_mib=$(du -sm /app | cut -f1) \
 && echo "Runtime application size: ${app_mib} MiB (limit: 7424 MiB)" \
 && test "$app_mib" -le 7424

# Set environment variables
ENV NODE_ENV=production
ENV PORT=8080
ENV TZ=UTC
# Repos are pre-cloned in the image and stripped of .git metadata above.
# The runtime image does not install git, so disabling this without adding git
# will make external repo indexing fall back to the baked cache or skip sync.
ENV SKIP_REPO_SYNC=true

# Expose port
EXPOSE 8080

# Start the server
CMD ["node", "dist/index.js"]
