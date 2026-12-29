FROM --platform=$BUILDPLATFORM node:24-alpine AS builder

WORKDIR /app
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable && corepack prepare pnpm@10.26.2 --activate

COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --config.node-linker=hoisted

COPY index.html tsconfig.json vite.config.ts ./
COPY public ./public
COPY src ./src
COPY server ./server

RUN pnpm run build && pnpm prune --prod --config.node-linker=hoisted

FROM node:24-alpine AS runner

WORKDIR /app
ENV NODE_ENV=production \
    HTTP_MODE=true \
    PORT=3000

COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/server ./server
COPY --from=builder /app/src/shared ./src/shared

EXPOSE 3000
USER node

CMD ["node", "server/index.ts"]
