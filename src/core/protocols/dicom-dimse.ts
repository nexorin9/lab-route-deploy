/**
 * DICOM DIMSE 协议探测器。
 *
 * DICOM 文件 / 网络协议特征：
 *   - 网络层（DIMSE over TCP）默认端口 11112
 *   - 传输语法协商后，dataset 前 128 字节为 preamble（任意），紧接 magic 'DICM'
 *   - 后续为元信息（文件元信息版本 + 传输语法 UID 等）
 *
 * 探测策略：
 *   - 强信号（0.95）：样本在第 128 字节偏移起找到 'DICM'（4 字节 ASCII）
 *   - 中等信号（0.7）：仅 endpoint 端口命中 11112/104/11112（注意：DIMSE 默认 11112，
 *     部分厂家用 104 兼容老版本）
 *   - 若样本极短（< 132 字节），即使 endpoint 端口命中，也只给中等信号
 */

import type { DeviceManifest } from '../manifest/schema.js';
import { detected, notDetected, type DetectResult, type ProtocolDetector } from './types.js';

const DICOM_DEFAULT_PORTS = [11112, 104] as const;
const DICOM_MAGIC = 'DICM';
const DICOM_PREAMBLE_LENGTH = 128;

function toBuffer(input: Buffer | Uint8Array | null | undefined): Buffer {
  if (!input) return Buffer.alloc(0);
  return Buffer.isBuffer(input) ? input : Buffer.from(input);
}

/**
 * 检查样本是否包含 DICOM preamble + 'DICM' magic。
 * 要求样本长度 >= 128 + 4 = 132 字节。
 */
function hasDicomMagic(buf: Buffer): boolean {
  if (buf.length < DICOM_PREAMBLE_LENGTH + 4) return false;
  // 标准 preamble 后紧接 'DICM'
  const magic = buf.subarray(DICOM_PREAMBLE_LENGTH, DICOM_PREAMBLE_LENGTH + 4).toString('ascii');
  return magic === DICOM_MAGIC;
}

function endpointPortMatches(manifest: DeviceManifest): boolean {
  const p = manifest.endpoint.port;
  return (DICOM_DEFAULT_PORTS as readonly number[]).includes(p);
}

/**
 * 构造 DICOM DIMSE 协议探测器（priority=10，最优先）。
 */
export function createDicomDimseDetector(): ProtocolDetector {
  return {
    name: 'dicom-dimse-detector',
    protocol: 'dicom-dimse',
    priority: 10,
    detect(manifest, sampleBytes): DetectResult {
      const buf = toBuffer(sampleBytes);
      const hasMagic = hasDicomMagic(buf);
      const portMatch = endpointPortMatches(manifest);

      if (hasMagic && portMatch) {
        return detected(0.97, [
          `matched DICOM preamble (128 bytes) + 'DICM' magic at offset 128`,
          `endpoint port ${manifest.endpoint.port} matches DICOM default`,
        ]);
      }
      if (hasMagic) {
        return detected(0.94, [
          `matched 'DICM' magic at offset 128`,
          `endpoint port ${manifest.endpoint.port} not in DICOM defaults`,
        ]);
      }
      if (portMatch) {
        return detected(0.7, [
          `endpoint port ${manifest.endpoint.port} matches DICOM default`,
          'but no DICOM preamble + DICM magic in sample bytes',
        ]);
      }
      return notDetected([
        'no DICOM DICM magic and port not in DICOM defaults',
      ]);
    },
  };
}