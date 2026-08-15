/**
 * ledger/rollback.ts：设备回滚到上一稳定 snapshot。
 *
 * 设计动机：
 *   - rollback 是「危险动作」：写入待确认队列（pending_audit）而非直接执行。
 *   - 调用方（编排层 / CLI / API）需走：
 *     1) enqueueRollback(asset_id, requested_by) → 写入 pending_audit (op_type='rollback')
 *     2) confirmRollback(id, approver)         → 把 rollback 事件转正到 deployment_audit
 *        并返回上一个稳定 snapshot hash 供调用方重新触发编排
 *   - 「上一稳定 snapshot」的判定（v2 / T23）：从 snapshot_versions 表沿
 *     parent_hash 链向上找第一个 is_stable=1 的祖先；不再按 deployment_audit
 *     ts DESC 排序（避免并发写导致 ts 倒序、dup-deploy 后回滚选错）。
 *   - 旧 v1 行为（findPreviousStableSnapshot 直接查 deployment_audit）
 *     保留为 fallback，**仅在 snapshot_versions 表为空**时启用（兼容首版
 *     部署：上线前 snapshot_versions 还未写过 row）。
 *
 * 责任链位置：
 *   - 输入：DB handle + asset_id + requested_by / approver
 *   - 输出：pending_audit id + （confirm 后）上一个稳定 snapshot hash
 *   - 调用方：T11 CLI device rollback、T12 API POST /devices/:id/rollback
 */

import type { DbHandle } from './db.js';
import { AuditService, type AuditAction, type WriteEventInput } from './audit.js';
import { SnapshotVersions } from './snapshot-versions.js';

export type PendingOpType = 'rollback' | 'target_change';

export interface PendingAuditRow {
  readonly id: string;
  readonly op_type: PendingOpType;
  readonly asset_id: string;
  readonly snapshot_hash: string | null;
  readonly payload_json: string;
  readonly requested_by: string;
  readonly requested_at: string;
  readonly status: 'pending' | 'confirmed' | 'cancelled';
  readonly approver: string | null;
  readonly confirmed_at: string | null;
  readonly cancelled_at: string | null;
  readonly cancel_reason: string | null;
}

export interface EnqueueRollbackInput {
  asset_id: string;
  current_snapshot_hash: string;
  requested_by: string;
  reason?: string;
}

export class RollbackEnqueueError extends Error {
  override readonly name = 'RollbackEnqueueError';
}

export class NoPreviousSnapshotError extends Error {
  override readonly name = 'NoPreviousSnapshotError';
  constructor(asset_id: string) {
    super(`no previous stable snapshot found for asset_id=${asset_id}`);
  }
}

export class PendingAuditNotFoundError extends Error {
  override readonly name = 'PendingAuditNotFoundError';
  constructor(id: string) {
    super(`pending audit entry not found: ${id}`);
  }
}

export class PendingAuditAlreadyFinalisedError extends Error {
  override readonly name = 'PendingAuditAlreadyFinalisedError';
  constructor(id: string, status: string) {
    super(`pending audit entry ${id} already ${status}`);
  }
}

/**
 * RollbackService：enqueue / confirm / cancel pending_audit 中的 rollback 操作。
 *
 * 字段语义：
 *   - payload_json 包含 current_snapshot_hash + reason + 重新编排所需的元数据
 *   - confirm 后同时把 rollback 事件写入 deployment_audit（status='ok'），
 *     并返回上一个稳定 snapshot hash（默认走 snapshot_versions 的 parent_hash
 *     链；snapshot_versions 表为空时降级到 v1 行为「deployment_audit ts DESC 排序」）
 */
export class RollbackService {
  private readonly db: DbHandle;
  private readonly audit: AuditService;
  private readonly snapshotVersions: SnapshotVersions;
  private readonly now: () => Date;

  constructor(deps: {
    db: DbHandle;
    audit?: AuditService;
    snapshotVersions?: SnapshotVersions;
    now?: () => Date;
  }) {
    this.db = deps.db;
    this.audit = deps.audit ?? new AuditService({ db: deps.db });
    this.snapshotVersions =
      deps.snapshotVersions ?? new SnapshotVersions({ db: deps.db });
    this.now = deps.now ?? (() => new Date());
  }

  /**
   * 把 rollback 请求写入待确认队列。
   * 返回 pending_audit.id；调用方需把它展示给值班员（CLI list / API list）。
   */
  enqueueRollback(input: EnqueueRollbackInput): PendingAuditRow {
    const id = AuditService.newPendingId();
    const nowIso = this.now().toISOString();
    const payload = {
      current_snapshot_hash: input.current_snapshot_hash,
      reason: input.reason ?? null,
    };
    this.db
      .prepare(
        `INSERT INTO pending_audit
          (id, op_type, asset_id, snapshot_hash, payload_json,
           requested_by, requested_at, status)
         VALUES (?, 'rollback', ?, ?, ?, ?, ?, 'pending')`,
      )
      .run(
        id,
        input.asset_id,
        input.current_snapshot_hash,
        JSON.stringify(payload),
        input.requested_by,
        nowIso,
      );
    return this.readPendingOrThrow(id);
  }

  /** 列出 pending 状态的待确认条目（status='pending'）。 */
  listPending(asset_id?: string): readonly PendingAuditRow[] {
    const sql = asset_id
      ? `SELECT * FROM pending_audit WHERE status='pending' AND asset_id=? ORDER BY requested_at DESC`
      : `SELECT * FROM pending_audit WHERE status='pending' ORDER BY requested_at DESC`;
    const rows = (asset_id ? this.db.prepare(sql).all(asset_id) : this.db.prepare(sql).all()) as PendingAuditRow[];
    return Object.freeze(rows);
  }

  /** 读取单条；不存在抛错。 */
  readPendingOrThrow(id: string): PendingAuditRow {
    const row = this.readPending(id);
    if (!row) throw new PendingAuditNotFoundError(id);
    return row;
  }

  readPending(id: string): PendingAuditRow | null {
    const row = this.db.prepare(`SELECT * FROM pending_audit WHERE id = ?`).get(id) as
      | PendingAuditRow
      | undefined;
    return row ?? null;
  }

  /**
   * 确认一条 pending_audit：
   *   1) 把 status 标记为 confirmed（写 approver + confirmed_at）
   *   2) 在 deployment_audit 写入 rollback 事件（status='ok'）
   *   3) 返回上一个稳定 snapshot hash（从历史 deployment_audit 中查找）
   *
   * 若上一个稳定 snapshot 找不到，抛 NoPreviousSnapshotError（rollback 没法回退）。
   */
  confirmRollback(id: string, approver: string): {
    pending: PendingAuditRow;
    previous_snapshot_hash: string;
    audit_event: { id: number; ts: string };
  } {
    const pending = this.readPendingOrThrow(id);
    if (pending.status !== 'pending') {
      throw new PendingAuditAlreadyFinalisedError(id, pending.status);
    }
    const previousSnapshotHash = this.findPreviousStableSnapshot(
      pending.asset_id,
      pending.snapshot_hash,
    );
    if (!previousSnapshotHash) {
      throw new NoPreviousSnapshotError(pending.asset_id);
    }

    const nowIso = this.now().toISOString();
    // 1) 更新 pending_audit 行
    this.db
      .prepare(
        `UPDATE pending_audit
         SET status='confirmed', approver=?, confirmed_at=?
         WHERE id = ?`,
      )
      .run(approver, nowIso, id);

    // 2) 写 deployment_audit rollback 事件
    const payload = JSON.parse(pending.payload_json) as {
      current_snapshot_hash: string;
      reason: string | null;
    };
    const eventInput: WriteEventInput = {
      snapshot_hash: pending.snapshot_hash ?? pending.id, // fallback: 用 pending id 当 hash（极少见）
      asset_id: pending.asset_id,
      action: 'rollback' satisfies AuditAction,
      status: 'ok',
      ts: nowIso,
      extra: {
        pending_audit_id: id,
        approver,
        previous_snapshot_hash: previousSnapshotHash,
        current_snapshot_hash: payload.current_snapshot_hash,
        reason: payload.reason,
      },
    };
    // snapshot_hash 校验：pending.snapshot_hash 必须 64 字符十六进制；
    // 若不是（例如 pending.snapshot_hash=null），拒绝 confirm 以避免非法 hash 写入 audit。
    assertPendingSnapshotHashValid(pending.snapshot_hash);
    const row = this.audit.writeConfirmedEvent(eventInput);

    return {
      pending: { ...pending, status: 'confirmed', approver, confirmed_at: nowIso },
      previous_snapshot_hash: previousSnapshotHash,
      audit_event: { id: row.id, ts: row.ts },
    };
  }

  /** 取消一条 pending_audit（仅 pending 状态可取消）。 */
  cancelRollback(id: string, reason: string): PendingAuditRow {
    const pending = this.readPendingOrThrow(id);
    if (pending.status !== 'pending') {
      throw new PendingAuditAlreadyFinalisedError(id, pending.status);
    }
    const nowIso = this.now().toISOString();
    this.db
      .prepare(
        `UPDATE pending_audit
         SET status='cancelled', cancelled_at=?, cancel_reason=?
         WHERE id = ?`,
      )
      .run(nowIso, reason, id);
    return this.readPendingOrThrow(id);
  }

  /**
   * 找 asset_id 的「上一个稳定 snapshot hash」（v2 / T23）：
   *   - 优先：snapshot_versions 沿 parent_hash 链向上找第一个 is_stable=1 的祖先
   *   - 降级：snapshot_versions 表为空（listAllVersions 返空）→ 走 v1 行为
   *     （deployment_audit ts DESC 排序，取 hash ≠ currentSnapshotHash 的第一条）
   *   - 找不到 → null
   *
   * 行为差异（v2 vs v1）：
   *   - v1 依赖 audit ts，可能因并发写导致 ts 倒序
   *   - v2 依赖 parent_hash 链，更稳定；首版部署前 snapshot_versions 为空
   *     走 v1 兼容
   */
  findPreviousStableSnapshot(
    asset_id: string,
    currentSnapshotHash: string | null,
  ): string | null {
    // v2 优先：snapshot_versions 父子链
    const allVersions = this.snapshotVersions.listAllVersions(asset_id);
    if (allVersions.length > 0) {
      return this.snapshotVersions.findPreviousStableSnapshot(
        asset_id,
        currentSnapshotHash,
      );
    }
    // v1 降级：deployment_audit ts DESC 排序
    const rows = this.db
      .prepare(
        `SELECT snapshot_hash, ts FROM deployment_audit
         WHERE asset_id = ? AND action = 'deploy' AND status = 'ok'
         ORDER BY ts DESC, id DESC`,
      )
      .all(asset_id) as Array<{ snapshot_hash: string; ts: string }>;
    for (const r of rows) {
      if (r.snapshot_hash !== currentSnapshotHash) return r.snapshot_hash;
    }
    return null;
  }

  /**
   * 设备回滚入口（高层便捷函数）：
   *   1) enqueueRollback → 写 pending_audit
   *   2) confirmRollback → 找上一稳定 snapshot + 写 deployment_audit
   *   3) 调用 orchestrate(prevManifest, ctx) 重新跑编排（run + route 阶段）
   *   4) 返回 orchestrate 结果
   *
   * 该入口在 T15 golden e2e / T33 cross-entrypoint 中会被调用；
   * T11 CLI / T12 API 走两步式（先 enqueue 给人看，再 confirm）。
   */
  async performRollback(args: {
    asset_id: string;
    current_snapshot_hash: string;
    requested_by: string;
    approver: string;
    prevManifestProvider: () => Promise<unknown>; // 返回 DeviceManifest；类型由调用方决定
    orchestrator: (manifest: unknown, ctx: unknown) => Promise<unknown>;
    ctx: unknown;
    reason?: string;
  }): Promise<unknown> {
    const pending = this.enqueueRollback({
      asset_id: args.asset_id,
      current_snapshot_hash: args.current_snapshot_hash,
      requested_by: args.requested_by,
      reason: args.reason,
    });
    const { previous_snapshot_hash } = this.confirmRollback(pending.id, args.approver);
    const manifest = await args.prevManifestProvider();
    return args.orchestrator(manifest, args.ctx) as unknown;
    // previous_snapshot_hash 已写入 audit extra 字段，调用方可在编排结果里取用。
  }
}

/** pending.snapshot_hash 必须合法；非法时抛错。 */
function assertPendingSnapshotHashValid(hash: string | null): void {
  if (!hash) {
    throw new RollbackEnqueueError('pending_audit.snapshot_hash is empty; cannot confirm');
  }
  if (!/^[0-9a-f]{64}$/.test(hash)) {
    throw new RollbackEnqueueError(
      `pending_audit.snapshot_hash must be 64 lowercase hex chars; got '${hash}'`,
    );
  }
}