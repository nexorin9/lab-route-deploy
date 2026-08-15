/**
 * Fixtures 桶（barrel）—— 所有 5 协议样本生成器的对外接口。
 *
 * 严格遵守：
 *   - 同一 (assetId, seed, variant) 输出**完全相同的字节**；
 *   - 永不输出真实姓名 / 身份证 / 手机号；
 *   - 输出 patientId / clientId / topic / SOPInstanceUID 等基于
 *     SHA-256(assetId + nonce) 派生。
 */

export {
  anonymizedPatientId,
  anonymizedToken,
  createRng,
  createSampleGenerator,
  deriveSubSeed,
  rngAscii,
  rngChar,
  rngInt,
  type GeneratorOptions,
  type NormalSample,
  type SampleGenerator,
  type SampleVariant,
} from './generator.js';

export { createHl7v2Sample } from './hl7v2.js';
export { createAstmE1394Sample } from './astm-e1394.js';
export { createDicomDimseSample } from './dicom-dimse.js';
export { createMqttSample } from './mqtt.js';
export { createModbusTcpSample } from './modbus-tcp.js';

import type { ProtocolKind } from '../../manifest/schema.js';
import type { NormalSample } from './generator.js';

import { createHl7v2Sample } from './hl7v2.js';
import { createAstmE1394Sample } from './astm-e1394.js';
import { createDicomDimseSample } from './dicom-dimse.js';
import { createMqttSample } from './mqtt.js';
import { createModbusTcpSample } from './modbus-tcp.js';

/**
 * 协议 → 样本生成器映射（T19 + 后续 T20 协议探测-解析端到端测试使用）。
 * 任何新协议在此处补一行即可。
 */
export const SAMPLE_GENERATORS: Record<
  ProtocolKind,
  (assetId: string, seed: number) => NormalSample
> = {
  'hl7v2-mllp': createHl7v2Sample,
  'astm-e1394': createAstmE1394Sample,
  'dicom-dimse': createDicomDimseSample,
  mqtt: createMqttSample,
  'modbus-tcp': createModbusTcpSample,
};

/**
 * 三态统一接口：依据 variant 选 normal/truncated/checksum-error。
 */
export function sampleFor(
  protocol: ProtocolKind,
  assetId: string,
  seed: number,
  variant: 'normal' | 'truncated' | 'checksum-error',
): Buffer {
  const triple = SAMPLE_GENERATORS[protocol](assetId, seed);
  if (variant === 'normal') return triple.normal;
  if (variant === 'truncated') return triple.truncated;
  return triple.checksumError;
}
