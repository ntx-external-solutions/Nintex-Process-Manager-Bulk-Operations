# syntax=docker/dockerfile:1.7
# Production image (Coolify, Dockerfile build pack). Next.js standalone output on Node 24.

FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
# NPM_RC is the full text of an .npmrc that can read the private @exp-textura feed
# (the same value as the NPM_RC variable on Vercel). Coolify passes build variables as
# build args; with "Use Docker Build Secrets" on, it mounts them as secrets instead.
# Both work. The token only exists in this stage and never reaches the final image.
ARG NPM_RC
RUN --mount=type=secret,id=NPM_RC \
    if [ -s /run/secrets/NPM_RC ]; then cp /run/secrets/NPM_RC /root/.npmrc; \
    elif [ -n "$NPM_RC" ]; then printf '%s\n' "$NPM_RC" > /root/.npmrc; \
    else echo "NPM_RC is not set, so the private @exp-textura packages cannot install." >&2; exit 1; fi \
 && npm ci --no-audit --no-fund \
 && rm -f /root/.npmrc

FROM node:24-alpine AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

FROM node:24-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0
COPY --from=build --chown=node:node /app/.next/standalone ./
COPY --from=build --chown=node:node /app/.next/static ./.next/static
USER node
EXPOSE 3000
CMD ["node", "server.js"]
