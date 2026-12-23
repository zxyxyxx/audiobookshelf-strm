ARG NUSQLITE3_DIR="/usr/local/lib/nusqlite3"
ARG NUSQLITE3_PATH="${NUSQLITE3_DIR}/libnusqlite3.so"

### STAGE 0: Build the portable React runtime with STRM customizations. ###
FROM --platform=$BUILDPLATFORM node:24.22.3-bookworm-slim AS build-client
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && npm install -g pnpm@12.11.2
WORKDIR /client
COPY package.json ./
COPY scripts/build-strm-client.js scripts/strm-react.patch ./scripts/
RUN node scripts/build-strm-client.js

# Apply the default base path at build time, so a container with the default
# ROUTER_BASE_PATH doesn't rewrite .next at startup.
RUN ROUTER_BASE_PATH=/audiobookshelf node --input-type=module -e "\
  const m = await import('/client/client-react/scripts/rewriteBuildBasePath.mjs'); \
  if (!m.rewriteBuildBasePath('/client/client-react/.next', m.getConfiguredBasePath())) throw new Error('Base path was not applied');"

### STAGE 1: Compile server on the builder CPU (avoid QEMU SIGILL from tsc on arm64) ###
FROM --platform=$BUILDPLATFORM node:24.22.3-alpine AS compile-server

WORKDIR /server
COPY index.js package* tsconfig.server.json /server
COPY /server /server/server
RUN npm ci --include=dev --ignore-scripts && npm run build:server

### STAGE 2: Install native server deps for the target arch ###
FROM node:24.22.3-alpine AS build-server

ARG NUSQLITE3_DIR
ARG TARGETPLATFORM

ENV NODE_ENV=production

RUN apk add --no-cache --update \
  curl \
  make \
  python3 \
  g++ \
  unzip

WORKDIR /server
COPY index.js package* /server
COPY /server /server/server
COPY --from=compile-server /server/dist-server /server/dist-server

RUN case "$TARGETPLATFORM" in \
  "linux/amd64") \
  curl -L -o /tmp/library.zip "https://github.com/mikiher/nunicode-sqlite/releases/download/v1.2/libnusqlite3-linux-musl-x64.zip" ;; \
  "linux/arm64") \
  curl -L -o /tmp/library.zip "https://github.com/mikiher/nunicode-sqlite/releases/download/v1.2/libnusqlite3-linux-musl-arm64.zip" ;; \
  *) echo "Unsupported platform: $TARGETPLATFORM" && exit 1 ;; \
  esac && \
  unzip /tmp/library.zip -d $NUSQLITE3_DIR && \
  rm /tmp/library.zip

RUN npm ci --omit=dev

### STAGE 3: Create minimal runtime image ###
FROM node:24.22.3-alpine

ARG NUSQLITE3_DIR
ARG NUSQLITE3_PATH

# Build metadata, injected by build-strm-image.yml so /status and the
# startup log can report exactly which upstream release + commit this is.
ARG GIT_SHA=""
ARG UPSTREAM_TAG=""
ARG BUILD_TIME=""

LABEL org.opencontainers.image.title="Audiobookshelf STRM Plus" \
      org.opencontainers.image.source="https://github.com/zxyxyxx/audiobookshelf-strm" \
      org.opencontainers.image.version="${UPSTREAM_TAG}" \
      org.opencontainers.image.revision="${GIT_SHA}"


RUN apk add --no-cache --update \
  tzdata \
  ffmpeg \
  tini

WORKDIR /app

# Keep .next writable for any user: Next writes its image cache to .next/cache,
# and a custom ROUTER_BASE_PATH is applied at startup. If .next/cache can't be
# written to, the client turns off Next's disk caches.
COPY --from=build-client /client/client-react /app/client-react
RUN chmod -R a+rwX /app/client-react/.next
COPY --from=build-server /server/dist-server /app/dist-server
COPY --from=build-server /server/package.json /app/package.json
COPY --from=build-server /server/node_modules /app/node_modules
COPY --from=build-server ${NUSQLITE3_PATH} ${NUSQLITE3_PATH}

EXPOSE 80

ENV STRM_GIT_SHA=${GIT_SHA}
ENV STRM_UPSTREAM_TAG=${UPSTREAM_TAG}
ENV STRM_BUILD_TIME=${BUILD_TIME}

ENV PORT=80
ENV NODE_ENV=production
ENV CONFIG_PATH="/config"
ENV METADATA_PATH="/metadata"
ENV SOURCE="docker"
ENV REACT_CLIENT_PATH="/app/client-react"
ENV NUSQLITE3_DIR=${NUSQLITE3_DIR}
ENV NUSQLITE3_PATH=${NUSQLITE3_PATH}

ENTRYPOINT ["tini", "--"]
CMD ["node", "dist-server/index.js"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 80) + '/healthcheck').then(function (r) { process.exit(r.ok ? 0 : 1) }).catch(function () { process.exit(1) })"
