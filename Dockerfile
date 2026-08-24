FROM node:20-slim

# Ставим ffmpeg в образ — именно этого не хватало (ошибка spawn ffmpeg ENOENT)
RUN apt-get update && apt-get install -y ffmpeg && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Сначала зависимости — для кэша слоёв
COPY package*.json ./
RUN npm install --omit=dev

# Затем весь остальной код
COPY . .

EXPOSE 3000
CMD ["npm","start"]
