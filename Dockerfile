ARG NODE_BASE=node@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c
FROM ${NODE_BASE} AS builder
WORKDIR /app
COPY --chmod=0644 package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run lint && npm run build

FROM ${NODE_BASE} AS runner
WORKDIR /app
ENV NODE_ENV=production PORT=3000
COPY --chmod=0644 package.json package-lock.json ./
RUN apk upgrade --no-cache && npm ci --omit=dev --no-audit --no-fund && npm cache clean --force && \
    rm -rf /root/.npm /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-v1.22.22 && \
    rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg && \
    test ! -d node_modules/vite && test ! -d node_modules/esbuild
COPY --from=builder --chown=node:node /app/dist ./dist
RUN mkdir -p /app/data /app/uploads && chown node:node /app/data /app/uploads
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD node -e "fetch('http://127.0.0.1:3000/api/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/server/server.cjs"]
