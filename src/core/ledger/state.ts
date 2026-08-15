/**
 * ledger/state.ts：设备状态机（online / degraded / offline / starting）。
 *
 * 设计动机：
 *   - 状态推进由心跳 + 数据流共同驱动（与 src/runtime/types.ts 的
 *     EdgeRuntimeStatus 保持一致）。
 *   - 阈值参数化：HEARTBEAT_INTERVAL_MS / DEGRADED_THRESHOLD_MS /
 *     OFFLINE_THRESHOLD_MS 从 src/config/env.ts 注入。
 *
 * 状态机规则（与 T22 heartbeat 保持一致）：
 *   starting  ──收到 heartbeat / data──▶ online
 *   online    ──last_heartbeat_at 缺失 > degradedMs──▶ degraded
 *   degraded  ──last_heartbeat_at 缺失 > offlineMs──▶ offline
 *   degraded  ──收到 heartbeat / data──▶ online（回流）
 *   offline   ──收到 heartbeat / data──▶ online（回流）
 *
 * 责任链位置：
 *   - 输入：DB handle + asset_id + 时间戳工厂 + 阈值
 *   - 输出：更新后的 status；emitter 用于给订阅者推送（保持接口稳定）
 */

import type { DbHandle } from './db.js';

export type DeviceStatus = 'starting' | 'online' | 'degraded' | 'offline';

export interface StateThresholds {
  /** 心跳上报周期（仅用于语义；不强制 enforce）。 */
  readonly heartbeatIntervalMs: number;
  /** 从「最近心跳」到现在超过此值 → degraded。 */
  readonly degradedMs: number;
  /** 从「最近心跳」到现在超过此值 → offline（且一定 >= degradedMs）。 */
  readonly offlineMs: number;
}

export const DEFAULT_THRESHOLDS: StateThresholds = Object.freeze({
  heartbeatIntervalMs: 10_000,
  degradedMs: 30_000,
  offlineMs: 120_000,
});

export interface DeviceStateRow {
  readonly asset_id: string;
  readonly status: DeviceStatus;
  readonly last_heartbeat_at: string | null;
  readonly last_data_at: string | null;
  readonly updated_at: string;
}

/**
 * 计算状态（不写库）：
 *   - 有最近心跳或数据（距 now < degradedMs）→ online
 *   - 距 now >= degradedMs 且 < offlineMs     → degraded
 *   - 距 now >= offlineMs                      → offline
 *   - 从未上报过                               → starting
 *
 * 「最近事件」优先取 last_data_at，再取 last_heartbeat_at（数据流比心跳更近，
 * 表示设备实际在工作）。
 */
export function evaluateStatus(
  row: Pick<DeviceStateRow, 'status' | 'last_heartbeat_at' | 'last_data_at'>,
  now: Date,
  thresholds: StateThresholds = DEFAULT_THRESHOLDS,
): DeviceStatus {
  const lastEventAt = pickLatestIso(row.last_data_at, row.last_heartbeat_at);
  if (!lastEventAt) {
    // 从未上报过；保留 starting（不强制推到 online）。
    return 'starting';
  }
  const elapsedMs = now.getTime() - Date.parse(lastEventAt);
  if (elapsedMs < 0) {
    // 未来时间戳（时钟漂移）：保守推到 degraded，让值班人工核对。
    return 'degraded';
  }
  if (elapsedMs >= thresholds.offlineMs) return 'offline';
  if (elapsedMs >= thresholds.degradedMs) return 'degraded';
  return 'online';
}

function pickLatestIso(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

interface StateMachineDeps {
  readonly db: DbHandle;
  readonly now?: () => Date;
  readonly thresholds?: StateThresholds;
}

/**
 * DeviceStateMachine：封装 heartbeat / data / evaluate 的状态推进。
 *
 * 不持有 emitter：调用方（编排层 / runtime）负责把状态变更广播出去。
 */
export class DeviceStateMachine {
  private readonly db: DbHandle;
  private readonly now: () => Date;
  private readonly thresholds: StateThresholds;

  constructor(deps: StateMachineDeps) {
    this.db = deps.db;
    this.now = deps.now ?? (() => new Date());
    this.thresholds = deps.thresholds ?? DEFAULT_THRESHOLDS;
  }

  /** 上报一次心跳；更新 last_heartbeat_at 并推进 status。 */
  onHeartbeat(asset_id: string): DeviceStateRow {
    const nowIso = this.now().toISOString();
    const existing = this.read(asset_id);
    const nextStatus = evaluateStatus(
      {
        status: existing?.status ?? 'starting',
        last_heartbeat_at: nowIso,
        last_data_at: existing?.last_data_at ?? null,
      },
      this.now(),
      this.thresholds,
    );
    this.upsert(asset_id, nextStatus, nowIso, existing?.last_data_at ?? null);
    return this.readOrThrow(asset_id);
  }

  /** 上报一次数据事件；更新 last_data_at 并推进 status。 */
  onData(asset_id: string): DeviceStateRow {
    const nowIso = this.now().toISOString();
    const existing = this.read(asset_id);
    const nextStatus = evaluateStatus(
      {
        status: existing?.status ?? 'starting',
        last_heartbeat_at: existing?.last_heartbeat_at ?? null,
        last_data_at: nowIso,
      },
      this.now(),
      this.thresholds,
    );
    this.upsert(asset_id, nextStatus, existing?.last_heartbeat_at ?? null, nowIso);
    return this.readOrThrow(asset_id);
  }

  /**
   * 评估当前状态（不写入）：返回基于 last_heartbeat/last_data_at 计算的 status。
   * 用于定时扫描（心跳缺失 → degraded/offline）。
   */
  evaluate(asset_id: string): DeviceStatus {
    const row = this.read(asset_id);
    if (!row) return 'starting';
    return evaluateStatus(row, this.now(), this.thresholds);
  }

  /**
   * 评估并持久化：用于 heartbeat 任务定时 tick。
   *
   * 行为：
   *   1) 读取当前行（不存在返回 'starting'，**不写入**）
   *   2) 用 evaluateStatus 计算 nextStatus
   *   3) 若 nextStatus 与当前 status 不同 → 更新 row（保留 last_heartbeat_at /
   *      last_data_at 时间戳）；若相同 → 不写库
   *   4) 返回 { previous, current, changed }
   *
   * 语义要点：
   *   - **不**额外刷新 last_heartbeat_at / last_data_at：本方法只读时间戳，
   *     由 onHeartbeat / onData 写入。
   *   - 心跳缺失 → degraded/offline 是「事件性状态切换」，写入 device_state
   *     后会被 recordHeartbeat / recordDataEvent 重新推回 online。
   */
  evaluateAndPersist(asset_id: string): {
    readonly previous: DeviceStatus;
    readonly current: DeviceStatus;
    readonly changed: boolean;
    readonly row: DeviceStateRow | null;
  } {
    const existing = this.read(asset_id);
    if (!existing) {
      return { previous: 'starting', current: 'starting', changed: false, row: null };
    }
    const previous = existing.status;
    const next = evaluateStatus(existing, this.now(), this.thresholds);
    if (next !== previous) {
      this.upsert(asset_id, next, existing.last_heartbeat_at, existing.last_data_at);
    }
    const updated = this.read(asset_id);
    return { previous, current: next, changed: next !== previous, row: updated };
  }

  /** 主动把状态推到 degraded（外部事件触发，例如 healthcheck 失败）。 */
  markDegraded(asset_id: string): DeviceStateRow {
    const existing = this.read(asset_id);
    this.upsert(
      asset_id,
      'degraded',
      existing?.last_heartbeat_at ?? null,
      existing?.last_data_at ?? null,
    );
    return this.readOrThrow(asset_id);
  }

  /** 读取当前行（不存在返回 null）。 */
  read(asset_id: string): DeviceStateRow | null {
    const stmt = this.db.prepare(
      `SELECT asset_id, status, last_heartbeat_at, last_data_at, updated_at
       FROM device_state WHERE asset_id = ?`,
    );
    const row = stmt.get(asset_id) as
      | {
          asset_id: string;
          status: DeviceStatus;
          last_heartbeat_at: string | null;
          last_data_at: string | null;
          updated_at: string;
        }
      | undefined;
    return row ?? null;
  }

  /** 读取当前行；不存在抛错（用于已存在假设的代码路径）。 */
  readOrThrow(asset_id: string): DeviceStateRow {
    const row = this.read(asset_id);
    if (!row) throw new Error(`device_state row not found: ${asset_id}`);
    return row;
  }

  private upsert(
    asset_id: string,
    status: DeviceStatus,
    lastHeartbeatAt: string | null,
    lastDataAt: string | null,
  ): void {
    const updatedAt = this.now().toISOString();
    this.db
      .prepare(
        `INSERT INTO device_state (asset_id, status, last_heartbeat_at, last_data_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(asset_id) DO UPDATE SET
           status            = excluded.status,
           last_heartbeat_at = COALESCE(excluded.last_heartbeat_at, device_state.last_heartbeat_at),
           last_data_at      = COALESCE(excluded.last_data_at, device_state.last_data_at),
           updated_at        = excluded.updated_at`,
      )
      .run(asset_id, status, lastHeartbeatAt, lastDataAt, updatedAt);
  }
}