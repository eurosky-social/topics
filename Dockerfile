# One image for every process: the API (default), the listener (`node src/listener.ts`), the
# worker (`node src/worker.ts`) and migrations (`node src/migrate.ts`). Node runs the
# TypeScript directly; there is no build step. Base image from ECR Public (Docker Hub
# rate-limits CI runners).
FROM public.ecr.aws/docker/library/node:24-slim

ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-fund --no-audit && npm cache clean --force

COPY src ./src
COPY db ./db
COPY lexicons ./lexicons

USER node
EXPOSE 3000
CMD ["node", "src/main.ts"]
