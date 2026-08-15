/**
 * MQTT 协议探测器。
 *
 * MQTT 控制报文特征（v3.1.1 / v5.0 共享）：
 *   - 固定头首字节高 4 位 = packet type
 *     CONNECT = 1（0x10），CONNACK = 2（0x20），PUBLISH = 3（0x30），SUBSCRIBE = 8（0x80）
 *   - 低 4 位为 flags（DUP / QoS / RETAIN）
 *   - 后续字节为「剩余长度」变长编码（1–4 字节，LSB 7 bits + 续位 bit 7）
 *   - 默认端口：1883（非 TLS）/ 8883（TLS）
 *
 * 探测策略：
 *   - 强信号（0.95）：样本首字节高 4 位 ∈ {1,2,3,4,5,6,7,8,9,10,11,12,13,14}
 *     且剩余长度合法（≤4 字节 + 续位 bit 不超过 4）
 *   - 中等信号（0.7）：endpoint 端口命中 1883/8883
 */

import type { DeviceManifest } from '../manifest/schema.js';
import { detected, notDetected, type DetectResult, type ProtocolDetector } from './types.js';

const MQTT_DEFAULT_PORTS = [1883, 8883] as const;
const MQTT_PACKET_TYPES = new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
const MQTT_CONNECT_TYPE = 1;

/**
 * 校验 MQTT 「剩余长度」变长编码。
 * 1–4 字节，每字节低 7 位为长度片段，最高位（continuation bit）为 1 表示还有后续字节。
 * 整体不能 > 268,435,455（4 字节最大）。
 */
function parseRemainingLength(buf: Buffer, startIdx: number): number | null {
  let multiplier = 1;
  let value = 0;
  let idx = startIdx;
  let loops = 0;
  while (loops < 4 && idx < buf.length) {
    const byte = buf[idx];
    value += (byte & 0x7f) * multiplier;
    if ((byte & 0x80) === 0) {
      return value;
    }
    multiplier *= 128;
    idx += 1;
    loops += 1;
  }
  // 剩余长度编码非法（>4 字节）
  return null;
}

function toBuffer(input: Buffer | Uint8Array | null | undefined): Buffer {
  if (!input) return Buffer.alloc(0);
  return Buffer.isBuffer(input) ? input : Buffer.from(input);
}

function hasMqttFixedHeader(buf: Buffer): { matched: boolean; packetType: number | null; confidence: number } {
  if (buf.length < 2) return { matched: false, packetType: null, confidence: 0 };
  const first = buf[0];
  const type = (first >> 4) & 0x0f;
  const flags = first & 0x0f;
  if (!MQTT_PACKET_TYPES.has(type)) {
    return { matched: false, packetType: null, confidence: 0 };
  }
  // CONNECT 报文 flags 必须为 0（reserved）
  if (type === MQTT_CONNECT_TYPE && flags !== 0) {
    return { matched: false, packetType: null, confidence: 0 };
  }
  // PUBLISH 报文 flags DUP/QoS/RETAIN 至少 QoS ∈ {0,1,2}
  if (type === 3 && (flags & 0x06) === 0x06) {
    return { matched: false, packetType: null, confidence: 0 };
  }
  const remaining = parseRemainingLength(buf, 1);
  if (remaining === null) {
    return { matched: false, packetType: null, confidence: 0 };
  }
  // CONNECT 包剩余长度至少要能装下 protocol name + level + flags + keepalive + clientId
  // protocol name length (2) + 'MQTT'(4) + level(1) + flags(1) + keepalive(2) + clientId length(2) >= 12
  if (type === MQTT_CONNECT_TYPE && remaining < 12) {
    return { matched: false, packetType: null, confidence: 0 };
  }
  // 剩余长度不能超过 buf 剩余字节数（避免「宣称很长但样本太短」误判）
  if (1 + Math.ceil(Math.log2(remaining + 1) / 7) + remaining > buf.length) {
    // 放宽容差：剩余字节数允许 +20%（应对变长编码）
    const declaredTotal = 1 + (buf[1] & 0x7f ? 1 : 0) + remaining;
    if (declaredTotal > buf.length + 20) {
      return { matched: false, packetType: null, confidence: 0 };
    }
  }
  return { matched: true, packetType: type, confidence: 0.95 };
}

function endpointPortMatches(manifest: DeviceManifest): boolean {
  const p = manifest.endpoint.port;
  return (MQTT_DEFAULT_PORTS as readonly number[]).includes(p);
}

/**
 * 构造 MQTT 协议探测器（priority=10）。
 */
export function createMqttDetector(): ProtocolDetector {
  return {
    name: 'mqtt-detector',
    protocol: 'mqtt',
    priority: 10,
    detect(manifest, sampleBytes): DetectResult {
      const buf = toBuffer(sampleBytes);
      const header = hasMqttFixedHeader(buf);
      const portMatch = endpointPortMatches(manifest);

      if (header.matched && portMatch) {
        return detected(0.97, [
          `matched MQTT fixed header (packet type=${header.packetType})`,
          `endpoint port ${manifest.endpoint.port} matches MQTT default`,
        ]);
      }
      if (header.matched) {
        return detected(0.93, [
          `matched MQTT fixed header (packet type=${header.packetType})`,
          `endpoint port ${manifest.endpoint.port} not in MQTT defaults`,
        ]);
      }
      if (portMatch) {
        return detected(0.7, [
          `endpoint port ${manifest.endpoint.port} matches MQTT default`,
          'but no valid MQTT fixed header in sample bytes',
        ]);
      }
      return notDetected([
        'no MQTT fixed header and port not in MQTT defaults',
      ]);
    },
  };
}