# AlgoHub — single-image production build (v10 deployment bundle)
#
# One container runs BOTH processes exactly like start.sh does on a VPS:
#   · Python engine  (engine/serve.py, internal :8111 — broker gateway + research math)
#   · Node API + web (server/index.js, :3000 — auth, risk engine, SQLite, static UI)
#
# Zero npm dependencies and Python stdlib only, so the image is a thin runtime —
# no build step, no node_modules, nothing downloaded at build time beyond apt.
#
# Build & run (from the repo root):
#   docker build -f deploy/Dockerfile -t algohub:v10 .
#   docker run -d --name algohub -p 3000:3000 \
#     -v /opt/algohub/data:/opt/algohub/data \
#     --env-file /opt/algohub/.env algohub:v10
# or use deploy/docker-compose.yml (recommended — adds the nginx TLS edge).

FROM python:3.12-slim

LABEL org.opencontainers.image.title="AlgoHub" \
      org.opencontainers.image.description="Self-hosted multi-broker algo trading workspace — zero npm dependencies (node:http + node:sqlite + node:crypto), Python stdlib engine" \
      org.opencontainers.image.version="10.0.0"

# Node 22 from NodeSource (node:sqlite needs Node ≥ 22.5); curl only for the setup script
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl gnupg \
    && install -d -m 0755 /etc/apt/keyrings \
    && curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg \
    && echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" > /etc/apt/sources.list.d/nodesource.list \
    && apt-get update && apt-get install -y --no-install-recommends nodejs \
    && apt-get clean && rm -rf /var/lib/apt/lists/*

# non-root runtime user; /opt/algohub/data is the ONLY writable path (SQLite lives there)
RUN useradd --create-home --shell /usr/sbin/nologin algohub \
    && mkdir -p /opt/algohub/data && chown -R algohub:algohub /opt/algohub

WORKDIR /opt/algohub
COPY --chown=algohub:algohub server/ server/
COPY --chown=algohub:algohub engine/ engine/
COPY --chown=algohub:algohub web/ web/
COPY --chown=algohub:algohub scripts/deploy-start.mjs scripts/deploy-start.mjs
COPY --chown=algohub:algohub package.json package.json
COPY --chown=algohub:algohub start.sh start.sh

USER algohub

# persistent state — mount a volume/dock here: -v /opt/algohub/data:/opt/algohub/data
VOLUME ["/opt/algohub/data"]

# engine first (ENGINE_PORT), Node second (it spawns/health-checks the engine via start.sh)
ENV PORT=3000 \
    ENGINE_PORT=8111 \
    ENGINE_URL=http://127.0.0.1:8111 \
    DATA_DIR=/opt/algohub/data \
    PYTHONUNBUFFERED=1

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["/bin/bash", "./start.sh"]
