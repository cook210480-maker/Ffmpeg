FROM node:20-bookworm-slim

# ffmpeg из системных пакетов Debian
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
RUN npm install --omit=dev

COPY . .

# Каталог для готовых видео
RUN mkdir -p /app/public/output

ENV NODE_ENV=production
EXPOSE 3000

CMD ["node", "server.js"]
