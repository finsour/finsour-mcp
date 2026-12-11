# The FinSour MCP server in remote mode (Streamable HTTP), as one small container.
#
# BUILD FROM THIS FOLDER. `@finsour/sdk` is a normal dependency installed from the npm registry, so the build context is
# this folder alone:
#
#   docker build -t finsour-mcp:1.0.0 .
#
# or `npm run docker:build`, which runs the same command and fills in the build arguments. `Dockerfile.dockerignore`
# (next to this file; BuildKit picks it up by name) keeps `node_modules`, `dist`, `.git` and the tests out.
#
# THE BASE IMAGE IS PINNED BY VERSION, NOT BY DIGEST, because a digest has to be read from the registry on the day and
# this file was written without one. At release, replace the default below with `node:22.17-alpine@sha256:<digest>`
# (`docker buildx imagetools inspect node:22.17-alpine`) so a rebuild cannot change under the tag. The patch level of
# 22.17 still moves under the tag until then, and `.nvmrc` names 22.17.1.
#
# The three stages, and why there are three:
#   build    installs everything and builds the server. The compiler and bundler stay in this stage.
#   deps     installs PRODUCTION dependencies only.
#   runtime  copies `dist` and the production `node_modules`, and nothing else. No compiler, no tests, no source.

ARG NODE_IMAGE=node:22.17-alpine

# ---------------------------------------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS build
WORKDIR /work

# `--ignore-scripts`: no dependency runs code at install time. The bundler's binary comes from its platform package,
# not from a postinstall download, so nothing here needs a script.
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund

COPY tsconfig.json tsup.config.ts ./
COPY src ./src
RUN npm run build

# ---------------------------------------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS deps
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force

# ---------------------------------------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime

ARG VERSION=dev
ARG GIT_SHA=unknown

LABEL org.opencontainers.image.title="finsour-mcp" \
      org.opencontainers.image.description="FinSour MCP server, remote mode (Streamable HTTP)" \
      org.opencontainers.image.source="https://github.com/finsour/finsour-mcp" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${GIT_SHA}"

# Alpine's packages move under the tag; take the day's security fixes. (A cached layer would keep an old library, so a
# release build should run with --no-cache or --pull.)
RUN apk upgrade --no-cache

# FINSOUR_MCP_HOST=0.0.0.0: inside a container the server must listen on every interface or the published port reaches
# nothing. The code's own default is 127.0.0.1 (it sits behind a proxy); what keeps the port private is the publish
# address, `127.0.0.1:8787:8787` in deploy/compose.yaml, not this variable. Nothing else about the server's settings is
# decided here: every other FINSOUR_MCP_* variable keeps its default until the operator sets it (deploy/.env.example).
ENV NODE_ENV=production \
    FINSOUR_MCP_HOST=0.0.0.0

WORKDIR /app

# Everything is owned by root and read-only to the process: the server writes nothing to disk, so the container runs
# with a read-only root filesystem (deploy/compose.yaml). `node` is the unprivileged user the base image provides.
COPY --from=deps /app/package.json /app/package.json
COPY --from=deps /app/node_modules /app/node_modules
COPY --from=build /work/dist /app/dist

USER node

EXPOSE 8787

# No curl in the image: the probe is node's own fetch. /healthz answers 200 while the process runs, whatever the load,
# so a draining server (which answers /readyz 503) is not killed by its own health check. The port is read from the
# same variables the server reads, falling back to its default.
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "const p=process.env.FINSOUR_MCP_PORT||process.env.PORT||'8787';fetch('http://127.0.0.1:'+p+'/healthz',{signal:AbortSignal.timeout(4000)}).then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))"]

# `--http` starts remote mode from the environment; no other flag applies to it (src/contract.ts).
ENTRYPOINT ["node", "dist/cli.js"]
CMD ["--http"]
