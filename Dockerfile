# syntax=docker/dockerfile:1

# ReKindle, self-hosted as a static site.
#
#   docker build -t rekindle .
#   docker run --rm -p 8080:80 rekindle
#   open http://localhost:8080
#
# The image builds the production bundle (`_deploy/main`) with the same
# `npm run build` used by Cloudflare Pages, then serves it with nginx. Only the
# static front end is included: Firebase, the Cloudflare Workers and the
# Akinator relay are external services and are not baked into the image.
#
# Build stages are pinned to Node 22 (the repository's runtime baseline) and
# the runtime image stays minimal so the result is small and reproducible.


FROM node:22-bookworm-slim AS build

WORKDIR /app

# `curl` is used by build-automation.js to localise CDN libraries at build
# time; `ca-certificates` is required for those HTTPS downloads.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*

# Install dependencies first so this layer is cached when only source changes.
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY . .
RUN npm run build

FROM nginx:1.27-alpine AS runtime

# Extensionless URLs are part of the app contract (/settings, /kindlechat).
# Cloudflare Pages serves them natively; nginx needs the try_files fallback in
# docker/nginx.conf.
COPY docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/_deploy/main/ /usr/share/nginx/html/

EXPOSE 80

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
    CMD wget -q -O /dev/null http://127.0.0.1/ || exit 1

CMD ["nginx", "-g", "daemon off;"]
