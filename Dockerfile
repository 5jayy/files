FROM node:20-slim
WORKDIR /app
COPY package*.json ./
RUN npm install --production
COPY sniper-bot.js ./
CMD ["node", "sniper-bot.js"]
