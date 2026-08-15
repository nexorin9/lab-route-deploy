/**
 * ledger/db.ts：SQLite-backed ledger 的初始化与迁移。
 *
 * 四张表：
 *   1) deployment_audit   已确认的部署/事件审计（snapshot_hash 必填）
 *   2) device_state       设备运行时状态（status / last_heartbeat / last_data_at）
 *   3) pending_audit      待确认队列（rollback / 目标系统变更先入此表，
 *                         confirm() 后转正到 deployment_audit）
 *   4) snapshot_versions  snapshot 版本链（asset_id → hash + parent_hash），
 *                         rollback 沿 parent_hash 链选上一稳定版（T23）
 *
 * 设计动机：
 *   - audit 与 device_state 解耦：audit 是不可变事件流，state 是可变设备状态。
 *   - pending_audit 是「confirm queue」语义：所有写操作默认走 confirm 流程，
 *     confirm() 后才转正到 deployment_audit，避免「审计事件被偷偷写入」。
 *   - snapshot_versions 是「版本链」语义：每次 freezeSnapshot 写入一行，
 *     parent_hash 指向上一稳定版；rollback 走 parent_hash 链而非历史
 *     deployment_audit ts DESC 排序（更稳定，避免并发写导致 ts 倒序）。
 *   - 迁移 SQL 用 IF NOT EXISTS，便于测试用 :memory: 与磁盘 DB 复用。
 *
 * 责任链位置：
 *   - 上游：T09 orchestrate + T11 CLI / T12 API / T23 snapshot-versions 写入
 *   - 下游：T25 audit-query / T26 confirm-queue / T27 aggregate / T15 golden e2e
 */

import Database from 'better-sqlite3';

export type DbHandle = Database.Database;

/** 默认数据库路径（测试可在 loadEnv 时覆盖）。 */
export const DEFAULT_LEDGER_DB_PATH = './data/ledger/audit.sqlite';

/**
 * ledger 库的四张表迁移 SQL。
 *
 * 字段说明：
 *   deployment_audit:
 *     - id           自增主键
 *     - snapshot_hash SHA-256 64 字符（必填，写入前已 freeze）
 *     - asset_id     设备资产号（已通过 asset-master.yaml 校验）
 *     - action       事件动作（如 deploy / rollback / sample_ack / confirm）
 *     - status       事件状态（ok / error / pending → confirmed）
 *     - ts           ISO 8601 UTC
 *     - extra_json   任意附加字段（control_id / error / idempotency_key 等）
 *
 *   device_state:
 *     - asset_id            设备资产号（唯一）
 *     - status              当前状态（online / degraded / offline / starting）
 *     - last_heartbeat_at   最近心跳时间
 *     - last_data_at        最近数据事件时间
 *     - updated_at          本行更新时间
 *
 *   pending_audit:
 *     - id           UUID / 时间戳字符串主键
 *     - op_type      操作类型（rollback / target_change / confirm_request）
 *     - asset_id     关联设备
 *     - snapshot_hash 关联 snapshot（若有）
 *     - payload_json 操作 payload（rollback 目标 / 目标系统变更内容）
 *     - requested_by 申请人
 *     - requested_at 申请时间
 *     - status       pending / confirmed / cancelled
 *     - approver     确认人（confirm 时填）
 *     - confirmed_at 确认时间
 *     - cancelled_at 取消时间
 *     - cancel_reason 取消原因
 *
 *   snapshot_versions:
 *     - id            自增主键
 *     - asset_id      设备资产号
 *     - hash          SHA-256 64 字符（snapshot 哈希）
 *     - parent_hash   上一稳定版 hash（首版为 NULL）
 *     - frozen_at     ISO 8601 UTC（冻结时间）
 *     - is_stable     0 / 1（默认 0；deploy 成功 → 1；rollback / 失败 → 仍 0）
 *     - manifest_json 冻结时的 manifest canonical JSON（可读出供回滚时重建对象）
 *     - note          备注（可选；CLI/API 可填 'rollback from <hash>' 等）
 *     - UNIQUE(asset_id, hash) 同一 asset 不允许重哈希
 *     - INDEX(asset_id, is_stable, frozen_at DESC) 查 stable 历史
 */
export const MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS deployment_audit (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  snapshot_hash TEXT NOT NULL,
  asset_id      TEXT NOT NULL,
  action        TEXT NOT NULL,
  status        TEXT NOT NULL,
  ts            TEXT NOT NULL,
  extra_json    TEXT
);

CREATE INDEX IF NOT EXISTS idx_deployment_audit_asset
  ON deployment_audit(asset_id, ts DESC);

CREATE INDEX IF NOT EXISTS idx_deployment_audit_snapshot
  ON deployment_audit(snapshot_hash);

CREATE INDEX IF NOT EXISTS idx_deployment_audit_action
  ON deployment_audit(action, ts DESC);

CREATE TABLE IF NOT EXISTS device_state (
  asset_id          TEXT PRIMARY KEY,
  status            TEXT NOT NULL CHECK (status IN ('starting','online','degraded','offline')),
  last_heartbeat_at TEXT,
  last_data_at      TEXT,
  updated_at        TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_device_state_status
  ON device_state(status);

CREATE TABLE IF NOT EXISTS pending_audit (
  id             TEXT PRIMARY KEY,
  op_type        TEXT NOT NULL,
  asset_id       TEXT NOT NULL,
  snapshot_hash  TEXT,
  payload_json   TEXT NOT NULL,
  requested_by   TEXT NOT NULL,
  requested_at   TEXT NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('pending','confirmed','cancelled')),
  approver       TEXT,
  confirmed_at   TEXT,
  cancelled_at   TEXT,
  cancel_reason  TEXT
);

CREATE INDEX IF NOT EXISTS idx_pending_audit_status
  ON pending_audit(status, requested_at DESC);

CREATE INDEX IF NOT EXISTS idx_pending_audit_asset
  ON pending_audit(asset_id, requested_at DESC);

CREATE TABLE IF NOT EXISTS route_queue (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  idempotency_key TEXT NOT NULL UNIQUE,
  asset_id        TEXT NOT NULL,
  target_system   TEXT NOT NULL,
  target_adapter  TEXT NOT NULL,
  snapshot_hash   TEXT,
  trace_id        TEXT,
  payload         BLOB NOT NULL,
  ctx_json        TEXT NOT NULL,
  attempts        INTEGER NOT NULL DEFAULT 0,
  status          TEXT NOT NULL CHECK (status IN ('pending','inflight','completed','dlq')),
  next_retry_at   TEXT NOT NULL,
  last_error      TEXT,
  enqueued_at     TEXT NOT NULL,
  completed_at    TEXT
);

CREATE INDEX IF NOT EXISTS idx_route_queue_status
  ON route_queue(status, next_retry_at);

CREATE INDEX IF NOT EXISTS idx_route_queue_asset
  ON route_queue(asset_id, enqueued_at DESC);

CREATE TABLE IF NOT EXISTS route_dlq (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  idempotency_key TEXT NOT NULL UNIQUE,
  asset_id        TEXT NOT NULL,
  target_system   TEXT NOT NULL,
  target_adapter  TEXT NOT NULL,
  snapshot_hash   TEXT,
  trace_id        TEXT,
  payload         BLOB NOT NULL,
  ctx_json        TEXT NOT NULL,
  attempts        INTEGER NOT NULL,
  last_error      TEXT NOT NULL,
  failed_at       TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_route_dlq_asset
  ON route_dlq(asset_id, failed_at DESC);

CREATE TABLE IF NOT EXISTS snapshot_versions (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id      TEXT NOT NULL,
  hash          TEXT NOT NULL,
  parent_hash   TEXT,
  frozen_at     TEXT NOT NULL,
  is_stable     INTEGER NOT NULL DEFAULT 0 CHECK (is_stable IN (0,1)),
  manifest_json TEXT NOT NULL,
  note          TEXT,
  UNIQUE(asset_id, hash)
);

CREATE INDEX IF NOT EXISTS idx_snapshot_versions_asset
  ON snapshot_versions(asset_id, frozen_at DESC);

CREATE INDEX IF NOT EXISTS idx_snapshot_versions_stable
  ON snapshot_versions(asset_id, is_stable, frozen_at DESC);

CREATE INDEX IF NOT EXISTS idx_snapshot_versions_hash
  ON snapshot_versions(hash);
`;

/**
 * 初始化 ledger DB。
 *
 * @param opts.path     数据库文件路径。':memory:' 给测试用；默认走 DEFAULT_LEDGER_DB_PATH。
 * @param opts.runMigration 缺省 true；测试可在 beforeEach 里 close 后重新初始化。
 */
export interface OpenLedgerDbOptions {
  path?: string;
  runMigration?: boolean;
}

export function openLedgerDb(opts: OpenLedgerDbOptions = {}): DbHandle {
  const path = opts.path ?? DEFAULT_LEDGER_DB_PATH;
  const db = new Database(path);
  // 启用 WAL 模式（默认 journal=delete 对并发读稍弱；WAL 适合「多入口写入 + 频繁查询」）
  db.pragma('journal_mode = WAL');
  // 启用外键约束（pending_audit 的快照校验在 T23 接入；此处先开启）
  db.pragma('foreign_keys = ON');
  if (opts.runMigration !== false) {
    db.exec(MIGRATION_SQL);
  }
  return db;
}

/**
 * 关闭 DB（在测试 afterEach 显式调用，避免 better-sqlite3 句柄泄露）。
 */
export function closeLedgerDb(db: DbHandle): void {
  try {
    db.close();
  } catch {
    // 已经关闭；忽略
  }
}

/**
 * 用于测试：清空 ledger 六张表（保留 schema）。
 */
export function truncateAllTables(db: DbHandle): void {
  db.exec(`
    DELETE FROM deployment_audit;
    DELETE FROM device_state;
    DELETE FROM pending_audit;
    DELETE FROM route_queue;
    DELETE FROM route_dlq;
    DELETE FROM snapshot_versions;
  `);
}