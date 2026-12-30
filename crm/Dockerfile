FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY crm/src ./crm/src
RUN mkdir -p /app/data && chown node:node /app/data
USER node
ENV CRM_DB_PATH=/app/data/crm.sqlite PORT=4000
EXPOSE 4000
HEALTHCHECK --interval=5s --timeout=3s --retries=20 CMD wget -qO- http://127.0.0.1:4000/health >/dev/null || exit 1
CMD ["node", "--disable-warning=ExperimentalWarning", "crm/src/server.js"]
