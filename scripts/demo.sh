#!/usr/bin/env bash
# scripts/demo.sh — 检验业务设备路由发布管理系统端到端 demo 脚本
#
# 流程（按顺序执行，任一阶段失败立即退出）：
#   1. cp .env.example .env（仅当 .env 不存在）
#   2. npm install（依赖已锁：package-lock.json）
#   3. npm test：跑全部单元 + 集成测试（含 ledger / cli / api / mcp / golden）
#   4. npm run demo:golden：跑金标端到端（detect→build→run→route→audit）
#   5. curl smoke：本地起 API + Dashboard，断言 /api/health 200
#
# 退出码：
#   0  = 全程通过
#   10 = .env.example 缺失
#   11 = npm install 失败
#   12 = npm test 失败
#   13 = npm run demo:golden 失败
#   14 = API 启动失败 / 烟测超时
#   15 = 烟测断言失败
#
# 适用：本脚本仅作为「快速验收」，不替代 npm test 的全套覆盖。
# 生产部署请走 Dockerfile + docker-compose。

set -euo pipefail

# ---------- 工具函数 ----------

log() { printf '\033[1;34m[demo]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[demo]\033[0m %s\n' "$*" >&2; }
err() { printf '\033[1;31m[demo]\033[0m %s\n' "$*" >&2; }

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${PROJECT_DIR}"

# ---------- 阶段 1：复制 .env ----------

if [[ ! -f .env ]]; then
  if [[ ! -f .env.example ]]; then
    err ".env.example 不存在，无法生成 .env"
    exit 10
  fi
  log "复制 .env.example → .env"
  cp .env.example .env
else
  log ".env 已存在，跳过复制"
fi

# ---------- 阶段 2：npm install ----------

if [[ -d node_modules ]] && [[ -f package-lock.json ]]; then
  log "node_modules 与 lockfile 已存在，跳过 npm install"
else
  log "执行 npm install"
  npm install --no-audit --no-fund
fi

# ---------- 阶段 3：npm test ----------

log "执行 npm test（vitest run）"
if ! npm test; then
  err "npm test 失败"
  exit 12
fi

# ---------- 阶段 4：demo:golden ----------

log "执行 npm run demo:golden（金标端到端：detect → build → run → route → audit）"
if ! npm run demo:golden; then
  err "demo:golden 失败"
  exit 13
fi

# ---------- 阶段 5：curl 烟测（后台启 API） ----------

log "启动 API + Dashboard 进行 curl 烟测"
# 选一个空闲端口；优先用 API_PORT，回退 18787
API_PORT="${API_PORT:-18787}"
DASHBOARD_PORT="${DASHBOARD_PORT:-18788}"
export API_PORT DASHBOARD_PORT

# tsx 启动 API；后台运行，捕获 PID
LOG_DIR="${PROJECT_DIR}/logs"
mkdir -p "${LOG_DIR}"
API_LOG="${LOG_DIR}/demo-api.log"
npx tsx src/api/index.ts >"${API_LOG}" 2>&1 &
API_PID=$!

# 清理函数：脚本退出前杀掉 API 进程
cleanup() {
  if kill -0 "${API_PID}" 2>/dev/null; then
    kill "${API_PID}" 2>/dev/null || true
    wait "${API_PID}" 2>/dev/null || true
  fi
}
trap cleanup EXIT

# 等待 API 就绪（最多 15s）
READY=0
for _ in $(seq 1 30); do
  if curl -sf -o /dev/null "http://127.0.0.1:${API_PORT}/api/health"; then
    READY=1
    break
  fi
  sleep 0.5
done

if [[ "${READY}" -ne 1 ]]; then
  err "API 未在 15s 内就绪，详见 ${API_LOG}"
  exit 14
fi

log "API 已就绪（port=${API_PORT}），开始 curl 烟测"
HEALTH_BODY="$(curl -sf "http://127.0.0.1:${API_PORT}/api/health")"
if ! grep -q '"ok"[[:space:]]*:[[:space:]]*true' <<<"${HEALTH_BODY}"; then
  err "/api/health 返回不符合预期：${HEALTH_BODY}"
  exit 15
fi

VERSION_BODY="$(curl -sf "http://127.0.0.1:${API_PORT}/api/version")"
if ! grep -q '"name"' <<<"${VERSION_BODY}"; then
  err "/api/version 返回不符合预期：${VERSION_BODY}"
  exit 15
fi

# 设备列表（在空 ledger 上应返回 200 + 空数组）
DEVICES_HTTP="$(curl -sf -o /dev/null -w '%{http_code}' "http://127.0.0.1:${API_PORT}/api/devices" || echo "fail")"
if [[ "${DEVICES_HTTP}" != "200" ]]; then
  err "/api/devices 返回 ${DEVICES_HTTP}（期望 200）"
  exit 15
fi

log "curl 烟测通过（/api/health + /api/version + /api/devices 全部 200）"

log "demo 全流程通过 ✅"
exit 0