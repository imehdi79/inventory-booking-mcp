# syntax=docker/dockerfile:1.7
#
# AI booking assistant image. It holds both packages of the workspace:
#   /app/dist/            the MCP server (root package), started by the assistant over stdio
#   /app/assistant/dist/  the assistant's HTTP server and chat page
#
# Build:  docker build -t inventory-booking-assistant .
# Run:    docker run --rm -p 3000:3000 -e LLM_PROVIDER=scripted inventory-booking-assistant
#         (scripted needs no API key; see docker-compose.yml for the full set of settings)
#
# Runtime environment (all optional; secrets are passed at run time and never baked in):
#   LLM_PROVIDER           anthropic (default) | openai | scripted (offline, no key)
#   LLM_MODEL              model id for the provider, e.g. claude-opus-5-5
#   LLM_EFFORT             effort for Claude models, e.g. low
#   ANTHROPIC_API_KEY      secret, needed for LLM_PROVIDER=anthropic. Pass with -e or an env file.
#   OPENAI_API_KEY, OPENAI_BASE_URL   for LLM_PROVIDER=openai
#   BOOKING_API_URL        hotel booking engine, default https://booking-api.mehdify.com
#   INVENTORY_API_URL      inventory engine, default https://inventory-api.mehdify.com
#   BOOKING_USER, INVENTORY_USER      who the MCP server acts as (operator choice)
#   BOOKING_WRITES         hold_room / confirm_booking; disabled unless set to "enabled"
#   BOOKING_PAYMENT_TOKEN  what confirm_booking charges (tok_ok on the demo engine)
#   MCP_SERVER_COMMAND     how the assistant starts the MCP server; set below to the absolute path
#   ASSISTANT_TIMEZONE     resolves "next Friday", default Europe/Berlin
#   MAX_TOOL_STEPS         tool calls per turn, default 8
#   PORT                   HTTP port, default 3000

ARG NODE_VERSION=22

# ---------------------------------------------------------------------------------------------
# base: Node with pnpm through corepack (version from package.json "packageManager")
# ---------------------------------------------------------------------------------------------
FROM node:${NODE_VERSION}-slim AS base
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    CI=true
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY assistant/package.json assistant/

# Note on the optional "ca" secret used by the install steps below: it is for builds behind a
# TLS-intercepting proxy only (docker build --secret id=ca,src=/path/to/ca.pem). When no such
# secret is given, /run/secrets/ca does not exist and the step runs exactly as without it.
# Nothing from the secret ends up in a layer.

# ---------------------------------------------------------------------------------------------
# build: all dependencies, then compile both packages
# ---------------------------------------------------------------------------------------------
FROM base AS build
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    --mount=type=secret,id=ca,required=false \
    if [ -f /run/secrets/ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/ca; fi; \
    pnpm config set store-dir /pnpm/store && \
    pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY assistant/tsconfig.json assistant/tsconfig.build.json assistant/
COPY assistant/src ./assistant/src
RUN pnpm build \
 && pnpm --filter @inventory-booking/assistant build \
 # tsc does not copy the static chat page; copy it unless the assistant build already did.
 && if [ ! -f assistant/dist/web/index.html ]; then mkdir -p assistant/dist/web && cp -r assistant/src/web/. assistant/dist/web/; fi \
 && test -f dist/index.js \
 && test -f assistant/dist/main.js

# ---------------------------------------------------------------------------------------------
# prod-deps: runtime dependencies only, for both packages
# ---------------------------------------------------------------------------------------------
FROM base AS prod-deps
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    --mount=type=secret,id=ca,required=false \
    if [ -f /run/secrets/ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/ca; fi; \
    pnpm config set store-dir /pnpm/store && \
    pnpm install --frozen-lockfile --prod --ignore-scripts

# ---------------------------------------------------------------------------------------------
# runtime
# ---------------------------------------------------------------------------------------------
FROM node:${NODE_VERSION}-slim AS runtime
ENV NODE_ENV=production \
    PORT=3000 \
    MCP_SERVER_COMMAND="node /app/dist/index.js" \
    BOOKING_WRITES=disabled
WORKDIR /app

# package.json files carry "type": "module", which the compiled ESM needs.
COPY --chown=node:node package.json ./
COPY --chown=node:node assistant/package.json assistant/
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=prod-deps --chown=node:node /app/assistant/node_modules ./assistant/node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/assistant/dist ./assistant/dist

USER node
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

CMD ["node", "assistant/dist/main.js"]
