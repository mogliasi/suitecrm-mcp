FROM node:20-alpine

WORKDIR /app

COPY server.mjs .

EXPOSE 3101

CMD ["node", "server.mjs"]
