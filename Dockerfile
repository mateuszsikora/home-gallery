# syntax=docker/dockerfile:1.7

FROM node:26.15.1-bookworm-slim AS build

WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends g++ make python3 \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json tsconfig.json tsconfig.base.json ./
COPY apps/admin/package.json apps/admin/package.json
COPY apps/frontend/package.json apps/frontend/package.json
COPY apps/server/package.json apps/server/package.json
COPY apps/telegram-bot/package.json apps/telegram-bot/package.json
COPY packages/api-client/package.json packages/api-client/package.json
COPY packages/config/package.json packages/config/package.json
COPY packages/shared-types/package.json packages/shared-types/package.json

RUN npm ci

COPY apps apps
COPY packages packages

RUN npm run build

FROM node:26.15.1-bookworm-slim AS production-dependencies

ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
COPY apps/admin/package.json apps/admin/package.json
COPY apps/frontend/package.json apps/frontend/package.json
COPY apps/server/package.json apps/server/package.json
COPY apps/telegram-bot/package.json apps/telegram-bot/package.json
COPY packages/api-client/package.json packages/api-client/package.json
COPY packages/config/package.json packages/config/package.json
COPY packages/shared-types/package.json packages/shared-types/package.json

RUN apt-get update \
  && apt-get install -y --no-install-recommends g++ make python3 \
  && npm ci --omit=dev \
  && apt-get purge -y --auto-remove g++ make python3 \
  && npm cache clean --force \
  && rm -rf /var/lib/apt/lists/*

# One image carries both Node applications. Compose runs the server and the
# Telegram bot from it as separate services, each with its own working
# directory and command, so they keep separate processes, lifecycles, and
# health checks and still talk to each other only through the HTTP API. The
# defaults below start the server.
FROM production-dependencies AS app

# Converts uploaded videos. The distribution package receives security updates,
# which a static build would not.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg \
  && rm -rf /var/lib/apt/lists/*

ARG BUILD_VERSION=0.0.0
ENV HOME_GALLERY_VERSION=${BUILD_VERSION}

COPY --from=build /app/packages/api-client/dist packages/api-client/dist
COPY --from=build /app/packages/config/dist packages/config/dist
COPY --from=build /app/packages/shared-types/dist packages/shared-types/dist
COPY --from=build /app/apps/server/dist apps/server/dist
COPY --from=build /app/apps/telegram-bot/dist apps/telegram-bot/dist

RUN mkdir -p /var/lib/home-gallery && chown node:node /var/lib/home-gallery

USER node
WORKDIR /app/apps/server
EXPOSE 3012

CMD ["node", "dist/main.js"]

# One image carries both static bundles behind the same nginx configuration.
# HOME_GALLERY_WEB_BUNDLE (gallery or admin) picks the one a container serves;
# docker/web-bundle.sh checks it at start-up and refuses anything else.
FROM nginxinc/nginx-unprivileged:1.31-alpine AS web

COPY docker/web.conf /etc/nginx/conf.d/default.conf
COPY --chmod=755 docker/web-bundle.sh /docker-entrypoint.d/05-home-gallery-web-bundle.sh
COPY --from=build /app/apps/frontend/dist /usr/share/nginx/html/gallery
COPY --from=build /app/apps/admin/dist /usr/share/nginx/html/admin

EXPOSE 8080
