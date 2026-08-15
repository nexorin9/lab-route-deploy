/**
 * LIS 二进制出站适配器 — 占位实现
 *
 * **重要**：本轮（T08）仅交付接口规范占位，未对接任何真实厂商二进制协议。
 * 真实 LIS 厂商二进制协议多为厂商私有（Mindray/Dirui/Abbott 等各有帧格式），
 * 必须先与目标 LIS 厂家签订协议规范文档后再实现具体编解码。
 *
 * 通用接口契约：
 * - 帧格式：4 字节大端 length prefix + payload bytes（length 不含自身）
 * - payload 内部 schema 视为厂商私有，本任务只校验长度一致
 */

import type {
  RoutingAdapter,
  RoutingContext,
  RouteResult,
  AdapterAck,
} from '../../core/pipeline/route.js';
import { RouteError } from '../../core/pipeline/route.js';

export interface LisBinaryOptions {
  /** 厂商标识（仅用于日志/审计） */
  vendor: string;
  /** 目标 host（占位：实际未连接） */
  host?: string;
  /** 目标 port（占位：实际未连接） */
  port?: number;
  /** 本轮是否已对接真实厂商（默认 false） */
  realConnection: false;
}

/** 通用 LIS 二进制帧封装（length-prefixed） */
export function encodeLisFrame(payload: Buffer): Buffer {
  if (payload.length > 0x7fffffff) {
    throw new RangeError('LIS payload exceeds 2GB');
  }
  const header = Buffer.alloc(4);
  header.writeUInt32BE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

/** 解析 length-prefixed LIS 帧头（返回 payload 长度） */
export function readLisFrameHeader(header: Buffer): number {
  if (header.length < 4) {
    throw new RouteError({
      reason: 'invalid_payload',
      message: 'LIS frame header must be at least 4 bytes',
      idempotency_key: '',
      target_system: 'LIS',
      target_adapter: 'lis-binary',
    });
  }
  return header.readUInt32BE(0);
}

export function createLisBinaryAdapter(opts: LisBinaryOptions): RoutingAdapter {
  // 占位：直接抛 not_implemented（说明：本轮非真实对接）
  const notImplementedMessage = `LIS 二进制协议尚未实现厂商 ${opts.vendor} 的真实对接（realConnection=false）。需要先签订协议规范文档后再实现具体编解码。`;

  return {
    kind: 'lis-binary',
    async push(_payload, ctx) {
      // 校验：payload 不能为空
      const buf = typeof _payload === 'string' ? Buffer.from(_payload, 'utf8') : _payload;
      if (buf.length === 0) {
        throw new RouteError({
          reason: 'invalid_payload',
          message: 'LIS payload is empty',
          idempotency_key: ctx.idempotency_key,
          target_system: ctx.target_system,
          target_adapter: 'lis-binary',
        });
      }
      throw new RouteError({
        reason: 'unknown',
        message: notImplementedMessage,
        idempotency_key: ctx.idempotency_key,
        target_system: ctx.target_system,
        target_adapter: 'lis-binary',
      });
    },
    async healthcheck() {
      return {
        ok: false,
        latencyMs: 0,
        error: notImplementedMessage,
      };
    },
  };
}

/** 把空 ack（占位）转成结构化 RouteResult（仅供测试用，不连真实厂商） */
export function makeLisPlaceholderAck(ts = new Date().toISOString()): AdapterAck {
  return {
    status: 'success',
    raw_message: 'lis-binary placeholder ack (no real connection)',
    ts,
  };
}

/** 占位 RouteResult（用于 buffer-queue 测试断言 ack 结构） */
export function makeLisPlaceholderResult(idempotency_key: string): RouteResult {
  return {
    ok: true,
    ack: makeLisPlaceholderAck(),
    control_id: 'placeholder-ctrl-id',
    latency_ms: 0,
    idempotency_key,
    attempts: 1,
  };
}
