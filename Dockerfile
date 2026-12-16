# Discord Werewolf bot — production image.
# node:24-alpine is the floor for the stdlib store: `node:sqlite`
# (DatabaseSync) is unflagged from Node 23.4 and is what src/store/db.js uses
# in WAL mode. Do not drop to node:20/22 without passing --experimental-sqlite;
# the store silently falls back to memory and games die on restart.
FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:24-alpine
ENV NODE_ENV=production \
    DATA_DIR=/data \
    HEALTH_PORT=8080 \
    TZ=America/New_York
WORKDIR /app

# tini reaps the node child on stop so SIGTERM reaches the graceful shutdown
# handler in src/index.js instead of being swallowed by PID 1.
RUN apk add --no-cache tini

# --chown on the COPY itself: a trailing `chown -R /app` duplicated the whole
# node_modules tree into a second layer on every build.
COPY --chown=node:node --from=deps /app/node_modules ./node_modules
COPY --chown=node:node package.json ./
COPY --chown=node:node src ./src
# scripts/ ships so `docker exec werewolf npm run verify` works post-deploy.
COPY --chown=node:node scripts ./scripts

RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8080

# /healthz is a readiness probe (sqlite store readable + gateway ready + guild
# resolved + scheduler alive), not a liveness ping, so it stays 503 through boot
# and through command registration. start-period covers that window; the probe
# body is printed on failure so `docker inspect` shows which check failed.
HEALTHCHECK --interval=30s --timeout=5s --start-period=45s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.HEALTH_PORT||8080)+'/healthz').then(async r=>{const b=await r.text();if(!r.ok)console.error('healthz',r.status,b);process.exit(r.ok?0:1)}).catch(e=>{console.error('healthz unreachable:',e.message);process.exit(1)})"

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "src/index.js"]
