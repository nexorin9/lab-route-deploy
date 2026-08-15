/**
 * ASTM E1394 协议探测器。
 *
 * ASTM E1394 / E1381（Clinical Instrument Interface）帧特征：
 *   - 帧以 <STX> + 帧号字节 开头（STX = 0x02）
 *     帧号字节通常为大写字母 'H'（Header 帧）或 'L'（Last 帧），或 'P'（Patient）
 *   - 中间字段以 <CR> 终止（0x0d）
 *   - 帧尾为 <ETX> + 校验和字节 + <CR>（0x03 + checksum + 0x0d）
 *   - 默认端口：5000（多数 LIS 仪器使用此端口）
 *
 * 探测策略：
 *   - 强信号（0.95）：样本首字节 = 0x02，第二字节 ∈ {'H','L','P','C','R','O','Q'}
 *   - 中等信号（0.7）：仅 endpoint 端口命中 5000
 */

import type { DeviceManifest } from '../manifest/schema.js';
import { detected, notDetected, type DetectResult, type ProtocolDetector } from './types.js';

const ASTM_DEFAULT_PORTS = [5000] as const;
const ASTM_FRAME_TYPES = new Set(['H', 'L', 'P', 'C', 'R', 'O', 'Q']);

function toBuffer(input: Buffer | Uint8Array | null | undefined): Buffer {
  if (!input) return Buffer.alloc(0);
  return Buffer.isBuffer(input) ? input : Buffer.from(input);
}

/**
 * ASTM 帧首字节 = STX (0x02)，第二字节为帧类型字母。
 */
function hasAstmFrameHead(buf: Buffer): boolean {
  if (buf.length < 2) return false;
  if (buf[0] !== 0x02) return false;
  const frameType = String.fromCharCode(buf[1]);
  return ASTM_FRAME_TYPES.has(frameType);
}

function endpointPortMatches(manifest: DeviceManifest): boolean {
  const p = manifest.endpoint.port;
  return (ASTM_DEFAULT_PORTS as readonly number[]).includes(p);
}

/**
 * 构造 ASTM E1394 协议探测器（priority=20）。
 */
export function createAstmE1394Detector(): ProtocolDetector {
  return {
    name: 'astm-e1394-detector',
    protocol: 'astm-e1394',
    priority: 20,
    detect(manifest, sampleBytes): DetectResult {
      const buf = toBuffer(sampleBytes);
      const hasFrame = hasAstmFrameHead(buf);
      const portMatch = endpointPortMatches(manifest);

      if (hasFrame && portMatch) {
        return detected(0.97, [
          `matched ASTM STX (0x02) + frame-type byte '${String.fromCharCode(buf[1])}'`,
          `endpoint port ${manifest.endpoint.port} matches ASTM E1394 default`,
        ]);
      }
      if (hasFrame) {
        return detected(0.93, [
          `matched ASTM STX (0x02) + frame-type byte '${String.fromCharCode(buf[1])}'`,
        ]);
      }
      if (portMatch) {
        return detected(0.7, [
          `endpoint port ${manifest.endpoint.port} matches ASTM E1394 default`,
          'but no STX frame header in sample bytes',
        ]);
      }
      return notDetected([
        'no ASTM STX frame head and port not in ASTM defaults',
      ]);
    },
  };
}