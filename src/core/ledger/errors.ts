/**
 * ledger/errors.ts：ledger 模块的领域级异常。
 *
 * 设计动机：
 *   - rollback / target_change 等危险动作走「待确认队列 → confirm」两步式；
 *   - 防御性校验（approver 不得 == requested_by = 四眼原则）需要单独的异常类型，
 *     方便 CLI / API 错误处理层把「四眼原则违反」映射成 409 Conflict。
 *   - 与 src/core/ledger/rollback.ts 内置的 RollbackEnqueueError / NoPreviousSnapshotError
 *     / PendingAuditNotFoundError / PendingAuditAlreadyFinalisedError 保持解耦 —
 *     errors.ts 只放**跨模块复用**的领域级异常。
 *
 * 责任链位置：
 *   - 上游：src/core/ledger/confirm-queue.ts 抛 ConflictError
 *   - 下游：src/cli/commands/confirm.ts / src/api/routes/confirm.ts 捕获并展示
 */

import { PendingAuditAlreadyFinalisedError } from './rollback.js';

/**
 * 四眼原则违反：approver 与 requested_by 是同一人。
 *
 * 用法：
 *   throw new ConflictError('four_eye_violation', 'approver must differ from requested_by');
 *   → API 路由映射为 409 Conflict
 *   → CLI 走 stderr + exit code 2
 */
export class ConflictError extends Error {
  override readonly name: string = 'ConflictError';
  /** 业务错误码（用于 API JSON 响应 / CLI 错误码）。 */
  readonly code: string;
  /** 关联资源 id（pending_audit id 等），便于审计。 */
  readonly resourceId?: string;
  /** 关联字段（approver / requested_by 等）。 */
  readonly field?: string;

  constructor(code: string, message: string, opts?: { resourceId?: string; field?: string }) {
    super(message);
    this.code = code;
    if (opts?.resourceId !== undefined) this.resourceId = opts.resourceId;
    if (opts?.field !== undefined) this.field = opts.field;
  }
}

/** ConflictError.code 的字面量类型（便于 switch 判别）。 */
export type ConflictCode =
  | 'four_eye_violation'
  | 'invalid_status_transition'
  | 'pending_already_finalised';

export function isFourEyeViolation(err: unknown): err is ConflictError {
  return err instanceof ConflictError && err.code === 'four_eye_violation';
}

export function isPendingAlreadyFinalised(err: unknown): err is PendingAuditAlreadyFinalisedError {
  return err instanceof PendingAuditAlreadyFinalisedError;
}
