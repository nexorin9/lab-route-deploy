/**
 * ledger/audit.ts：部署审计事件写入与查询。
 *
 * 设计动机：
 *   - 所有写操作默认走「待确认队列 → confirm → 正式 audit」三段式：
 *     1) writeEvent(opts) 把事件入 pending_audit（status=pending）
 *     2) confirmEvent(id, approver) 把它从 pending_audit 转正到 deployment_audit
 *     3) 直接调用 writeConfirmedEvent 把已确认的事件落入 deployment_audit
 *        （用于编排成功路径直接落地）
 *   - snapshot_hash 是必填项（zod 校验）；不允许出现「无 snapshot 的事件」。
 *
 * 责任链位置：
 *   - 上游：编排层（T09）、CLI（T11）、API（T12）
 *   - 下游：T25 audit-query / T27 aggregate / T33 cross-entrypoint e2e
 */

import { randomUUID } from 'node:crypto';
import type { DbHandle } from './db.js';

/** 审计事件 action 枚举（保留字符串字面量类型以便扩展）。 */
export type AuditAction =
  | 'deploy'
  | 'rollback'
  | 'sample_ack'
  | 'confirm'
  | 'cancel'
  | 'error'
  | 'manifest_freeze'
  | 'protocol_detected'
  | 'runtime_started'
  | 'runtime_stopped'
  | 'heartbeat_missing';

/** 审计事件 status 字段。 */
export type AuditStatus = 'ok' | 'error' | 'pending' | 'confirmed' | 'cancelled';

export interface WriteEventInput {
  snapshot_hash: string;
  asset_id: string;
  action: AuditAction;
  status: AuditStatus;
  /** ISO 8601 UTC；缺省 = new Date().toISOString() */
  ts?: string;
  /** 任意附加字段（control_id / idempotency_key / error 等）。 */
  extra?: Readonly<Record<string, unknown>>;
}

export interface AuditEventRow {
  readonly id: number;
  readonly snapshot_hash: string;
  readonly asset_id: string;
  readonly action: AuditAction;
  readonly status: AuditStatus;
  readonly ts: string;
  readonly extra_json: string | null;
}

/** listEvents 过滤条件（全可选）。 */
export interface AuditFilters {
  asset_id?: string;
  snapshot_hash?: string;
  action?: AuditAction;
  status?: AuditStatus;
  since?: string; // ISO 8601（含）
  until?: string; // ISO 8601（含）
  limit?: number; // 缺省 100
}

/**
 * 直接写入 deployment_audit（用于已确认的事件，例如编排成功路径）。
 * snapshot_hash 必填且必须是 64 字符小写十六进制。
 */
export class InvalidSnapshotHashError extends Error {
  override readonly name = 'InvalidSnapshotHashError';
  constructor(hash: string) {
    super(`snapshot_hash must be 64 lowercase hex chars; got ${hash.length} chars`);
  }
}

const SNAPSHOT_HASH_RE = /^[0-9a-f]{64}$/;

export function assertValidSnapshotHash(hash: string): void {
  if (!SNAPSHOT_HASH_RE.test(hash)) throw new InvalidSnapshotHashError(hash);
}

/**
 * AuditService：封装 deployment_audit 的写入与查询。
 *
 * 与 confirm-queue（T26）解耦：本服务只管已确认事件的写入；
 * 待确认队列由独立的 confirm-queue.ts 模块提供 enqueue / confirm / cancel。
 */
export class AuditService {
  private readonly db: DbHandle;
  private readonly now: () => Date;

  constructor(deps: { db: DbHandle; now?: () => Date }) {
    this.db = deps.db;
    this.now = deps.now ?? (() => new Date());
  }

  /** 直接写入已确认的事件；snapshot_hash 必填校验。 */
  writeConfirmedEvent(input: WriteEventInput): AuditEventRow {
    assertValidSnapshotHash(input.snapshot_hash);
    const ts = input.ts ?? this.now().toISOString();
    const extraJson = input.extra === undefined ? null : JSON.stringify(input.extra);
    const result = this.db
      .prepare(
        `INSERT INTO deployment_audit
          (snapshot_hash, asset_id, action, status, ts, extra_json)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.snapshot_hash,
        input.asset_id,
        input.action,
        input.status,
        ts,
        extraJson,
      );
    return this.readById(Number(result.lastInsertRowid))!;
  }

  /** 按 id 读取（测试用）。 */
  readById(id: number): AuditEventRow | null {
    const row = this.db
      .prepare(
        `SELECT id, snapshot_hash, asset_id, action, status, ts, extra_json
         FROM deployment_audit WHERE id = ?`,
      )
      .get(id) as AuditEventRow | undefined;
    return row ?? null;
  }

  /**
   * 按过滤条件查询；limit 缺省 100；按 ts DESC 排序。
   */
  listEvents(filters: AuditFilters = {}): readonly AuditEventRow[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filters.asset_id !== undefined) {
      where.push('asset_id = ?');
      params.push(filters.asset_id);
    }
    if (filters.snapshot_hash !== undefined) {
      where.push('snapshot_hash = ?');
      params.push(filters.snapshot_hash);
    }
    if (filters.action !== undefined) {
      where.push('action = ?');
      params.push(filters.action);
    }
    if (filters.status !== undefined) {
      where.push('status = ?');
      params.push(filters.status);
    }
    if (filters.since !== undefined) {
      where.push('ts >= ?');
      params.push(filters.since);
    }
    if (filters.until !== undefined) {
      where.push('ts <= ?');
      params.push(filters.until);
    }
    const limit = filters.limit ?? 100;
    const sql =
      `SELECT id, snapshot_hash, asset_id, action, status, ts, extra_json
       FROM deployment_audit
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY ts DESC, id DESC
       LIMIT ?`;
    params.push(limit);
    const rows = this.db.prepare(sql).all(...params) as AuditEventRow[];
    return Object.freeze(rows);
  }

  /**
   * 生成新事件 id（confirm-queue 用）；暴露以避免外部依赖 randomUUID。
   */
  static newPendingId(): string {
    return randomUUID();
  }
}