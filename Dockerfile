FROM node:22-bookworm-slim

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json* ./

RUN npm install

COPY . .

ENV PORT=3000
ENV OMP_NUM_THREADS=4
ENV KOKORO_GPU=false

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://localhost:' + (process.env.PORT || 3000) + '/health').then(r => r.json()).then(d => process.exit(d.ready ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server.mjs"]
