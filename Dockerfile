# burns-gsc in a container (stdio MCP server).
# Mount a service account key and point GOOGLE_APPLICATION_CREDENTIALS at it:
#   docker run -i --rm -v /path/key.json:/key.json:ro -e GOOGLE_APPLICATION_CREDENTIALS=/key.json burns-gsc
# Without credentials it starts signed out and lists its tools (the browser sign-in does not work
# inside a container; use a service account key or a login file made on the host with `burns-gsc login`).
FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY server.mjs LICENSE README.md ./
COPY lib ./lib
ENV BURNS_GSC_OAUTH_CLIENT="" \
    BURNS_GSC_UPDATE_CHECK=off \
    NODE_ENV=production
USER node
ENTRYPOINT ["node", "server.mjs"]
