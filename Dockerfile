# burns-gsc in a container.
#
# Remote server (claude.ai, ChatGPT, any client that connects by URL), deploy your own:
#   docker run -p 8080:8080 -e BURNS_GSC_PUBLIC_URL=https://gsc.example.com -e BURNS_GSC_HTTP_PASSWORD=... \
#     -e BURNS_GSC_CREDENTIALS_JSON="$(base64 < key.json)" -v burns-gsc-data:/home/node/.burns-gsc burns-gsc serve
# Put it behind HTTPS (Cloud Run, Fly.io, Railway and Render do this for you). See README "Hosted".
#
# Local stdio MCP server:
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
EXPOSE 8080
USER node
ENTRYPOINT ["node", "server.mjs"]
