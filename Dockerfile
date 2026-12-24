# One image for the whole app: the API, the dispatch worker, and the React frontend it serves.

# Build the frontend.
FROM node:24-slim AS frontend
WORKDIR /app/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY frontend/ ./
RUN npm run build

# Install the API's runtime dependencies only. Node runs the TypeScript sources directly.
FROM node:24-slim AS deps
WORKDIR /app
COPY backend/package.json backend/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:24-slim
ENV NODE_ENV=production
ENV STATIC_DIR=/app/public
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY backend/package.json ./
COPY backend/migrations ./migrations
COPY backend/scripts ./scripts
COPY backend/src ./src
COPY --from=frontend /app/frontend/dist ./public
USER node
# Cloud Run sets PORT to 8080.
EXPOSE 8080
CMD ["node", "src/server.ts"]
