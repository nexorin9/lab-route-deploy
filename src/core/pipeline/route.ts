/**
 * RoutingAdapter 抽象与工厂
 *
 * 定义出站路由的统一接口：把一条 payload 推到目标系统（HIS/LIS/EMR 等）。
 * 适配器实现只需要关心协议层（HL7/FHIR/LIS 二进制），重试/缓冲/幂等都交给
 * 上层的 BufferQueue + Ledger 处理。
 */

import type { TargetSystem, TargetAdapterKind } from '../manifest/schema.js';

/** 路由上下文：每次 push 都附带 */
export interface RoutingContext {
  /** 幂等键：同一 idempotency_key 重发不重复执行（去重） */
  idempotency_key: string;
  /** 来自设备声明的 asset_id */
  asset_id: string;
  /** 目标系统（HIS/LIS/EMR...） */
  target_system: TargetSystem;
  /** 出站适配器类型 */
  target_adapter: TargetAdapterKind;
  /** 关联的 snapshot hash（用于审计追溯） */
  snapshot_hash?: string;
  /** 可选追踪 ID */
  trace_id?: string;
  /** 超时毫秒 */
  timeoutMs?: number;
}

/** 协议层 ACK 解析结果（结构化，不暴露二进制帧） */
export interface AdapterAck {
  /** 接受 / 拒绝 / 部分接受 */
  status: 'AA' | 'AE' | 'AR' | 'success' | 'partial' | 'error';
  /** 协议/系统返回的原始报文（截断到 1024 字节） */
  raw_message?: string;
  /** 错误码（HL7 MSA-1 / FHIR OperationOutcome 等） */
  error_code?: string;
  /** 错误信息 */
  error_message?: string;
  /** 协议层时间戳 */
  ts: string;
}

/** 协议层 ACK 元数据（用于路由层/审计层记录） */
export interface RouteResult {
  ok: boolean;
  ack?: AdapterAck;
  /** 协议返回的 message control id（HL7 MSH-10） */
  control_id?: string;
  /** 协议层耗时（ms） */
  latency_ms?: number;
  /** 幂等键（与 context 同，便于链式追踪） */
  idempotency_key: string;
  /** 重试次数（不含首次成功） */
  attempts: number;
}

/** 路由失败：失败原因分类（便于 BufferQueue 决定是否入死信） */
export type RouteFailureReason =
  | 'timeout'
  | 'connection_refused'
  | 'protocol_error'  // ACK=AE/AR 或 HTTP 非 2xx
  | 'invalid_payload' // 入参字段缺失
  | 'unknown';

/** 路由失败异常 */
export class RouteError extends Error {
  readonly reason: RouteFailureReason;
  readonly idempotency_key: string;
  readonly target_system: TargetSystem;
  readonly target_adapter: TargetAdapterKind;
  override readonly cause?: unknown;
  readonly ack?: AdapterAck;

  constructor(args: {
    reason: RouteFailureReason;
    message: string;
    idempotency_key: string;
    target_system: TargetSystem;
    target_adapter: TargetAdapterKind;
    ack?: AdapterAck;
    cause?: unknown;
  }) {
    super(args.message);
    this.name = 'RouteError';
    this.reason = args.reason;
    this.idempotency_key = args.idempotency_key;
    this.target_system = args.target_system;
    this.target_adapter = args.target_adapter;
    this.ack = args.ack;
    this.cause = args.cause;
  }
}

/** RoutingAdapter 接口：所有出站适配器必须实现 */
export interface RoutingAdapter {
  readonly kind: TargetAdapterKind;
  /** 把 payload 推到目标系统，成功返回 RouteResult，失败抛 RouteError */
  push(payload: Buffer | string, ctx: RoutingContext): Promise<RouteResult>;
  /** 健康探测（不抛错，返回可达性 + 耗时） */
  healthcheck(timeoutMs?: number): Promise<{ ok: boolean; latencyMs: number; error?: string }>;
}

/**
 * 工厂：对已有 adapter 实例加一层封装（统一错误归类、超时控制）。
 * 真正的协议实现在 src/adapters/outbound/*。
 */
export function createRoutingAdapter(adapter: RoutingAdapter): RoutingAdapter {
  return {
    kind: adapter.kind,
    async push(payload, ctx) {
      try {
        return await adapter.push(payload, ctx);
      } catch (err) {
        // 已经分类过的 RouteError 直接抛出
        if (err instanceof RouteError) throw err;
        // 其它异常归类为 unknown
        throw new RouteError({
          reason: classifyError(err),
          message: err instanceof Error ? err.message : String(err),
          idempotency_key: ctx.idempotency_key,
          target_system: ctx.target_system,
          target_adapter: ctx.target_adapter,
          cause: err,
        });
      }
    },
    async healthcheck(timeoutMs) {
      try {
        return await adapter.healthcheck(timeoutMs);
      } catch (err) {
        return {
          ok: false,
          latencyMs: 0,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };
}

/** 把未知错误归类为 RouteFailureReason */
export function classifyError(err: unknown): RouteFailureReason {
  const obj = err as { code?: string; message?: string } | null | undefined;
  const code = obj?.code;
  const rawMessage =
    err instanceof Error
      ? err.message
      : obj?.message !== undefined
      ? obj.message
      : String(err ?? '');
  const message = rawMessage.toLowerCase();
  if (code === 'ETIMEDOUT' || code === 'ABORT_ERR' || message.includes('timeout')) {
    return 'timeout';
  }
  if (
    code === 'ECONNREFUSED' ||
    code === 'ENOTFOUND' ||
    code === 'ECONNRESET' ||
    message.includes('econnrefused')
  ) {
    return 'connection_refused';
  }
  if (message.includes('invalid') || message.includes('payload')) {
    return 'invalid_payload';
  }
  return 'unknown';
}

/** 校验 idempotency_key 格式（非空、长度限制） */
export function assertValidIdempotencyKey(key: unknown): asserts key is string {
  if (typeof key !== 'string' || key.length === 0) {
    throw new RouteError({
      reason: 'invalid_payload',
      message: 'idempotency_key must be a non-empty string',
      idempotency_key: '',
      target_system: 'HIS',
      target_adapter: 'hl7v2-mllp',
    });
  }
  if (key.length > 128) {
    throw new RouteError({
      reason: 'invalid_payload',
      message: 'idempotency_key length exceeds 128',
      idempotency_key: key,
      target_system: 'HIS',
      target_adapter: 'hl7v2-mllp',
    });
  }
}
