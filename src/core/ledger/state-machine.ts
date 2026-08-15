/**
 * ledger/state-machine.ts：设备状态机的显式转换表与纯函数。
 *
 * 设计动机：
 *   - state.ts 的 DeviceStateMachine 封装了 DB I/O；本模块提供**纯逻辑**版本
 *     的状态转换，便于单元测试与跨模块复用。
 *   - 转换表（TRANSITIONS）是「合法转换」的可读清单，校验函数
 *     `assertValidTransition` 防止实现层把状态机跑飞。
 *
 * 状态机规则（与 T22 heartbeat / src/runtime/types.ts EdgeRuntimeStatus 一致）：
 *   starting  ──heartbeat / data──▶ online
 *   online    ──heartbeat / data──▶ online（自环）
 *   online    ──last_event 缺失 ≥ degradedMs──▶ degraded
 *   degraded  ──heartbeat / data──▶ online（回流）
 *   degraded  ──last_event 缺失 ≥ offlineMs──▶ offline
 *   offline   ──heartbeat / data──▶ online（回流）
 *   offline   ──heartbeat / data──▶ starting（T25 之外的语义保留）
 *
 * 责任链位置：
 *   - 上游：被 src/runtime/heartbeat.ts 周期 tick 调用
 *   - 下游：被 DeviceStateMachine.evaluateAndPersist 复用
 */

import {
  DEFAULT_THRESHOLDS,
  evaluateStatus,
  type DeviceStateRow,
  type DeviceStatus,
  type StateThresholds,
} from './state.js';

export { DEFAULT_THRESHOLDS, evaluateStatus };
export type { DeviceStatus, DeviceStateRow, StateThresholds };

/** 状态机事件类型（heartbeat 任务、编排层、UI 都会触发）。 */
export type DeviceEventKind =
  | 'heartbeat'
  | 'data'
  | 'timeout_degraded'
  | 'timeout_offline'
  | 'manual_degraded';

/**
 * 显式状态转换表（current × event → next）。
 *
 * - 心跳 / 数据事件：从任何状态都可回流 online（除 starting 之外仍合法，
 *   用于第一次上报把设备从 starting 推到 online）
 * - 缺时事件（timeout_*）：只能在当前状态已经是同方向或更差方向时推
 *   进一步；例如 online → degraded 是单向的，degraded → online 必须靠
 *   heartbeat / data 反向回流
 * - manual_degraded：把任意状态强制推到 degraded（外部事件触发，
 *   例如 healthcheck 失败）
 *
 * 该表是**说明性**而非执行性；DeviceStateMachine / heartbeat 任务实际走
 * `evaluateStatus`（基于时间戳计算），避免「时间穿越」bug。本表供：
 *   - 单元测试断言合法转换
 *   - 文档/审计（哪些转换是被允许的）
 *   - `assertValidTransition` 在 recordHeartbeat / onData 等路径做断言
 */
export const TRANSITIONS: Readonly<
  Record<DeviceStatus, Readonly<Record<DeviceEventKind, DeviceStatus>>>
> = Object.freeze({
  starting: Object.freeze({
    heartbeat: 'online',
    data: 'online',
    timeout_degraded: 'degraded',
    timeout_offline: 'offline',
    manual_degraded: 'degraded',
  }),
  online: Object.freeze({
    heartbeat: 'online',
    data: 'online',
    timeout_degraded: 'degraded',
    timeout_offline: 'offline',
    manual_degraded: 'degraded',
  }),
  degraded: Object.freeze({
    heartbeat: 'online',
    data: 'online',
    timeout_degraded: 'degraded',
    timeout_offline: 'offline',
    manual_degraded: 'degraded',
  }),
  offline: Object.freeze({
    heartbeat: 'online',
    data: 'online',
    timeout_degraded: 'degraded',
    timeout_offline: 'offline',
    manual_degraded: 'degraded',
  }),
});

/** 非法状态转换错误（用于 assertValidTransition 失败时）。 */
export class InvalidStateTransitionError extends Error {
  override readonly name = 'InvalidStateTransitionError';
  constructor(
    public readonly from: DeviceStatus,
    public readonly event: DeviceEventKind,
    public readonly to: DeviceStatus,
  ) {
    super(`invalid transition: ${from} --[${event}]--> ${to}`);
  }
}

/**
 * 断言 (from, event) → to 在 TRANSITIONS 表里。
 *
 * 用法（测试 / 调试 / 文档）：
 *   assertValidTransition('online', 'timeout_degraded', 'degraded');  // OK
 *   assertValidTransition('starting', 'heartbeat', 'offline');        // throws
 */
export function assertValidTransition(
  from: DeviceStatus,
  event: DeviceEventKind,
  to: DeviceStatus,
): void {
  const expected = TRANSITIONS[from][event];
  if (expected !== to) {
    throw new InvalidStateTransitionError(from, event, to);
  }
}

/**
 * 纯函数：基于「上次事件时间 + 当前时间 + 阈值」计算下一状态。
 *
 * 与 state.ts.evaluateStatus 的关系：
 *   - evaluateStatus 接收 (row, now, thresholds)
 *   - 本函数包装 evaluateStatus 但要求传入「当前状态 + 上次事件」，让调用方
 *     不必构造完整 DeviceStateRow
 */
export function resolveNextStatus(
  current: DeviceStatus,
  lastHeartbeatAt: string | null,
  lastDataAt: string | null,
  now: Date,
  thresholds: StateThresholds = DEFAULT_THRESHOLDS,
): DeviceStatus {
  return evaluateStatus(
    {
      status: current,
      last_heartbeat_at: lastHeartbeatAt,
      last_data_at: lastDataAt,
    },
    now,
    thresholds,
  );
}

/**
 * 纯函数：判断给定时长下应该触发哪个 timeout_* 事件。
 * 用于 heartbeat.ts 把「时间窗口」映射到具体的事件枚举。
 *
 * - elapsed < degradedMs    → null（不触发缺时事件）
 * - degradedMs ≤ elapsed < offlineMs → 'timeout_degraded'
 * - elapsed ≥ offlineMs     → 'timeout_offline'
 */
export function classifyTimeout(
  elapsedMs: number,
  thresholds: StateThresholds = DEFAULT_THRESHOLDS,
): 'timeout_degraded' | 'timeout_offline' | null {
  if (elapsedMs < 0) return 'timeout_degraded';
  if (elapsedMs >= thresholds.offlineMs) return 'timeout_offline';
  if (elapsedMs >= thresholds.degradedMs) return 'timeout_degraded';
  return null;
}

/**
 * 状态机自检（单元测试用）：枚举所有转换确保不漏。
 */
export function listAllTransitions(): ReadonlyArray<{
  from: DeviceStatus;
  event: DeviceEventKind;
  to: DeviceStatus;
}> {
  const out: Array<{ from: DeviceStatus; event: DeviceEventKind; to: DeviceStatus }> = [];
  for (const from of Object.keys(TRANSITIONS) as DeviceStatus[]) {
    for (const event of Object.keys(TRANSITIONS[from]) as DeviceEventKind[]) {
      out.push({ from, event, to: TRANSITIONS[from][event] });
    }
  }
  return Object.freeze(out);
}