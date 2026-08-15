/**
 * ledger/confirm-queue.ts：待确认队列的统一封装。
 *
 * 设计动机：
 *   - T10/T11/T12 已实现 pending_audit 表 + RollbackService.enqueueRollback +
 *     confirmRollback + cancelRollback + API 路由；本任务在它之上**统一入口**，
 *     让 rollback / target_change / confirm_request 多种 op_type 走同一 confirm 流程。
 *   - 「四眼原则」（four-eye principle）作为 **confirm 阶段**的硬约束：
 *     approver 必须 ≠ requested_by；违反时抛 ConflictError(code='four_eye_violation')。
 *   - 与 rollback.ts 的关系：ConfirmQueue 复用 RollbackService.confirmRollback，
 *     但在 confirm 之前**额外**校验 approver ≠ requested_by；RollbackService
 *     自身不重复校验以保留 v1 兼容（legacy tests）。
 *   - 错误归一：所有四眼原则违反都归一为 ConflictError，便于 CLI / API 错误层
 *     一处捕获（而不是每个错误类型各自处理）。
 *
 * 责任链位置：
 *   - 上游：T11 CLI / T12 API / T14 MCP 工具 → enqueue；confirm/cancel 也走本服务
 *   - 下游：T33 cross-entrypoint 联动测试 / T34 demo.sh
 */

import type { DbHandle } from './db.js';
import { ConflictError, type ConflictCode } from './errors.js';
import {
  PendingAuditAlreadyFinalisedError,
  PendingAuditNotFoundError,
  RollbackService,
  type PendingAuditRow,
} from './rollback.js';
import { AuditService } from './audit.js';

export type ConfirmStatus = 'pending' | 'confirmed' | 'cancelled';

export interface EnqueueConfirmInput {
  asset_id: string;
  /** 关联 snapshot hash（rollback 时必填；target_change 可空） */
  snapshot_hash?: string | null;
  /** 操作类型（rollback / target_change） */
  op_type: 'rollback' | 'target_change';
  /** 申请人 */
  requested_by: string;
  /** payload（写入 payload_json） */
  payload: Readonly<Record<string, unknown>>;
  /** 来源标识（CLI/API/MCP 等），写入 extra 后供审计 */
  source?: string;
  /** 备注（写入 pending_audit.payload_json.reason） */
  reason?: string;
}

export interface ConfirmInput {
  pending_id: string;
  /** 确认人；必须 ≠ requested_by（四眼原则） */
  approver: string;
  /** 自定义时间源（测试钩子） */
  now?: () => Date;
}

export interface CancelInput {
  pending_id: string;
  reason: string;
  /** 取消人（仅日志留痕，不参与四眼校验） */
  cancelled_by?: string;
  /** 自定义时间源（测试钩子） */
  now?: () => Date;
}

export interface ConfirmResult {
  pending: PendingAuditRow;
  /** 写 deployment_audit 的事件 id（仅 confirm 有；cancel 不写） */
  audit_event_id: number;
  /** 写 deployment_audit 的事件时间 */
  audit_event_ts: string;
  /** 仅 rollback op_type 时返回；target_change 不涉及 snapshot 回退 */
  previous_snapshot_hash?: string;
}

export interface CancelResult {
  pending: PendingAuditRow;
  status: 'cancelled';
  reason: string;
}

export class ConfirmQueueOptionsError extends Error {
  override readonly name = 'ConfirmQueueOptionsError';
  constructor(msg: string) {
    super(`ConfirmQueue options invalid: ${msg}`);
  }
}

/**
 * 校验四眼原则：approver 与 requested_by 不同。
 * 失败抛 ConflictError(code='four_eye_violation')。
 */
function assertFourEyePrinciple(
  pending: PendingAuditRow,
  approver: string,
): void {
  if (!approver || approver.trim().length === 0) {
    throw new ConflictError(
      'four_eye_violation' satisfies ConflictCode,
      'approver is required',
      { resourceId: pending.id, field: 'approver' },
    );
  }
  if (approver === pending.requested_by) {
    throw new ConflictError(
      'four_eye_violation' satisfies ConflictCode,
      `four-eye principle violated: approver '${approver}' must differ from requested_by '${pending.requested_by}'`,
      { resourceId: pending.id, field: 'approver' },
    );
  }
}

/**
 * ConfirmQueue：跨 op_type（rollback / target_change）的统一 confirm queue 服务。
 *
 * 关键约束：
 *   - enqueue 任何 op_type 都先入 pending_audit（不入 deployment_audit）
 *   - confirm 时强制四眼原则
 *   - cancel 仅 pending 状态可取消
 *
 * 复用：
 *   - 内部持有 RollbackService 处理 rollback op_type 的 previous_snapshot_hash 查找
 *   - target_change op_type 不涉及 snapshot 回退，确认后只写 audit 不查 previous
 */
export class ConfirmQueue {
  private readonly db: DbHandle;
  private readonly rollback: RollbackService;
  private readonly audit: AuditService;
  private readonly now: () => Date;

  constructor(deps: {
    db: DbHandle;
    rollback?: RollbackService;
    audit?: AuditService;
    now?: () => Date;
  }) {
    if (!deps.db) throw new ConfirmQueueOptionsError('db is required');
    this.db = deps.db;
    this.audit = deps.audit ?? new AuditService({ db: deps.db });
    this.rollback =
      deps.rollback ?? new RollbackService({ db: deps.db, audit: this.audit });
    this.now = deps.now ?? (() => new Date());
  }

  /**
   * 把请求写入待确认队列。
   * 返回的 row 可直接返回给 API/CLI 响应。
   */
  enqueue(input: EnqueueConfirmInput): PendingAuditRow {
    if (!input.asset_id || input.asset_id.trim().length === 0) {
      throw new ConfirmQueueOptionsError('asset_id is required');
    }
    if (!input.requested_by || input.requested_by.trim().length === 0) {
      throw new ConfirmQueueOptionsError('requested_by is required');
    }
    if (input.op_type !== 'rollback' && input.op_type !== 'target_change') {
      throw new ConfirmQueueOptionsError(
        `op_type must be 'rollback' or 'target_change'; got '${input.op_type}'`,
      );
    }

    const id = AuditService.newPendingId();
    const nowIso = this.now().toISOString();
    const payloadObj: Record<string, unknown> = { ...input.payload };
    if (input.reason !== undefined) payloadObj['reason'] = input.reason;
    if (input.source !== undefined) payloadObj['source'] = input.source;

    this.db
      .prepare(
        `INSERT INTO pending_audit
          (id, op_type, asset_id, snapshot_hash, payload_json,
           requested_by, requested_at, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`,
      )
      .run(
        id,
        input.op_type,
        input.asset_id,
        input.snapshot_hash ?? null,
        JSON.stringify(payloadObj),
        input.requested_by,
        nowIso,
      );
    return this.readOrThrow(id);
  }

  /**
   * 确认一条 pending_audit。
   *
   * 流程：
   *   1) 读取 pending 行（不存在抛 PendingAuditNotFoundError）
   *   2) status != 'pending' 抛 PendingAuditAlreadyFinalisedError
   *   3) **四眼原则校验**（approver ≠ requested_by；空字符串也拒）— 失败抛 ConflictError
   *   4) op_type=rollback → 调 RollbackService.confirmRollback（写 audit + 返 previous hash）
   *   5) op_type=target_change → 直接写 deployment_audit 事件，不查 previous snapshot
   *   6) 返回 ConfirmResult
   *
   * 错误归一：
   *   - PendingAuditNotFoundError → API 404
   *   - PendingAuditAlreadyFinalisedError → API 409
   *   - ConflictError(four_eye_violation) → API 409
   *   - NoPreviousSnapshotError → API 422（rollback 无回退目标时）
   */
  confirm(input: ConfirmInput): ConfirmResult {
    if (!input.pending_id) throw new ConfirmQueueOptionsError('pending_id is required');
    const pending = this.readOrThrow(input.pending_id);
    if (pending.status !== 'pending') {
      throw new PendingAuditAlreadyFinalisedError(
        input.pending_id,
        pending.status,
      );
    }
    // 四眼原则 — 这是本任务的核心
    assertFourEyePrinciple(pending, input.approver);

    if (pending.op_type === 'rollback') {
      // 复用 RollbackService 路径（含 snapshot 链查询 + audit 写入）
      const result = this.rollback.confirmRollback(input.pending_id, input.approver);
      return {
        pending: result.pending,
        audit_event_id: result.audit_event.id,
        audit_event_ts: result.audit_event.ts,
        previous_snapshot_hash: result.previous_snapshot_hash,
      };
    }
    // target_change：直接写 deployment_audit
    if (pending.snapshot_hash == null) {
      throw new ConfirmQueueOptionsError(
        `target_change requires snapshot_hash; pending ${pending.id} has no snapshot`,
      );
    }
    const nowIso = (input.now ?? this.now)().toISOString();
    const payload = JSON.parse(pending.payload_json) as Record<string, unknown>;
    const row = this.audit.writeConfirmedEvent({
      snapshot_hash: pending.snapshot_hash,
      asset_id: pending.asset_id,
      action: 'confirm',
      status: 'ok',
      ts: nowIso,
      extra: {
        pending_audit_id: pending.id,
        op_type: pending.op_type,
        approver: input.approver,
        source: payload['source'] ?? null,
        reason: payload['reason'] ?? null,
        payload,
      },
    });
    // 标记 pending 行 confirmed
    this.db
      .prepare(
        `UPDATE pending_audit
         SET status='confirmed', approver=?, confirmed_at=?
         WHERE id = ?`,
      )
      .run(input.approver, nowIso, input.pending_id);
    return {
      pending: { ...pending, status: 'confirmed', approver: input.approver, confirmed_at: nowIso },
      audit_event_id: row.id,
      audit_event_ts: row.ts,
    };
  }

  /**
   * 取消一条 pending_audit。
   *
   * 取消不需要四眼原则（取消是「否定」动作，不像 confirm 是「肯定」动作）；
   * 但只允许 status='pending' 状态取消。
   */
  cancel(input: CancelInput): CancelResult {
    if (!input.pending_id) throw new ConfirmQueueOptionsError('pending_id is required');
    const pending = this.readOrThrow(input.pending_id);
    if (pending.status !== 'pending') {
      throw new PendingAuditAlreadyFinalisedError(
        input.pending_id,
        pending.status,
      );
    }
    const nowIso = (input.now ?? this.now)().toISOString();
    this.db
      .prepare(
        `UPDATE pending_audit
         SET status='cancelled', cancelled_at=?, cancel_reason=?
         WHERE id = ?`,
      )
      .run(nowIso, input.reason, input.pending_id);
    const updated = this.readOrThrow(input.pending_id);
    return {
      pending: updated,
      status: 'cancelled',
      reason: input.reason,
    };
  }

  /** 列出 pending 状态条目（可选 asset_id 过滤）。 */
  listPending(asset_id?: string): readonly PendingAuditRow[] {
    return this.rollback.listPending(asset_id);
  }

  /** 读取单条；不存在抛 PendingAuditNotFoundError。 */
  readOrThrow(id: string): PendingAuditRow {
    return this.rollback.readPendingOrThrow(id);
  }

  /** 读取单条；不存在返 null。 */
  read(id: string): PendingAuditRow | null {
    return this.rollback.readPending(id);
  }
}
