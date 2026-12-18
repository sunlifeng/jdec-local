# =============================================================================
# jdec-local Docker image — a self-contained Java decompiler (Web UI + MCP)
#
# Multi-stage build:
#   1. builder  — Node 20, npm ci, tsc, download engines, prune devDeps
#   2. runtime  — Node 20 + JRE (default-jre-headless), only dist + public + engines + prod deps
#
# The final image is ~350 MB and runs the Web UI on :8787 by default.
# Override the command to run the MCP server instead (see README).
#
# Build:
#   docker build -t jdec-local .
#
# Run (Web UI — visit http://localhost:8787):
#   docker run -p 8787:8787 jdec-local
#
# Run (MCP server for Claude Code / Cursor — stdio transport):
#   docker run -i --rm jdec-local node dist/index.js
# =============================================================================

# ---------------------------------------------------------------------------
# Stage 1: Build — compile TypeScript + download decompiler engines
# ---------------------------------------------------------------------------
FROM node:20-slim AS builder

WORKDIR /build

# Install curl for the engine download script
RUN apt-get update \
  && apt-get install -y --no-install-recommends curl ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# Copy dependency manifests first (better layer caching)
COPY package.json package-lock.json ./
RUN npm ci

# Copy source + build config
COPY tsconfig.json ./
COPY src/ ./src/

# Compile TypeScript → dist/
RUN npx tsc

# Copy the engine download script and fetch all 4 decompiler JARs (~7.6 MB total)
COPY scripts/download-engines.sh ./scripts/
RUN chmod +x scripts/download-engines.sh && bash scripts/download-engines.sh

# Prune devDependencies — we only need runtime deps in the final image
RUN npm prune --omit=dev

# ---------------------------------------------------------------------------
# Stage 2: Runtime — lean image with Node + JRE
# ---------------------------------------------------------------------------
FROM node:20-slim AS runtime

# Install Java 17+ JRE (needed to run the decompiler engine JARs).
# default-jre-headless on Debian bookworm = OpenJDK 17, which satisfies all engines.
RUN apt-get update \
  && apt-get install -y --no-install-recommends default-jre-headless \
  && rm -rf /var/lib/apt/lists/*

# Verify Java is available
RUN java -version

WORKDIR /app

# Copy only what the runtime needs:
#   dist/            — compiled JavaScript
#   src/web/public/  — static UI files (index.html, etc.)
#   engines/         — the 4 decompiler JARs
#   node_modules/    — production dependencies (pruned in builder)
#   package.json     — for module resolution
COPY --from=builder /build/dist/ ./dist/
COPY --from=builder /build/src/web/public/ ./src/web/public/
COPY --from=builder /build/engines/ ./engines/
COPY --from=builder /build/node_modules/ ./node_modules/
COPY --from=builder /build/package.json ./

# Environment defaults — the Web UI binds to all interfaces so it's reachable
# from outside the container. Override with -e JDEC_WEB_PORT=... etc.
ENV JDEC_ENGINES_DIR=/app/engines \
    JDEC_WEB_HOST=0.0.0.0 \
    JDEC_WEB_PORT=8787 \
    NODE_ENV=production

EXPOSE 8787

# Health check using Node's built-in fetch (no curl needed in runtime image)
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://localhost:8787/api/health').then(r=>r.ok?process.exit(0):process.exit(1)).catch(()=>process.exit(1))" || exit 1

# Default: run the Web UI server.
# Override with: docker run ... jdec-local node dist/src/index.js  (for MCP stdio)
#
# NOTE: tsconfig uses rootDir="." so the output preserves the src/ prefix:
#   src/web/main.ts → dist/src/web/main.js
#   src/index.ts    → dist/src/index.js
CMD ["node", "dist/src/web/main.js"]
