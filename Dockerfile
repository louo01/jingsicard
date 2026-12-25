FROM node:20-alpine

WORKDIR /app
COPY package.json server.js data.js config.js supabase-mode.js index.html ./

ENV PORT=3000
EXPOSE 3000

CMD ["node", "server.js"]
