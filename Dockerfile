# Stage 1: Build the production frontend bundle (outputs to ../server/public)
FROM node:22-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS frontend-builder

WORKDIR /build/frontend

COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund

COPY frontend/ ./
RUN npm run build

# Stage 2: Install production-only server dependencies
FROM node:22-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS server-deps

WORKDIR /build/server

COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

# Stage 3: Minimal non-root runtime image with OpenSSL for self-signed TLS
FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS runtime

RUN apk add --no-cache openssl

WORKDIR /app

# Root package.json is read by server/index.js for APP_VERSION;
# bin/lib/autostart.js is required by server/routes/networkSettings.js.
COPY package.json ./package.json
COPY bin/lib/autostart.js ./bin/lib/autostart.js
COPY server/ ./server/
COPY --from=server-deps /build/server/node_modules ./server/node_modules
COPY --from=frontend-builder /build/server/public ./server/public

RUN mkdir -p /data/config /data/uploads /data/ssl \
  && chown -R node:node /app /data

ENV NODE_ENV=production \
    AUTO_OPEN=false \
    AIRBRIDGE_DATA_DIR=/data/config \
    AIRBRIDGE_UPLOADS_DIR=/data/uploads \
    AIRBRIDGE_SSL_DIR=/data/ssl

USER node

EXPOSE 5050 5443

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "const port = process.env.PORT || 5050; fetch('http://127.0.0.1:' + port + '/api/info').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1));"

CMD ["node", "server/index.js"]
