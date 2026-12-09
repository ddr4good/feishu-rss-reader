FROM node:24-bookworm-slim

ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src
COPY public ./public
COPY .env.example README.md SECURITY.md LICENSE ./
RUN mkdir -p /app/data/audio /app/models && chown -R node:node /app

USER node
EXPOSE 3000
CMD ["node", "src/server.js"]
