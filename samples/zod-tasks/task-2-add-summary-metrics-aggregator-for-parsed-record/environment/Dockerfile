FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates bash && rm -rf /var/lib/apt/lists/*
RUN corepack enable && corepack prepare pnpm@latest --activate
WORKDIR /app
RUN git clone "https://github.com/colinhacks/zod.git" /app \
    && git checkout "9758cb66f47e82328f80ca59974dad0707f9ed48" \
    && pnpm install --frozen-lockfile \
    && pnpm build
CMD ["sleep", "infinity"]
