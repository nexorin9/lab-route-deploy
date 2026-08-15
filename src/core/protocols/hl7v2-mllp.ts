/**
 * HL7 v2 MLLP 协议探测器。
 *
 * HL7 v2 帧特征（Lower Layer Protocol over TCP）：
 *   - 以 ASCII 字节序列 "MSH" 开头（Message Segement Header）
 *   - 第 4 个字节是字段分隔符（通常为 |）
 *   - 第 5–7 字节是编码字符：^~\&（component/escape/subcomponent delimiter）
 *   - 默认端口：6661（非 TLS）/ 2575（TLS，可选）
 *   - 真实 MLLS 帧外层还有 <VT><>帧头/<FS><CR> 帧尾（0x0b ... 0x1c 0x0d）
 *
 * 探测策略：
 *   - 强信号（confidence=0.95）：样本含 MSH|^~\& 前缀（最多匹配前 8 字节即可）
 *   - 中等信号（confidence=0.7）：endpoint 端口命中 6661/2575 但样本无 MSH 头
 *   - 不命中：端口与样本字节均不符合
 */

import type { DeviceManifest } from '../manifest/schema.js';
import { detected, notDetected, type DetectResult, type ProtocolDetector } from './types.js';

const HL7_DEFAULT_PORTS = [6661, 2575] as const;
const HL7_HEADER_PREFIX = 'MSH|^~\\&';

function toBuffer(input: Buffer | Uint8Array | null | undefined): Buffer {
  if (!input) return Buffer.alloc(0);
  return Buffer.isBuffer(input) ? input : Buffer.from(input);
}

/**
 * 在样本字节流中扫描 MSH|^~\& 前缀。
 * 跳过 MLLS 帧头（0x0b）后开始查找，避免 1 字节偏差即错失。
 */
function hasMshHeader(buf: Buffer): boolean {
  if (buf.length < 8) return false;
  // 跳过可能的 MLLS 起始字节 0x0b（Vertical Tab）
  const start = buf[0] === 0x0b ? 1 : 0;
  if (start + 8 > buf.length) return false;
  const slice = buf.subarray(start, start + 8).toString('ascii');
  return slice === HL7_HEADER_PREFIX;
}

function endpointPortMatches(manifest: DeviceManifest): boolean {
  const p = manifest.endpoint.port;
  return (HL7_DEFAULT_PORTS as readonly number[]).includes(p);
}

/**
 * 构造 HL7 v2 MLLP 协议探测器（priority=10，最优先）。
 */
export function createHl7v2MllpDetector(): ProtocolDetector {
  return {
    name: 'hl7v2-mllp-detector',
    protocol: 'hl7v2-mllp',
    priority: 10,
    detect(manifest, sampleBytes): DetectResult {
      const buf = toBuffer(sampleBytes);
      const hasHeader = hasMshHeader(buf);
      const portMatch = endpointPortMatches(manifest);

      if (hasHeader && portMatch) {
        return detected(0.98, [
          `matched MSH|^~\\& header at offset ${buf[0] === 0x0b ? 1 : 0}`,
          `endpoint port ${manifest.endpoint.port} is HL7 v2 MLLP default`,
        ]);
      }
      if (hasHeader) {
        return detected(0.95, [
          `matched MSH|^~\\& header at offset ${buf[0] === 0x0b ? 1 : 0}`,
        ]);
      }
      if (portMatch) {
        return detected(0.7, [
          `endpoint port ${manifest.endpoint.port} matches HL7 v2 MLLP default`,
          'but MSH header absent in sample bytes',
        ]);
      }
      return notDetected([
        'no MSH|^~\\& header and port not in HL7 v2 MLLP defaults',
      ]);
    },
  };
}