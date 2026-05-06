FROM oven/bun:1.1.42-debian AS deps

WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile || bun install

# ---- Runtime stage ----
FROM oven/bun:1.1.42-debian

WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY package.json bun.lock tsconfig.json ./
COPY src ./src

RUN mkdir -p /data
VOLUME ["/data"]

ENV NODE_ENV=production
ENV PORT=8080
ENV MEMORY_DB_PATH=/data/memory.db
EXPOSE 8080

HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=5 \
  CMD bun --eval "fetch('http://localhost:8080/health').then(r => r.ok ? process.exit(0) : process.exit(1)).catch(() => process.exit(1))" || exit 1

CMD ["bun", "run", "src/index.ts"]
