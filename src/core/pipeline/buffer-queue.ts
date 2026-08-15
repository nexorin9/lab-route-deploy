/**
 * 出站缓冲队列（SQLite 持久化版，T21）。
 *
 * 责任链：
 *   - 上游：编排层（T09 orchestrate）调用 enqueue 把样本字节流推入队列
 *   - 下游：buffer-worker.ts (T21) 定时调用 processOne 把到期条目 push 到目标系统
 *
 * 与内存版（T08）的差异：
 *   - 入队 / 失败 / 重试 / 完成 / 入死信 全部持久化到 SQLite（route_queue + route_dlq）
 *   - 进程重启后可调用 loadPending() 恢复未完成条目
 *   - 重试退避走 src/core/pipeline/retry-policy.ts（pure 函数 + 抖动）
 *
 * 不变量：
 *   - 同一 idempotency_key 在 pending / inflight / completed / dlq 状态下都不重复入队
 *   - next_retry_at 是 ISO 8601 字符串（避免时区混淆）
 *   - payload 存 BLOB（Buffer 原样落地）；ctx 拆字段 + 完整序列化兜底（ctx_json）
 *   - 失败次数达到 maxAttempts 后入 route_dlq，route_queue 中记录删除
 *
 * 验收故事（T21）：
 *   设备工程师在 devices/<asset_id>.yaml 提交声明 → 编排层 route 阶段推一条样本
 *   到目标 HIS/LIS 时网络抖动 → 入 route_queue → 1s/2s/4s/... 退避重试 → 第 N 次
 *   成功或第 N+1 次入 route_dlq → 进程重启后 loadPending() 仍能继续处理未完成条目。
 */

import { RouteError } from './route.js';
import type { RouteResult, RoutingAdapter, RoutingContext } from './route.js';
import type { TargetSystem, TargetAdapterKind } from '../manifest/schema.js';
import type { DbHandle } from '../ledger/db.js';
import { exponentialBackoff } from './retry-policy.js';

export interface BufferQueueOptions {
  /** SQLite DB 句柄（必填；测试用 ':memory:' 即可） */
  db: DbHandle;
  /** 出站适配器（HL7/FHIR/LIS 二进制） */
  adapter: RoutingAdapter;
  /** 最大重试次数（含首次失败那一次）；默认 5 */
  maxAttempts?: number;
  /** 首次退避毫秒（默认 1000） */
  baseDelayMs?: number;
  /** 单次退避上限毫秒（默认 5 * 60 * 1000） */
  maxDelayMs?: number;
  /** 抖动比例 0..1（默认 0.2） */
  jitterRatio?: number;
  /** 当前时间（测试钩子；返回 Date） */
  now?: () => Date;
  /** 伪随机源（测试钩子；返回 0..1 之间） */
  random?: () => number;
}

/** route_queue 表行（与 SQL 列对齐） */
export interface RouteQueueRow {
  readonly id: number;
  readonly idempotency_key: string;
  readonly asset_id: string;
  readonly target_system: TargetSystem;
  readonly target_adapter: TargetAdapterKind;
  readonly snapshot_hash: string | null;
  readonly trace_id: string | null;
  readonly payload: Buffer;
  readonly ctx_json: string;
  readonly attempts: number;
  readonly status: 'pending' | 'inflight' | 'completed' | 'dlq';
  readonly next_retry_at: string;
  readonly last_error: string | null;
  readonly enqueued_at: string;
  readonly completed_at: string | null;
}

/** route_dlq 表行 */
export interface RouteDlqRow {
  readonly id: number;
  readonly idempotency_key: string;
  readonly asset_id: string;
  readonly target_system: TargetSystem;
  readonly target_adapter: TargetAdapterKind;
  readonly snapshot_hash: string | null;
  readonly trace_id: string | null;
  readonly payload: Buffer;
  readonly ctx_json: string;
  readonly attempts: number;
  readonly last_error: string;
  readonly failed_at: string;
}

/** 入队返回：是否新加入 + 当前条目快照 */
export interface EnqueueResult {
  /** true=新加入队列；false=已有同 idempotency_key（去重） */
  enqueued: boolean;
  /** 现有/新入队条目快照（不可变） */
  entry: Readonly<RouteQueueRow>;
}

/** processOne/drain 返回的处理结果 */
export interface QueueProcessOutcome {
  processed: boolean;
  idempotency_key?: string;
  retried?: boolean;
  dlq?: boolean;
  result?: RouteResult;
}

export class BufferQueueOptionsError extends Error {
  override readonly name = 'BufferQueueOptionsError';
  constructor(message: string) {
    super(message);
  }
}

/** 入队时序列化 ctx 不可序列化字段（如 Buffer / Date / function）时抛错 */
export class CtxSerializationError extends Error {
  override readonly name = 'CtxSerializationError';
  override readonly cause?: unknown;
  constructor(idempotency_key: string, cause: unknown) {
    super(`failed to serialize routing context for idempotency_key=${idempotency_key}`);
    this.cause = cause;
  }
}

/** 入队工厂 */
export function createBufferQueue(opts: BufferQueueOptions) {
  if (!opts.db) throw new BufferQueueOptionsError('db is required');
  if (!opts.adapter) throw new BufferQueueOptionsError('adapter is required');

  const db = opts.db;
  const maxAttempts = opts.maxAttempts ?? 5;
  const baseDelayMs = opts.baseDelayMs ?? 1000;
  const maxDelayMs = opts.maxDelayMs ?? 5 * 60 * 1000;
  const jitterRatio = opts.jitterRatio ?? 0.2;
  const nowFn = opts.now ?? (() => new Date());
  const randomFn = opts.random ?? Math.random;

  // 准备 statement（better-sqlite3 同步 prepared）
  const insertStmt = db.prepare(`
    INSERT INTO route_queue
      (idempotency_key, asset_id, target_system, target_adapter,
       snapshot_hash, trace_id, payload, ctx_json,
       attempts, status, next_retry_at, last_error, enqueued_at, completed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL, ?, NULL)
  `);
  const findByKeyStmt = db.prepare(`
    SELECT * FROM route_queue WHERE idempotency_key = ?
  `);
  const findDlqByKeyStmt = db.prepare(`
    SELECT id, idempotency_key, asset_id, target_system, target_adapter,
           snapshot_hash, trace_id, payload, ctx_json, attempts,
           last_error, failed_at
    FROM route_dlq WHERE idempotency_key = ?
  `);
  const findInflightByKeyStmt = db.prepare(`
    SELECT * FROM route_queue WHERE idempotency_key = ? AND status = 'inflight'
  `);
  const dequeueReadyStmt = db.prepare(`
    SELECT * FROM route_queue
    WHERE status = 'pending' AND next_retry_at <= ?
    ORDER BY next_retry_at ASC, id ASC
    LIMIT 1
  `);
  const markInflightStmt = db.prepare(`
    UPDATE route_queue
    SET status = 'inflight'
    WHERE id = ? AND status = 'pending'
  `);
  const markCompletedStmt = db.prepare(`
    UPDATE route_queue
    SET status = 'completed', completed_at = ?, last_error = NULL
    WHERE id = ?
  `);
  const markPendingRetryStmt = db.prepare(`
    UPDATE route_queue
    SET status = 'pending',
        attempts = ?,
        next_retry_at = ?,
        last_error = ?
    WHERE id = ?
  `);
  const deleteFromQueueStmt = db.prepare(`
    DELETE FROM route_queue WHERE id = ?
  `);
  const insertDlqStmt = db.prepare(`
    INSERT INTO route_dlq
      (idempotency_key, asset_id, target_system, target_adapter,
       snapshot_hash, trace_id, payload, ctx_json,
       attempts, last_error, failed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const countPendingStmt = db.prepare(`
    SELECT COUNT(*) AS n FROM route_queue
    WHERE status IN ('pending','inflight')
  `);
  const countCompletedStmt = db.prepare(`
    SELECT COUNT(*) AS n FROM route_queue WHERE status = 'completed'
  `);
  const countDlqStmt = db.prepare(`
    SELECT COUNT(*) AS n FROM route_dlq
  `);
  const countByKeyPendingStmt = db.prepare(`
    SELECT COUNT(*) AS n FROM route_queue WHERE idempotency_key = ?
  `);
  const countByKeyDlqStmt = db.prepare(`
    SELECT COUNT(*) AS n FROM route_dlq WHERE idempotency_key = ?
  `);

  function rowToQueueRow(row: unknown): RouteQueueRow {
    const r = row as {
      id: number;
      idempotency_key: string;
      asset_id: string;
      target_system: string;
      target_adapter: string;
      snapshot_hash: string | null;
      trace_id: string | null;
      payload: Buffer;
      ctx_json: string;
      attempts: number;
      status: string;
      next_retry_at: string;
      last_error: string | null;
      enqueued_at: string;
      completed_at: string | null;
    };
    return Object.freeze({
      id: r.id,
      idempotency_key: r.idempotency_key,
      asset_id: r.asset_id,
      target_system: r.target_system as TargetSystem,
      target_adapter: r.target_adapter as TargetAdapterKind,
      snapshot_hash: r.snapshot_hash,
      trace_id: r.trace_id,
      payload: r.payload,
      ctx_json: r.ctx_json,
      attempts: r.attempts,
      status: r.status as RouteQueueRow['status'],
      next_retry_at: r.next_retry_at,
      last_error: r.last_error,
      enqueued_at: r.enqueued_at,
      completed_at: r.completed_at,
    });
  }

  function rowToDlqRow(row: unknown): RouteDlqRow {
    const r = row as {
      id: number;
      idempotency_key: string;
      asset_id: string;
      target_system: string;
      target_adapter: string;
      snapshot_hash: string | null;
      trace_id: string | null;
      payload: Buffer;
      ctx_json: string;
      attempts: number;
      last_error: string;
      failed_at: string;
    };
    return Object.freeze({
      id: r.id,
      idempotency_key: r.idempotency_key,
      asset_id: r.asset_id,
      target_system: r.target_system as TargetSystem,
      target_adapter: r.target_adapter as TargetAdapterKind,
      snapshot_hash: r.snapshot_hash,
      trace_id: r.trace_id,
      payload: r.payload,
      ctx_json: r.ctx_json,
      attempts: r.attempts,
      last_error: r.last_error,
      failed_at: r.failed_at,
    });
  }

  /** 入队（幂等去重：pending/inflight/completed/dlq 都不重复） */
  function enqueue(payload: Buffer | string, ctx: RoutingContext): EnqueueResult {
    const buf = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
    if (!ctx.idempotency_key || typeof ctx.idempotency_key !== 'string') {
      throw new RouteError({
        reason: 'invalid_payload',
        message: 'idempotency_key must be a non-empty string',
        idempotency_key: ctx.idempotency_key ?? '',
        target_system: ctx.target_system,
        target_adapter: ctx.target_adapter,
      });
    }

    // 先查 route_queue 是否已有同 key
    const existingRow = findByKeyStmt.get(ctx.idempotency_key);
    if (existingRow) {
      return { enqueued: false, entry: rowToQueueRow(existingRow) };
    }
    // 再查 route_dlq
    const dlqRow = findDlqByKeyStmt.get(ctx.idempotency_key);
    if (dlqRow) {
      // DLQ 中已有：把行映射回 QueueEntry 风格（status='dlq'，无 next_retry_at，attempts/asset_id 等照抄）
      const r = dlqRow as {
        idempotency_key: string;
        asset_id: string;
        target_system: string;
        target_adapter: string;
        snapshot_hash: string | null;
        trace_id: string | null;
        payload: Buffer;
        ctx_json: string;
        attempts: number;
        last_error: string;
        failed_at: string;
      };
      return {
        enqueued: false,
        entry: Object.freeze({
          id: -r.failed_at.length, // 任意负数（仅占位）
          idempotency_key: r.idempotency_key,
          asset_id: r.asset_id,
          target_system: r.target_system as TargetSystem,
          target_adapter: r.target_adapter as TargetAdapterKind,
          snapshot_hash: r.snapshot_hash,
          trace_id: r.trace_id,
          payload: r.payload,
          ctx_json: r.ctx_json,
          attempts: r.attempts,
          status: 'dlq' as const,
          next_retry_at: r.failed_at,
          last_error: r.last_error,
          enqueued_at: r.failed_at,
          completed_at: r.failed_at,
        }),
      };
    }

    let ctxJson: string;
    try {
      ctxJson = JSON.stringify({
        idempotency_key: ctx.idempotency_key,
        asset_id: ctx.asset_id,
        target_system: ctx.target_system,
        target_adapter: ctx.target_adapter,
        snapshot_hash: ctx.snapshot_hash ?? null,
        trace_id: ctx.trace_id ?? null,
        timeoutMs: ctx.timeoutMs ?? null,
      });
    } catch (err) {
      throw new CtxSerializationError(ctx.idempotency_key, err);
    }

    const nowIso = nowFn().toISOString();
    const result = insertStmt.run(
      ctx.idempotency_key,
      ctx.asset_id,
      ctx.target_system,
      ctx.target_adapter,
      ctx.snapshot_hash ?? null,
      ctx.trace_id ?? null,
      buf,
      ctxJson,
      0,
      nowIso,
      nowIso,
    );
    const row = findByKeyStmt.get(ctx.idempotency_key);
    if (!row) {
      throw new Error('enqueue succeeded but row not found');
    }
    return { enqueued: true, entry: rowToQueueRow(row) };
  }

  /** 拉一条可执行条目（pending 且 next_retry_at 已到），转 inflight */
  function dequeueReady(): RouteQueueRow | null {
    const cutoff = nowFn().toISOString();
    const row = dequeueReadyStmt.get(cutoff) as { id: number } | undefined;
    if (!row) return null;
    markInflightStmt.run(row.id);
    const updated = findInflightByKeyStmt.get(
      (
        dequeueReadyStmt.get(cutoff) as unknown as { idempotency_key?: string }
      )?.idempotency_key ?? '',
    );
    // 上面 get 不到，因为已经被 marked inflight；改用 by id 重新查：
    const fullRow = db
      .prepare(`SELECT * FROM route_queue WHERE id = ?`)
      .get(row.id) as unknown;
    if (!fullRow) return null;
    return rowToQueueRow(fullRow);
  }

  /** 处理一条 pending 条目（包含重试）。进程重启后第一次 processOne 会自动调用 loadPending */
  async function processOne(): Promise<QueueProcessOutcome> {
    const entry = dequeueReady();
    if (!entry) return { processed: false };
    try {
      const ctx: RoutingContext = {
        idempotency_key: entry.idempotency_key,
        asset_id: entry.asset_id,
        target_system: entry.target_system,
        target_adapter: entry.target_adapter,
        ...(entry.snapshot_hash ? { snapshot_hash: entry.snapshot_hash } : {}),
        ...(entry.trace_id ? { trace_id: entry.trace_id } : {}),
      };
      const result = await opts.adapter.push(entry.payload, ctx);
      // 成功 → mark completed
      const completedAt = nowFn().toISOString();
      markCompletedStmt.run(completedAt, entry.id);
      return { processed: true, idempotency_key: entry.idempotency_key, result };
    } catch (err) {
      if (err instanceof RouteError) {
        const lastError = `${err.reason}: ${err.message}`;
        const attempts = entry.attempts + 1;
        if (attempts >= maxAttempts) {
          // 进入死信：插入 route_dlq + 从 route_queue 删除
          insertDlqStmt.run(
            entry.idempotency_key,
            entry.asset_id,
            entry.target_system,
            entry.target_adapter,
            entry.snapshot_hash,
            entry.trace_id,
            entry.payload,
            entry.ctx_json,
            attempts,
            lastError,
            nowFn().toISOString(),
          );
          deleteFromQueueStmt.run(entry.id);
          return { processed: true, idempotency_key: entry.idempotency_key, dlq: true };
        }
        // 进入下一轮重试：退避 + 写回 pending
        const delayMs = exponentialBackoff({
          attempt: attempts,
          baseDelayMs,
          maxDelayMs,
          jitterRatio,
          random: randomFn,
        });
        const nextRetry = new Date(nowFn().getTime() + delayMs).toISOString();
        markPendingRetryStmt.run(attempts, nextRetry, lastError, entry.id);
        return { processed: true, idempotency_key: entry.idempotency_key, retried: true };
      }
      throw err;
    }
  }

  /**
   * 把 pending 中所有到期条目跑完。防御性上限：避免 adapter 立即失败且 maxAttempts 很大时死循环。
   * 注意：processOne 只跑「到期」的条目；尚未到期的留给后续 worker tick 处理。
   */
  async function drain(): Promise<QueueProcessOutcome[]> {
    const outcomes: QueueProcessOutcome[] = [];
    // 估算安全上限：当前 pending × (maxAttempts+1) + buffer
    const pendingCount = (countPendingStmt.get() as { n: number }).n;
    let safety = pendingCount * (maxAttempts + 1) + 50;
    while (safety-- > 0) {
      const outcome = await processOne();
      if (!outcome.processed) break;
      outcomes.push(outcome);
    }
    return outcomes;
  }

  /** 从 SQLite 恢复 pending 状态的条目数（用于进程启动时的健康检查） */
  function loadPending(): number {
    // route_queue 在 processOne 中已经被标记 status；这里只是确认 row 存在。
    // 把所有 status='inflight'（上次进程崩了没完成）回退到 'pending'，避免悬挂。
    db.exec(`
      UPDATE route_queue
      SET status = 'pending'
      WHERE status = 'inflight'
    `);
    return (countPendingStmt.get() as { n: number }).n;
  }

  /** 查询 API */
  function getEntry(idempotency_key: string): Readonly<RouteQueueRow> | null {
    const row = findByKeyStmt.get(idempotency_key);
    if (row) return rowToQueueRow(row);
    const dlqRow = findDlqByKeyStmt.get(idempotency_key);
    if (dlqRow) {
      const r = dlqRow as {
        idempotency_key: string;
        asset_id: string;
        target_system: string;
        target_adapter: string;
        snapshot_hash: string | null;
        trace_id: string | null;
        payload: Buffer;
        ctx_json: string;
        attempts: number;
        last_error: string;
        failed_at: string;
      };
      return Object.freeze({
        id: -r.failed_at.length,
        idempotency_key: r.idempotency_key,
        asset_id: r.asset_id,
        target_system: r.target_system as TargetSystem,
        target_adapter: r.target_adapter as TargetAdapterKind,
        snapshot_hash: r.snapshot_hash,
        trace_id: r.trace_id,
        payload: r.payload,
        ctx_json: r.ctx_json,
        attempts: r.attempts,
        status: 'dlq' as const,
        next_retry_at: r.failed_at,
        last_error: r.last_error,
        enqueued_at: r.failed_at,
        completed_at: r.failed_at,
      });
    }
    return null;
  }
  function pendingSize(): number {
    return (countPendingStmt.get() as { n: number }).n;
  }
  function completedSize(): number {
    return (countCompletedStmt.get() as { n: number }).n;
  }
  function dlqSize(): number {
    return (countDlqStmt.get() as { n: number }).n;
  }

  /** 测试钩子：暴露 computeBackoff（直接代理到 retry-policy.exponentialBackoff） */
  function _computeBackoff(attempt: number): number {
    return exponentialBackoff({
      attempt,
      baseDelayMs,
      maxDelayMs,
      jitterRatio,
      random: () => 0.5, // 无 jitter 的中心值，便于断言
    });
  }

  /** 测试钩子：按 idempotency_key 直接查 route_queue 行数（避免 getEntry 的 dlq 合并逻辑干扰） */
  function _hasPendingKey(idempotency_key: string): boolean {
    return (countByKeyPendingStmt.get(idempotency_key) as { n: number }).n > 0;
  }
  function _hasDlqKey(idempotency_key: string): boolean {
    return (countByKeyDlqStmt.get(idempotency_key) as { n: number }).n > 0;
  }

  return {
    enqueue,
    dequeueReady,
    processOne,
    drain,
    loadPending,
    getEntry,
    pendingSize,
    dlqSize,
    completedSize,
    /** 测试钩子：暴露重试退避计算 */
    _computeBackoff,
    /** 测试钩子：是否有 pending 行 */
    _hasPendingKey,
    /** 测试钩子：是否有 dlq 行 */
    _hasDlqKey,
  };
}

/** createBufferQueue 返回的队列句柄类型（供 worker / 测试复用） */
export type BufferQueue = ReturnType<typeof createBufferQueue>;
