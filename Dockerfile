# TeleFLAC — runs on linux/amd64 and linux/arm64 (e.g. Oracle Cloud Ampere A1).
# better-sqlite3 ships prebuilt native binaries for both, so no compiler is needed in the image.
# --ignore-scripts makes npm use those prebuilds instead of trying to compile from source (npm ci would
# otherwise run node-gyp for better-sqlite3, which needs python3/make/g++ and network access to nodejs.org).
FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force \
 && node -e "require('better-sqlite3')(':memory:').prepare('select 1').get()"
COPY src ./src
COPY scripts ./scripts
# /data holds the SQLite database and backups; /logs holds rotated log files (both are mounted by Compose).
RUN mkdir -p /data/backups /logs && chown -R node:node /data /logs
EXPOSE 8787
USER node
CMD ["node", "src/index.js"]
