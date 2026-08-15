/**
 * cli/commands/rollback.ts：device rollback <asset_id>
 *
 * 流程：
 *   1) 读 deployment_audit 找该 asset_id 当前 snapshot_hash（最近一次 deploy 'ok'）
 *   2) enqueueRollback → 写 pending_audit (status='pending')
 *   3) 输出 pending id（人工 confirm 才生效，符合「目标系统变更先入待确认队列」约束）
 *
 * 注：本任务只走 enqueue；confirm 由 src/cli/commands/confirm.ts 的
 *    `device confirm <id>` 子命令处理。
 */

import { Command } from 'commander';
import { AuditService } from '../../core/ledger/audit.js';
import { RollbackService } from '../../core/ledger/rollback.js';
import type { CliContext } from '../context.js';
import { createOutputFormatter } from '../output.js';

export interface RollbackOptions {
  reason?: string;
  requestedBy?: string;
  /** 测试钩子：直接传当前 snapshot hash（跳过 audit 查询） */
  currentSnapshotHash?: string;
}

export interface RollbackEnqueueResult {
  pending_id: string;
  asset_id: string;
  current_snapshot_hash: string;
  requested_at: string;
}

export function runRollback(
  assetId: string,
  opts: RollbackOptions,
  ctx: CliContext,
): RollbackEnqueueResult {
  const audit = new AuditService({ db: ctx.db });
  const rollback = new RollbackService({ db: ctx.db, audit });

  // 找最近一次 status='ok' 且 action='deploy' 的 snapshot_hash
  let currentHash = opts.currentSnapshotHash;
  if (!currentHash) {
    const events = audit.listEvents({ asset_id: assetId, action: 'deploy', status: 'ok', limit: 1 });
    if (events.length === 0 || !events[0]) {
      throw new Error(`no successful deploy found for asset_id=${assetId}`);
    }
    currentHash = events[0].snapshot_hash;
  }

  const pending = rollback.enqueueRollback({
    asset_id: assetId,
    current_snapshot_hash: currentHash,
    requested_by: opts.requestedBy ?? 'cli-user',
    reason: opts.reason,
  });

  return {
    pending_id: pending.id,
    asset_id: pending.asset_id,
    current_snapshot_hash: pending.snapshot_hash ?? '',
    requested_at: pending.requested_at,
  };
}

export function makeRollbackCommand(getCtx: () => CliContext): Command {
  const cmd = new Command('rollback')
    .description('回滚到上一个稳定版本（先入确认队列）')
    .argument('<asset_id>', '设备资产号')
    .option('--reason <text>', '回滚原因')
    .option('--requested-by <name>', '申请人', 'cli-user')
    .action((assetId: string, opts: RollbackOptions) => {
      const ctx = getCtx();
      const fmt = createOutputFormatter({ format: ctx.format, stdout: ctx.stdout, stderr: ctx.stderr });
      try {
        const result = runRollback(assetId, opts, ctx);
        fmt.print({
          status: 'pending',
          pending_id: result.pending_id,
          asset_id: result.asset_id,
          current_snapshot_hash: result.current_snapshot_hash,
          requested_at: result.requested_at,
          message: 'rollback enqueued; run `device confirm <id>` to apply',
        });
        process.exitCode = 0;
      } catch (e) {
        fmt.event(`rollback enqueue failed: ${e instanceof Error ? e.message : String(e)}`);
        process.exitCode = 2;
      } finally {
        ctx.close();
      }
    });
  return cmd;
}