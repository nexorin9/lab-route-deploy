/**
 * HL7 v2 MLLP 出站适配器
 *
 * 帧格式：<0x0b>payload<0x1c><0x0d>
 * ACK 解析：ACK|...|MSA|AA|control_id 或 AE/AR
 *
 * 默认端口：6661（明文 MLLP）/ 2575
 */

import net from 'node:net';
import type {
  RoutingAdapter,
  RoutingContext,
  RouteResult,
  AdapterAck,
} from '../../core/pipeline/route.js';
import { RouteError } from '../../core/pipeline/route.js';

export interface HL7V2MllpOptions {
  host: string;
  port: number;
  /** 建连超时 ms（默认 5000） */
  connectTimeoutMs?: number;
  /** ACK 超时 ms（默认 10000） */
  ackTimeoutMs?: number;
  /** 是否在 payload 缺失 MSH 头时自动补一帧（默认 true） */
  autoWrapMsh?: boolean;
}

/** HL7 v2 MLLP 帧起始/结束字节 */
export const MLLP_START = 0x0b;
export const MLLP_END_FIRST = 0x1c;
export const MLLP_END_SECOND = 0x0d;

/** 提取 control_id（MSH-10），没找到返回 undefined */
export function extractControlId(payload: Buffer | string): string | undefined {
  const text = typeof payload === 'string' ? payload : payload.toString('utf8');
  const segments = text.split(/\r\n|\r|\n/).filter(Boolean);
  for (const seg of segments) {
    if (!seg.startsWith('MSH')) continue;
    // MSH-1 = field separator (e.g. '|')
    // MSH-2 = encoding chars
    // ...
    // MSH-10 = message control id
    const fields = seg.split('|');
    // 注意：MSH 后第一段是字段分隔符（自身），fields[0]='MSH', fields[1]=field_separator(原本是 '|' 但 split 后空了), fields[2]=encoding_chars ...
    // 重新按字符解析：从第 4 个字符开始每遇到 '|' 切分
    const msh = seg;
    const mshFields: string[] = [];
    let buf = '';
    for (let i = 0; i < msh.length; i++) {
      if (msh[i] === '|') {
        mshFields.push(buf);
        buf = '';
      } else {
        buf += msh[i];
      }
    }
    mshFields.push(buf);
    // mshFields[0]='MSH'，mshFields[1]=encoding chars，mshFields[2]=sending app，mshFields[3]=sending facility，
    // mshFields[4]=receiving app，mshFields[5]=receiving facility，mshFields[6]=ts，mshFields[7]=security，
    // mshFields[8]=message type，mshFields[9]=control id
    void fields;
    if (mshFields.length >= 10) return mshFields[9];
    return undefined;
  }
  return undefined;
}

/** 构造 MLLP 帧 */
export function wrapMllpFrame(payload: Buffer | string): Buffer {
  const body = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
  const out = Buffer.alloc(body.length + 3);
  out[0] = MLLP_START;
  body.copy(out, 1);
  out[body.length + 1] = MLLP_END_FIRST;
  out[body.length + 2] = MLLP_END_SECOND;
  return out;
}

/** 解析 ACK 帧（返回 ack_code + control_id + raw_message） */
export function parseAckFrame(frame: Buffer): AdapterAck {
  // 剥 MLLP 帧头尾
  let body = frame;
  if (frame.length >= 3 && frame[0] === MLLP_START) {
    // 找 0x1c 0x0d 终止
    for (let i = 1; i < frame.length - 1; i++) {
      if (frame[i] === MLLP_END_FIRST && frame[i + 1] === MLLP_END_SECOND) {
        body = frame.subarray(1, i);
        break;
      }
    }
  }
  const text = body.toString('utf8');
  // HL7 segment separator 可以是 \r 或 \r\n
  const segments = text.split(/\r\n|\r|\n/).filter(Boolean);
  // ACK 段以 MSA 结尾
  for (const seg of segments) {
    if (!seg.startsWith('MSA')) continue;
    const fields = seg.split('|');
    // MSA-1 = ack code (AA/AE/AR)，MSA-3 = text message
    const code = fields[1] ?? '';
    const message = fields[3] ?? '';
    return {
      status: code === 'AA' ? 'AA' : code === 'AE' ? 'AE' : code === 'AR' ? 'AR' : 'error',
      raw_message: text.length > 1024 ? text.slice(0, 1024) : text,
      error_code: code === 'AA' ? undefined : code,
      error_message: code === 'AA' ? undefined : message,
      ts: new Date().toISOString(),
    };
  }
  // 没有 MSA 段视为协议错误
  return {
    status: 'error',
    raw_message: text.length > 1024 ? text.slice(0, 1024) : text,
    error_code: 'NO_MSA',
    error_message: 'No MSA segment in ACK',
    ts: new Date().toISOString(),
  };
}

/** 校验 payload 至少包含 MSH|^~\& 头（防止误发非 HL7 数据） */
function assertMsshHeader(payload: Buffer): void {
  const head = payload.subarray(0, Math.min(payload.length, 8)).toString('utf8');
  if (!head.startsWith('MSH|^~\\&')) {
    throw new RouteError({
      reason: 'invalid_payload',
      message: 'HL7 v2 payload must start with MSH|^~\\&',
      idempotency_key: '',
      target_system: 'HIS',
      target_adapter: 'hl7v2-mllp',
    });
  }
}

export function createHL7V2MllpAdapter(opts: HL7V2MllpOptions): RoutingAdapter {
  const connectTimeout = opts.connectTimeoutMs ?? 5000;
  const ackTimeout = opts.ackTimeoutMs ?? 10000;

  async function sendOnce(payload: Buffer, ctx: RoutingContext): Promise<RouteResult> {
    const startedAt = Date.now();
    assertMsshHeader(payload);
    const controlId = extractControlId(payload);
    const frame = wrapMllpFrame(payload);

    return new Promise<RouteResult>((resolve, reject) => {
      const socket = new net.Socket();
      let settled = false;
      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        fn();
      };

      const connectTimer = setTimeout(() => {
        settle(() =>
          reject(
            new RouteError({
              reason: 'timeout',
              message: `MLLP connect timeout after ${connectTimeout}ms`,
              idempotency_key: ctx.idempotency_key,
              target_system: ctx.target_system,
              target_adapter: 'hl7v2-mllp',
            }),
          ),
        );
      }, connectTimeout);

      const ackTimer = setTimeout(() => {
        settle(() =>
          reject(
            new RouteError({
              reason: 'timeout',
              message: `MLLP ACK timeout after ${ackTimeout}ms`,
              idempotency_key: ctx.idempotency_key,
              target_system: ctx.target_system,
              target_adapter: 'hl7v2-mllp',
            }),
          ),
        );
      }, connectTimeout + ackTimeout);

      socket.once('error', (err) => {
        clearTimeout(connectTimer);
        clearTimeout(ackTimer);
        settle(() =>
          reject(
            new RouteError({
              reason: 'connection_refused',
              message: err.message,
              idempotency_key: ctx.idempotency_key,
              target_system: ctx.target_system,
              target_adapter: 'hl7v2-mllp',
              cause: err,
            }),
          ),
        );
      });

      socket.connect(opts.port, opts.host, () => {
        clearTimeout(connectTimer);
        socket.write(frame);
      });

      const chunks: Buffer[] = [];
      socket.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });

      socket.on('close', () => {
        clearTimeout(ackTimer);
        const total = Buffer.concat(chunks);
        if (total.length === 0) {
          settle(() =>
            reject(
              new RouteError({
                reason: 'connection_refused',
                message: 'Connection closed without ACK',
                idempotency_key: ctx.idempotency_key,
                target_system: ctx.target_system,
                target_adapter: 'hl7v2-mllp',
              }),
            ),
          );
          return;
        }
        const ack = parseAckFrame(total);
        const latency = Date.now() - startedAt;
        if (ack.status === 'AA') {
          settle(() =>
            resolve({
              ok: true,
              ack,
              control_id: controlId,
              latency_ms: latency,
              idempotency_key: ctx.idempotency_key,
              attempts: 1,
            }),
          );
        } else {
          settle(() =>
            reject(
              new RouteError({
                reason: 'protocol_error',
                message: `ACK status=${ack.status}: ${ack.error_message ?? 'unknown'}`,
                idempotency_key: ctx.idempotency_key,
                target_system: ctx.target_system,
                target_adapter: 'hl7v2-mllp',
                ack,
              }),
            ),
          );
        }
      });
    });
  }

  return {
    kind: 'hl7v2-mllp',
    async push(payload, ctx) {
      const buf = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
      const result = await sendOnce(buf, ctx);
      return result;
    },
    async healthcheck(timeoutMs) {
      const t = Date.now();
      const to = timeoutMs ?? connectTimeout;
      try {
        await new Promise<void>((resolve, reject) => {
          const socket = new net.Socket();
          const timer = setTimeout(() => {
            socket.destroy();
            reject(new Error('connect timeout'));
          }, to);
          socket.once('error', (err) => {
            clearTimeout(timer);
            reject(err);
          });
          socket.connect(opts.port, opts.host, () => {
            clearTimeout(timer);
            socket.destroy();
            resolve();
          });
        });
        return { ok: true, latencyMs: Date.now() - t };
      } catch (err) {
        return {
          ok: false,
          latencyMs: Date.now() - t,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };
}
