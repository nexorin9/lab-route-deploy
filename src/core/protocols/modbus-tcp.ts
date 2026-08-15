/**
 * Modbus TCP 协议探测器。
 *
 * Modbus TCP MBAP (Modbus Application Protocol) 头特征：
 *   - Transaction Identifier (2 bytes, big-endian)
 *   - Protocol Identifier = 0x0000 (2 bytes, big-endian, must be 0 for Modbus)
 *   - Length (2 bytes, big-endian) = Unit Identifier (1 byte) + PDU 字节数
 *   - Unit Identifier (1 byte, 1–247 有效；255 为广播)
 *   - PDU: Function Code (1 byte) + Data
 *   - 默认端口：502
 *
 * 探测策略：
 *   - 强信号（0.95）：样本 ≥ 8 字节，protocol identifier = 0x0000，
 *     length 字段合理（1–253），unit id ∈ [0,255]（含 255 广播），function code ∈ [1,127]（合法）或 [128,255]（异常响应）
 *   - 中等信号（0.7）：仅 endpoint 端口命中 502
 */

import type { DeviceManifest } from '../manifest/schema.js';
import { detected, notDetected, type DetectResult, type ProtocolDetector } from './types.js';

const MODBUS_DEFAULT_PORTS = [502] as const;

function toBuffer(input: Buffer | Uint8Array | null | undefined): Buffer {
  if (!input) return Buffer.alloc(0);
  return Buffer.isBuffer(input) ? input : Buffer.from(input);
}

function hasModbusMbapHeader(buf: Buffer): { matched: boolean; hints: string[] } {
  const hints: string[] = [];
  if (buf.length < 8) {
    return { matched: false, hints: ['sample shorter than MBAP header (8 bytes)'] };
  }
  // Protocol Identifier 必须为 0x0000（Modbus 标准）
  const protocolId = buf.readUInt16BE(2);
  if (protocolId !== 0x0000) {
    hints.push(`protocol identifier = 0x${protocolId.toString(16).padStart(4, '0')} (expected 0x0000)`);
    return { matched: false, hints };
  }
  // Length 字段 = 后续字节数（unit id + PDU）
  const length = buf.readUInt16BE(4);
  if (length < 1 || length > 253) {
    hints.push(`MBAP length = ${length} (expected 1..253)`);
    return { matched: false, hints };
  }
  // Unit Identifier：0–255（含 255 广播；0 保留但偶有设备使用）
  const unitId = buf[6];
  if (unitId > 0xff) {
    hints.push(`unit id = ${unitId} invalid`);
    return { matched: false, hints };
  }
  // Function Code：1–127 合法公共码；128–255 异常响应
  const fc = buf[7];
  if (fc === 0) {
    hints.push('function code = 0 (reserved/invalid)');
    return { matched: false, hints };
  }
  hints.push(
    `MBAP: txn=0x${buf.readUInt16BE(0).toString(16)}, protocol=0, length=${length}, unitId=${unitId}, fc=${fc}`,
  );
  return { matched: true, hints };
}

function endpointPortMatches(manifest: DeviceManifest): boolean {
  const p = manifest.endpoint.port;
  return (MODBUS_DEFAULT_PORTS as readonly number[]).includes(p);
}

/**
 * 构造 Modbus TCP 协议探测器（priority=10）。
 */
export function createModbusTcpDetector(): ProtocolDetector {
  return {
    name: 'modbus-tcp-detector',
    protocol: 'modbus-tcp',
    priority: 10,
    detect(manifest, sampleBytes): DetectResult {
      const buf = toBuffer(sampleBytes);
      const mbap = hasModbusMbapHeader(buf);
      const portMatch = endpointPortMatches(manifest);

      if (mbap.matched && portMatch) {
        return detected(0.97, [
          ...mbap.hints,
          `endpoint port ${manifest.endpoint.port} matches Modbus TCP default`,
        ]);
      }
      if (mbap.matched) {
        return detected(0.93, mbap.hints);
      }
      if (portMatch) {
        return detected(0.7, [
          `endpoint port ${manifest.endpoint.port} matches Modbus TCP default`,
          'but no valid MBAP header in sample bytes',
        ]);
      }
      return notDetected([
        ...mbap.hints,
        'and port not in Modbus TCP defaults',
      ]);
    },
  };
}