/**
 * ledger/aggregate.ts：设备台账 + 部署 + 错误事件的聚合查询。
 *
 * 设计动机：
 *   - Dashboard 概览页需要「总数 / 各状态计数 / 最近异常」三类聚合数据，
 *     频繁拉取但每次只读少量行；走 SQLite 聚合查询而非 JS 端 reduce 更高效。
 *   - 聚合层与具体表 schema 解耦：本模块只读 deployment_audit / device_state，
 *     不持有写入语义；T25 audit-query 已交付 listEvents，本模块复用 + 加聚合。
 *
 * 责任链位置：
 *   - 上游：device_state 表（心跳 / 数据流写入）+ deployment_audit 表（编排层写入）
 *   - 下游：Dashboard 概览 / 设备科导出给飞检 / 值班巡检
 *
 * 输出契约（不变性）：
 *   - 所有返回对象 / 数组都是 Object.freeze 冻结只读快照，调用方不得 mutate。
 *   - getRecentErrors(0) 必须返回 []（与 SQL LIMIT 0 一致）。
 */

import type { DbHandle } from './db.js';
import type { DeviceStatus } from './state.js';
import type { ProtocolKind } from '../manifest/schema.js';

/** 设备摘要：设备总数 + 按状态分组的计数 + 最近错误事件。 */
export interface DeviceSummary {
  readonly total: number;
  readonly online: number;
  readonly degraded: number;
  readonly offline: number;
  readonly starting: number;
  /** 最近 10 条错误事件（按 ts DESC 排序；不含 raw payload，仅 metadata）。 */
  readonly lastErrors: readonly DeviceErrorEvent[];
}

/** 设备错误事件（聚合层简化字段；不含 raw payload / extra_json）。 */
export interface DeviceErrorEvent {
  readonly id: number;
  readonly asset_id: string;
  readonly snapshot_hash: string;
  readonly action: string;
  readonly status: string;
  readonly ts: string;
  /** 错误摘要（从 extra_json.error.message 抽取；缺失时为空字符串）。 */
  readonly error: string;
}

/** 按协议分组的部署计数。 */
export type DeploymentProtocolCounts = Readonly<Record<string, number>>;

/** 设备摘要中 lastErrors 的默认上限（避免一次返回过多）。 */
export const DEFAULT_LAST_ERRORS_LIMIT = 10;

/**
 * 提取 extra_json 中的 protocol 字段。
 *
 * 历史 deployment_audit 行可能把编排层 emit 的 DeviceEvent 数组放在 extra_json.events
 * （T09 / T15 golden e2e 路径）；也可能只存 control_id / idempotency_key 等非事件字段。
 * 本函数在两种格式上做防御性提取：
 *   - 顶层 protocol 字段（如果存）
 *   - events[].protocol（DeviceEvent 数组中的第一条带 protocol 的事件）
 *
 * 任意一步失败（JSON parse 失败 / 字段不存在）均返回 null，调用方据此归入 'unknown' 桶。
 */
function extractProtocolFromExtra(extraJson: string | null): ProtocolKind | null {
  if (!extraJson) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(extraJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const obj = parsed as Record<string, unknown>;
  // 1) 顶层 protocol
  if (typeof obj.protocol === 'string') {
    return obj.protocol as ProtocolKind;
  }
  // 2) events 数组中第一条带 protocol 的事件
  if (Array.isArray(obj.events)) {
    for (const ev of obj.events) {
      if (ev && typeof ev === 'object' && typeof (ev as Record<string, unknown>).protocol === 'string') {
        return ((ev as Record<string, unknown>).protocol) as ProtocolKind;
      }
    }
  }
  return null;
}

/** 提取 extra_json 中的 error.message 字段；缺失/解析失败返回空字符串。 */
function extractErrorFromExtra(extraJson: string | null): string {
  if (!extraJson) return '';
  let parsed: unknown;
  try {
    parsed = JSON.parse(extraJson);
  } catch {
    return '';
  }
  if (!parsed || typeof parsed !== 'object') return '';
  const obj = parsed as Record<string, unknown>;
  if (obj.error && typeof obj.error === 'object') {
    const errObj = obj.error as Record<string, unknown>;
    if (typeof errObj.message === 'string') return errObj.message;
  }
  return '';
}

interface AggregateDeps {
  readonly db: DbHandle;
}

/**
 * LedgerAggregator：设备台账 / 错误事件 / 部署协议的聚合查询。
 *
 * 用法：
 *   const agg = new LedgerAggregator({ db });
 *   const summary = agg.getDeviceSummary();
 *   const recent = agg.getRecentErrors(5);
 *   const counts = agg.getDeploymentsByProtocol();
 */
export class LedgerAggregator {
  private readonly db: DbHandle;

  constructor(deps: AggregateDeps) {
    this.db = deps.db;
  }

  /**
   * 设备摘要：总数 + 各状态计数 + 最近 10 条错误事件。
   *
   * 实现：
   *   - total + 各状态计数：单条 SQL COUNT(*) FILTER WHERE status=...
   *     （SQLite 3.30+ 支持 FILTER；如不可用退化为 GROUP BY 聚合）
   *   - lastErrors：复用 listEvents({ status:'error', limit:10 })
   */
  getDeviceSummary(): DeviceSummary {
    const rows = this.db
      .prepare(
        `SELECT status, COUNT(*) AS cnt
         FROM device_state
         GROUP BY status`,
      )
      .all() as Array<{ status: DeviceStatus; cnt: number }>;
    let total = 0;
    let online = 0;
    let degraded = 0;
    let offline = 0;
    let starting = 0;
    for (const r of rows) {
      total += r.cnt;
      switch (r.status) {
        case 'online':
          online = r.cnt;
          break;
        case 'degraded':
          degraded = r.cnt;
          break;
        case 'offline':
          offline = r.cnt;
          break;
        case 'starting':
          starting = r.cnt;
          break;
      }
    }
    const lastErrors = this.getRecentErrors(DEFAULT_LAST_ERRORS_LIMIT);
    return Object.freeze({ total, online, degraded, offline, starting, lastErrors });
  }

  /**
   * 最近 N 条错误事件，按 ts DESC + id DESC 排序。
   *
   * 边界：
   *   - limit <= 0 → 返回 []（与 SQL LIMIT 0 / LIMIT -1 一致）
   *   - 无错误事件 → 返回 []
   *   - limit > 实际错误数 → 返回全部
   *
   * 错误事件判定：deployment_audit.status = 'error'（编排层失败路径写入；
   * 包括 'error' action 与 'sample_ack' status='error' 等所有 error 行）。
   */
  getRecentErrors(limit: number): readonly DeviceErrorEvent[] {
    if (!Number.isFinite(limit) || limit <= 0) return Object.freeze([]);
    const rows = this.db
      .prepare(
        `SELECT id, asset_id, snapshot_hash, action, status, ts, extra_json
         FROM deployment_audit
         WHERE status = 'error'
         ORDER BY ts DESC, id DESC
         LIMIT ?`,
      )
      .all(limit) as Array<{
        id: number;
        asset_id: string;
        snapshot_hash: string;
        action: string;
        status: string;
        ts: string;
        extra_json: string | null;
      }>;
    const events: DeviceErrorEvent[] = rows.map((r) =>
      Object.freeze({
        id: r.id,
        asset_id: r.asset_id,
        snapshot_hash: r.snapshot_hash,
        action: r.action,
        status: r.status,
        ts: r.ts,
        error: extractErrorFromExtra(r.extra_json),
      }),
    );
    return Object.freeze(events);
  }

  /**
   * 按协议分组的部署计数（仅统计 action='deploy' AND status='ok' 的成功部署）。
   *
   * 返回 Record<protocol, count>；protocol 缺失或解析失败的归入 'unknown' 桶。
   * 结果按 count DESC 排序 + Object.freeze。
   */
  getDeploymentsByProtocol(): DeploymentProtocolCounts {
    const rows = this.db
      .prepare(
        `SELECT extra_json
         FROM deployment_audit
         WHERE action = 'deploy' AND status = 'ok'`,
      )
      .all() as Array<{ extra_json: string | null }>;
    const counts: Record<string, number> = {};
    for (const r of rows) {
      const protocol = extractProtocolFromExtra(r.extra_json) ?? 'unknown';
      counts[protocol] = (counts[protocol] ?? 0) + 1;
    }
    // 按 count DESC 排序
    const sortedEntries = Object.entries(counts).sort((a, b) => b[1] - a[1]);
    const sorted: Record<string, number> = {};
    for (const [k, v] of sortedEntries) {
      sorted[k] = v;
    }
    return Object.freeze(sorted);
  }
}
