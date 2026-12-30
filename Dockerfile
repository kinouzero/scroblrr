FROM node:24-bookworm-slim AS server
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
FROM python:3.13-slim-bookworm
WORKDIR /app
COPY --from=server /usr/local/bin/node /usr/local/bin/node
COPY --from=server /app/ ./
COPY collector/requirements*.txt ./collector/
RUN pip install --no-cache-dir --only-binary=:all: -r collector/requirements.txt && pip check
COPY collector/*.py ./collector/
RUN python -B -c "import sys; sys.path.insert(0, 'collector'); import network"
COPY activity.js events.js series.js timeline.js operations.js playback-evidence.js insights.js lan.js backup.js history.js accounts.js catalog.js credentials.js logger.js machine.js mail.js playback.js push.js destinations.js media.js media-servers.js oidc.js pairing.js passkeys.js server.js simkl.js storage.js watch.js workspace.js ./
COPY public/ ./public/
RUN groupadd -g 1000 node && useradd -u 1000 -g node -m node && mkdir /backups /data /keys && chown node:node /backups /data /keys && chmod 700 /backups /keys
ENV BIND_HOST=0.0.0.0 \
    DATA_DIR=/data \
    NODE_ENV=production \
    PORT=8080
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD ["node", "-e", "fetch('http://' + (process.env.BIND_HOST === '0.0.0.0' ? '127.0.0.1' : process.env.BIND_HOST) + ':' + process.env.PORT + '/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "server.js"]
