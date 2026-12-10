FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --chown=node:node . .
RUN mkdir -p /app/logs /app/data && chown node:node /app/logs /app/data
ENV NODE_ENV=production DB_DIR=/app/data APX_WEB_HOST=0.0.0.0
USER node
CMD ["node","web/server.js"]
