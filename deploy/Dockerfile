FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ ca-certificates && rm -rf /var/lib/apt/lists/*
COPY package*.json ./
COPY server/package.json server/package.json
COPY web/package.json web/package.json
RUN npm ci
COPY server server
COPY web web
RUN npm run build
RUN npm prune --omit=dev
FROM node:22-bookworm-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl tar git ffmpeg python3 && rm -rf /var/lib/apt/lists/* \
  && curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
  && chmod 755 /usr/local/bin/yt-dlp
RUN curl -fsSL https://antigravity.google/cli/install.sh | bash -s -- --dir /usr/local/bin \
  && if [ -f /root/.local/bin/agy ] && [ ! -f /usr/local/bin/agy ]; then mv /root/.local/bin/agy /usr/local/bin/agy; fi \
  && chmod 755 /usr/local/bin/agy
COPY --from=build --chown=node:node /app/node_modules node_modules
COPY --from=build --chown=node:node /app/server server
COPY --from=build --chown=node:node /app/web/dist web/dist
RUN mkdir -p /app/data/agy/gemini && chown -R node:node /app/data && ln -sfn /app/data/agy/gemini /home/node/.gemini
USER node
ENV NODE_ENV=production PORT=8787 PATH=/app/node_modules/.bin:$PATH
CMD ["sh","-c","mkdir -p /app/data/agy/gemini /app/data/agy/empty && exec node server/dist/index.js"]
