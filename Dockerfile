# syntax=docker/dockerfile:1.6
# 检验业务设备路由发布管理系统 — Docker Runtime 模式
# 镜像用途：以容器方式启动 API + CLI + Dashboard。
# 注意：DockerRuntime 在缺 Docker 时抛 DockerUnavailableError，由 BareRuntime 兜底。

FROM node:20-alpine AS build
WORKDIR /app

# 依赖缓存层：仅当 package*.json 变更才重装。
COPY package.json ./
RUN apk add --no-cache python3 make g++ \
    && npm install --include=dev --no-audit --no-fund

COPY tsconfig.json vitest.config.ts eslint.config.js .prettierrc ./
COPY src ./src
COPY tests ./tests
COPY data ./data

RUN npm run build

# ---------- 运行时层 ----------
FROM node:20-alpine AS runtime
WORKDIR /app

# 非 root 用户
RUN addgroup -S app && adduser -S app -G app

COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/data ./data

ENV NODE_ENV=production \
    API_PORT=8781 \
    DASHBOARD_PORT=8780

EXPOSE 8780 8781

USER app

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:${API_PORT}/api/health || exit 1

CMD ["node", "dist/api/index.js"]