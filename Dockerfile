# Secure Knowledge Assistant. Build and run: docker compose up --build

# ---- build: compile TypeScript ----
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# ---- runtime ----
FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY sample-docs ./sample-docs
COPY config ./config
COPY frontend ./frontend

# Download the ONNX models and build the search index into the image. The documents are
# baked in too, so the api and mcp containers share one read-only index and can never race.
RUN node dist/ingest/buildIndex.js

EXPOSE 8000 8001
CMD ["node", "dist/api/server.js"]
