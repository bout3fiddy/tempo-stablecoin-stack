FROM node:24.14.0-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci --no-audit --no-fund
COPY . .
ARG VITE_DEMOUSD_DEPLOYMENT
ARG MANIFEST_SHA256
RUN node --import tsx deploy/runtime/build-pin.ts && npm exec -- vite build web

FROM node:24.14.0-bookworm-slim
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/package.json /app/tsconfig.json /app/release.json ./
# Server reference checks import the browser review and wallet modules transitively.
# The build context allowlist excludes private inputs, test sources and prebuilt assets.
COPY --from=build /app/web ./web
COPY --from=build /app/server ./server
COPY --from=build /app/shared ./shared
COPY --from=build /app/db ./db
COPY --from=build /app/chain ./chain
COPY --from=build /app/deploy ./deploy
# Both service modules must import without starting. No manifest, DB, signer or network.
RUN --network=none node --import tsx --input-type=module -e \
  "await import('./server/main/index.ts'); await import('./server/main/protected.ts');"
ENV NODE_ENV=production npm_config_offline=true npm_config_cache=/tmp/npm
ENTRYPOINT ["/bin/sh", "deploy/start"]
