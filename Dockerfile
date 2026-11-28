# Bullship: docker build -t bullship . && docker run -p 3200:3200 -e REDIS_URL=redis://host:6379 bullship
# The build stage runs on the builder's own platform: its output is plain JavaScript with no native
# modules, so a multi-platform build compiles once and only the final stage is per platform.
FROM --platform=$BUILDPLATFORM node:26-alpine AS build
RUN npm install -g pnpm@12.0.0
WORKDIR /src
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
COPY bench/package.json bench/
RUN pnpm install --frozen-lockfile --filter 'bullship...'
COPY . .
RUN pnpm build

# The runtime image is Node plus one bundled server file and the static UI: no node_modules.
FROM node:26-alpine
ENV NODE_ENV=production PORT=3200 BULLSHIP_DATA_DIR=/data
# Accounts and connections added in the app are saved in /data; mount a volume there to keep them.
RUN mkdir -m 700 /data && chown node:node /data
VOLUME /data
WORKDIR /app
COPY --from=build /src/apps/server/dist ./
USER node
EXPOSE 3200
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO /dev/null "http://127.0.0.1:$PORT/api/health" || exit 1
# A small young generation keeps peak memory down; see rolldown.config.ts.
CMD ["node", "--max-semi-space-size=1", "--enable-source-maps", "server.js"]
