# Node runs the TypeScript sources directly (it strips the types), so there is no build step,
# and the service has no runtime dependencies to install.
FROM node:24-alpine

ENV NODE_ENV=production \
    NODE_OPTIONS=--disable-warning=ExperimentalWarning \
    PORT=8080 \
    DATA_DIR=/data \
    CONFIG_PATH=/config/config.json

WORKDIR /app
COPY package.json ./
COPY src ./src
COPY userscript ./userscript
COPY extension/feed.js ./extension/feed.js
# COPY keeps the host's file modes, and compose runs this as PUID:PGID: a checkout made under a strict umask is unreadable.
RUN chmod -R a+rX /app && mkdir -p /data /config && chown node:node /data

USER node
# 8080 is the API. 8081 is the sign-in page, which trusts the single sign-on header: never publish or route it without that.
EXPOSE 8080 8081
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1

CMD ["node", "src/main.ts"]
