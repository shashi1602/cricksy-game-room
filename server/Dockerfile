FROM node:20-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY config.js index.js adminApi.js roomManager.js tournamentQueue.js systemPlayers.js ./

ENV PORT=8080
EXPOSE 8080

CMD ["node", "index.js"]
