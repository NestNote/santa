FROM node:20-alpine

WORKDIR /app

# Copy package files
COPY package.json ./

# Copy all source files
COPY . .

# Expose default port
EXPOSE 3000

ENV PORT=3000
ENV NODE_ENV=production

CMD ["node", "server.js"]
