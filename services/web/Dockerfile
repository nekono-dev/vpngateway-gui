# ビルドステージ: OpenAPI仕様の生成にapiのビルド成果物が必要なため、apiのソースも取り込む。
FROM node:22-alpine AS build
WORKDIR /repo
COPY package.json package-lock.json* ./
COPY services/web/package.json services/web/package.json
COPY services/api/package.json services/api/package.json
COPY services/proxy/package.json services/proxy/package.json
RUN npm ci
COPY tsconfig.base.json tsconfig.base.json
COPY services/api services/api
COPY services/web services/web
RUN npm run build -w services/api \
  && npm run export-openapi -w services/api \
  && npm run generate:api-client -w services/web \
  && npm run build -w services/web \
  && npm run build:server -w services/web
RUN npm prune --omit=dev

# 実行ステージ
FROM node:22-alpine
RUN addgroup -g 10001 vpngwgui && adduser -D -u 10001 -G vpngwgui vpngwgui
WORKDIR /app
COPY --from=build /repo/services/web/dist ./dist
COPY --from=build /repo/services/web/dist-server ./dist-server
COPY --from=build /repo/node_modules ./node_modules
USER vpngwgui
ENV PORT=8080
EXPOSE 8080
CMD ["node", "dist-server/index.js"]
