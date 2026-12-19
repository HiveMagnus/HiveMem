ARG RUNTIME_IMAGE=ghcr.io/hivemagnus/hive-node-runtime:26.15.1-2@sha256:d9bfda0526b4d8f34c791f8e588aaba6bcacd3cfa4faed71d16f5392a5e40811
# Build on the Node major the runtime ships. Installs run with --ignore-scripts, so nothing compiles:
# @photostructure/sqlite loads its bundled N-API prebuild, which is ABI-stable across Node majors.
FROM node:26.15.0-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f AS build
WORKDIR /build
COPY . .
RUN npm --prefix ts-core ci --ignore-scripts && npm --prefix tooling/release ci --ignore-scripts && npm --prefix ts-core run build && npm --prefix ts-core prune --omit=dev --ignore-scripts

FROM ${RUNTIME_IMAGE}
USER root
ENV NODE_ENV=production HIVEMEM_TS_CORE_HOST=0.0.0.0 HIVE_AUTO_MIGRATE=false HIVE_AUTO_UPGRADE=false HIVE_UPDATE_CHECK=false HIVE_HOME=/data
RUN mkdir /data && chown node:node /data
WORKDIR /app
COPY --from=build --chown=node:node /build/ts-core/package.json /app/ts-core/package.json
COPY --from=build --chown=node:node /build/ts-core/node_modules /app/ts-core/node_modules
COPY --from=build --chown=node:node /build/ts-core/dist /app/ts-core/dist
COPY LICENSE NOTICE /app/
COPY scripts/container-health.mjs /app/healthcheck.mjs
ENV HIVE_HEALTH_URL=https://localhost:18790/v1/health/ready
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=5 CMD ["node", "/app/healthcheck.mjs"]
USER node
WORKDIR /app/ts-core
VOLUME ["/data"]
EXPOSE 18790
ENTRYPOINT ["node", "dist/src/cli.js"]
