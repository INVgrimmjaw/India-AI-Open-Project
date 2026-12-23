# The API, dispatch worker and tracking gateway in one image. Node runs the TypeScript sources
# directly, so there is no build step: the image holds production dependencies and the sources.
FROM node:24-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:24-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY migrations ./migrations
COPY scripts ./scripts
COPY src ./src
USER node
# Cloud Run sends PORT (8080). The server reads it.
EXPOSE 8080
CMD ["node", "src/server.ts"]
