FROM node:22-alpine

WORKDIR /app

COPY package.json ./
COPY lib ./lib
COPY public ./public
COPY server.mjs ./

RUN mkdir -p /app/data/uploads/photo /app/data/uploads/certificate /app/data/uploads/pm

ENV NODE_ENV=production
ENV PORT=3000
ENV HOST=0.0.0.0
ENV DATA_DIR=/app/data

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/health || exit 1

CMD ["node", "server.mjs"]
