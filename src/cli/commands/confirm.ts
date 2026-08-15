/**
 * cli/commands/confirm.ts：device confirm-queue {confirm|cancel|pending}
 *
 * T26 升级：
 *   - confirm / cancel 改走 ConfirmQueue 服务（带四眼原则校验）
 *   - 之前 RollbackService.confirmRollback 自身不带 approver 校验；
 *     现在由 ConfirmQueue 在调用前 assertFourEyePrinciple 强制 approver ≠ requested_by
 *   - 错误归一：ConflictError → CLI exit code 2 + stderr 错误码
 *
 * 流程（confirm）：
 *   1) ConfirmQueue.confirm(pendingId, approver)
 *      - 读 pending 行
 *      - 校验四眼原则
 *      - rollback: 复用 RollbackService.confirmRollback 写 audit + 返 previous hash
 *      - target_change: 直接写 deployment_audit 'confirm' 事件
 *   2) 输出确认结果（CLI 调用方拿到 previous_snapshot_hash 后可重跑编排）
 *
 * 流程（cancel）：
 *   1) ConfirmQueue.cancel(pendingId, reason)
 *   2) 输出 cancelled
 */

import { Command } from 'commander';
import { ConfirmQueue } from '../../core/ledger/confirm-queue.js';
import { ConflictError } from '../../core/ledger/errors.js';
import { PendingAuditAlreadyFinalisedError, PendingAuditNotFoundError } from '../../core/ledger/rollback.js';
import type { CliContext } from '../context.js';
import { createOutputFormatter } from '../output.js';

export interface ConfirmOptions {
  approver: string;
}

export interface CancelOptions {
  reason?: string;
}

export interface ConfirmRunResult {
  pending_id: string;
  asset_id: string;
  op_type: string;
  status: 'confirmed';
  approver: string;
  audit_event_id: number;
  audit_event_ts: string;
  previous_snapshot_hash?: string;
}

export interface CancelRunResult {
  pending_id: string;
  status: 'cancelled';
  reason: string;
}

export class FourEyePrincipleViolationError extends Error {
  override readonly name = 'FourEyePrincipleViolationError';
  constructor(
    message: string,
    public readonly pendingId: string,
    public readonly approver: string,
    public readonly requestedBy: string,
  ) {
    super(message);
  }
}

function toFourEyeCliError(e: ConflictError): FourEyePrincipleViolationError {
  return new FourEyePrincipleViolationError(
    e.message,
    e.resourceId ?? '',
    // 从 message 反解需要的字段；正常情况 resourceId 已带
    '',
    '',
  );
}

export function runConfirm(
  pendingId: string,
  opts: ConfirmOptions,
  ctx: CliContext,
): ConfirmRunResult {
  const queue = new ConfirmQueue({ db: ctx.db });
  let result: ReturnType<ConfirmQueue['confirm']>;
  try {
    result = queue.confirm({
      pending_id: pendingId,
      approver: opts.approver,
    });
  } catch (e) {
    if (e instanceof ConflictError && e.code === 'four_eye_violation') {
      throw toFourEyeCliError(e);
    }
    if (e instanceof PendingAuditNotFoundError) {
      throw e; // 仍透传，由外层处理 exit code
    }
    if (e instanceof PendingAuditAlreadyFinalisedError) {
      throw e;
    }
    throw e;
  }
  return {
    pending_id: pendingId,
    asset_id: result.pending.asset_id,
    op_type: result.pending.op_type,
    status: 'confirmed',
    approver: opts.approver,
    audit_event_id: result.audit_event_id,
    audit_event_ts: result.audit_event_ts,
    ...(result.previous_snapshot_hash !== undefined
      ? { previous_snapshot_hash: result.previous_snapshot_hash }
      : {}),
  };
}

export function runCancel(
  pendingId: string,
  opts: CancelOptions,
  ctx: CliContext,
): CancelRunResult {
  const queue = new ConfirmQueue({ db: ctx.db });
  const reason = opts.reason ?? 'cancelled by user';
  queue.cancel({ pending_id: pendingId, reason });
  return {
    pending_id: pendingId,
    status: 'cancelled',
    reason,
  };
}

export function runListPending(
  ctx: CliContext,
  assetId?: string,
): readonly {
  id: string;
  op_type: string;
  asset_id: string;
  snapshot_hash: string | null;
  requested_by: string;
  requested_at: string;
  status: string;
}[] {
  const queue = new ConfirmQueue({ db: ctx.db });
  return queue.listPending(assetId);
}

export function makeConfirmCommand(getCtx: () => CliContext): Command {
  const confirm = new Command('confirm')
    .description('确认一条 pending_audit（rollback 等）— approver 必须 ≠ requested_by（四眼原则）')
    .argument('<id>', 'pending_audit id（rollback 申请时返回）')
    .requiredOption('--approver <name>', '确认人（必须 ≠ requested_by）')
    .action((pendingId: string, opts: ConfirmOptions) => {
      const ctx = getCtx();
      const fmt = createOutputFormatter({ format: ctx.format, stdout: ctx.stdout, stderr: ctx.stderr });
      try {
        const result = runConfirm(pendingId, opts, ctx);
        fmt.print(result);
        process.exitCode = 0;
      } catch (e) {
        if (e instanceof FourEyePrincipleViolationError) {
          fmt.event(
            `confirm failed [four_eye_violation]: ${e.message} (pending=${e.pendingId || '(unknown)'})`,
          );
          process.exitCode = 2;
        } else if (e instanceof PendingAuditNotFoundError) {
          fmt.event(`confirm failed [not_found]: ${e.message}`);
          process.exitCode = 2;
        } else if (e instanceof PendingAuditAlreadyFinalisedError) {
          fmt.event(`confirm failed [already_finalised]: ${e.message}`);
          process.exitCode = 2;
        } else {
          fmt.event(`confirm failed: ${e instanceof Error ? e.message : String(e)}`);
          process.exitCode = 2;
        }
      } finally {
        ctx.close();
      }
    });

  const cancel = new Command('cancel')
    .description('取消一条 pending_audit')
    .argument('<id>', 'pending_audit id')
    .option('--reason <text>', '取消原因')
    .action((pendingId: string, opts: CancelOptions) => {
      const ctx = getCtx();
      const fmt = createOutputFormatter({ format: ctx.format, stdout: ctx.stdout, stderr: ctx.stderr });
      try {
        const result = runCancel(pendingId, opts, ctx);
        fmt.print(result);
        process.exitCode = 0;
      } catch (e) {
        fmt.event(`cancel failed: ${e instanceof Error ? e.message : String(e)}`);
        process.exitCode = 2;
      } finally {
        ctx.close();
      }
    });

  const pending = new Command('pending')
    .description('列出 pending 状态的待确认条目')
    .argument('[asset_id]', '可选过滤单一资产号')
    .action((assetId?: string) => {
      const ctx = getCtx();
      const fmt = createOutputFormatter({ format: ctx.format, stdout: ctx.stdout, stderr: ctx.stderr });
      try {
        const rows = runListPending(ctx, assetId);
        if (fmt.format === 'json' || fmt.format === 'quiet') {
          fmt.print(rows);
        } else {
          if (rows.length === 0) {
            fmt.print('(no pending audit entries)');
          } else {
            fmt.printTable(
              ['id', 'op_type', 'asset_id', 'requested_by', 'requested_at', 'status'],
              rows.map((r) => [
                r.id.slice(0, 8) + '…',
                r.op_type,
                r.asset_id,
                r.requested_by,
                r.requested_at,
                r.status,
              ]),
            );
          }
        }
        process.exitCode = 0;
      } catch (e) {
        fmt.event(`list pending failed: ${e instanceof Error ? e.message : String(e)}`);
        process.exitCode = 2;
      } finally {
        ctx.close();
      }
    });

  const group = new Command('confirm-queue').description('待确认队列操作（四眼原则 + CLI/API 双入口）').addCommand(confirm).addCommand(cancel).addCommand(pending);
  return group;
}

/**
 * 兼容别名：与 cli/index.ts 期望的 confirm 子命令注册一致。
 */
export function buildConfirmCommands(getCtx: () => CliContext): Command[] {
  return [makeConfirmCommand(getCtx)];
}
