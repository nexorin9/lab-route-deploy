/**
 * 设备事件（DeviceEvent）：编排层在 detect / build / run / route / rollback /
 * sample_ack 各个阶段产出，供 ledger、设备台账、Dashboard 订阅。
 *
 * 设计动机：
 *   - 编排层不直接耦合 ledger 的实现细节（T10 ledger 才会有 SQLite）。
 *   - 本任务只交付事件类型 + 内存版 emitter；ledger 层（T10）会换成 SQLite-backed
 *     实现，但接口不变。
 *   - EventType 枚举保持稳定，便于 Dashboard / CLI / 审计做 switch 路由。
 */

import type { ProtocolKind, TargetSystem, TargetAdapterKind } from '../manifest/schema.js';

/**
 * 设备事件类型。
 *
 * 阶段产出事件：
 *   - detected    协议被识别（conf ≥ 0.5）
 *   - built       边缘容器配置已生成（含 snapshot_hash）
 *   - online      运行时状态推到 online
 *   - data        设备送出一条业务数据（由运行时 recordDataEvent 上报）
 *   - sample_ack  样本数据已成功推到目标系统并收到 ACK
 *   - rollback    回滚到上一稳定版本（由 T23 投入）
 *   - error       任意阶段失败（编排层统一抛出 PipelineStageError 时同步 emit）
 */
export type DeviceEventType =
  | 'detected'
  | 'built'
  | 'online'
  | 'data'
  | 'sample_ack'
  | 'rollback'
  | 'error';

/**
 * 设备事件结构（统一字段，便于订阅者按类型过滤但保留全字段）。
 */
export interface DeviceEvent {
  /** 事件类型 */
  readonly type: DeviceEventType;
  /** ISO 8601 UTC 时间戳 */
  readonly ts: string;
  /** 设备资产号 */
  readonly asset_id: string;
  /** 关联的 snapshot hash（detected 可以为空——未走到 freeze 阶段） */
  readonly snapshot_hash?: string;
  /** 协议（detected / online / data / sample_ack 必有） */
  readonly protocol?: ProtocolKind;
  /** 目标系统（data / sample_ack 必有） */
  readonly target_system?: TargetSystem;
  /** 出站适配器（data / sample_ack / rollback 必有） */
  readonly target_adapter?: TargetAdapterKind;
  /** 阶段标签（detected / built / online / data / sample_ack / rollback / error） */
  readonly stage: 'detect' | 'build' | 'run' | 'route' | 'audit' | 'orchestrate';
  /** 人类可读消息 */
  readonly message: string;
  /** 协议探测置信度（detected 事件携带） */
  readonly confidence?: number;
  /** 错误信息（error 事件携带） */
  readonly error?: {
    /** 错误名（Error.name） */
    readonly name: string;
    /** 错误信息 */
    readonly message: string;
    /** 失败阶段（与 PipelineStage 对齐） */
    readonly stage?: 'detect' | 'build' | 'run' | 'route' | 'audit';
  };
  /** 附加结构化字段（idempotency_key / control_id / latency_ms 等） */
  readonly fields?: Readonly<Record<string, unknown>>;
}

/**
 * 设备事件发射器（DeviceEventEmitter）。
 *
 * 编排层调用 emit() 推送事件；订阅者（ledger / Dashboard）通过 list() 拉取
 * 或通过回调订阅（onEvent）实时接收。
 *
 * T10 会用 SQLite-backed 实现替换本接口；T09 仅交付 in-memory 版。
 */
export interface DeviceEventEmitter {
  /** 发送一条事件。 */
  emit(event: Omit<DeviceEvent, 'ts'> & { ts?: string }): void;
  /** 拉取所有事件（只读快照）。 */
  list(): readonly DeviceEvent[];
  /** 按类型过滤。 */
  byType(type: DeviceEventType): readonly DeviceEvent[];
  /** 订阅：注册回调，返回 unregister 闭包。 */
  onEvent(listener: (event: DeviceEvent) => void): () => void;
}

/**
 * 内存版 device event emitter（便于测试 + 编排层临时缓冲）。
 */
export function createInMemoryEventEmitter(opts?: { now?: () => Date }): DeviceEventEmitter {
  const now = opts?.now ?? (() => new Date());
  const events: DeviceEvent[] = [];
  const listeners = new Set<(event: DeviceEvent) => void>();

  function emit(input: Omit<DeviceEvent, 'ts'> & { ts?: string }): void {
    const event: DeviceEvent = Object.freeze({
      ...input,
      ts: input.ts ?? now().toISOString(),
    });
    events.push(event);
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        // 订阅者抛错不影响其他订阅者；编排层不参与订阅错误处理。
      }
    }
  }

  function list(): readonly DeviceEvent[] {
    return Object.freeze([...events]);
  }

  function byType(type: DeviceEventType): readonly DeviceEvent[] {
    return Object.freeze(events.filter((e) => e.type === type));
  }

  function onEvent(listener: (event: DeviceEvent) => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  return { emit, list, byType, onEvent };
}

/**
 * 静默 emitter：吞掉所有事件（用于不关心事件的 hot path / migration 脚本）。
 */
export function createNullEventEmitter(): DeviceEventEmitter {
  return {
    emit: () => {
      /* swallow */
    },
    list: () => Object.freeze([]),
    byType: () => Object.freeze([]),
    onEvent: () => () => {
      /* swallow */
    },
  };
}
