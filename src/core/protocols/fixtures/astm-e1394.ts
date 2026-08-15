/**
 * ASTM E1394 / E1381 样本生成器。
 *
 * 帧结构（与 parser 期待对齐）：
 *   <STX><frameType><record1><CR><record2><CR>...<ETX><checksum><CR>
 *
 * 帧类型：H（Header）/ P（Patient）/ O（Order）/ R（Result）/ L（Last）。
 * 记录字段分隔符：'|'。
 *
 * 变体：
 *   - normal          完整 frame + 合法 XOR checksum
 *   - truncated       截断到只保留 Header record，无 ETX（parser 进 warnings）
 *   - checksum-error  checksum 字节被故意改写（parser 校验失败但仍可解析字段）
 */

import {
  anonymizedPatientId,
  createRng,
  deriveSubSeed,
  rngAscii,
  type NormalSample,
} from './generator.js';

const STX = 0x02;
const ETX = 0x03;
const CR = 0x0d;

/** 计算 checksum：从 STX 之后第一个字节到 ETX 字节本身的 XOR（2 字符大写 hex）。 */
function computeChecksum(payload: Buffer): string {
  let xor = 0;
  for (let i = 0; i < payload.length; i++) xor ^= payload[i] ?? 0;
  return xor.toString(16).toUpperCase().padStart(2, '0');
}

/** 根据 spec 生成一条 record（type + 字段数组）。 */
function buildRecord(recType: string, fields: string[]): string {
  return [recType, ...fields].join('|');
}

/**
 * 派生 ASTM Date（YYYYMMDD）与 Time（HHMMSS）。
 * 不取真实时间，保证 reproducibility。
 */
function deriveDates(seed: number): { date: string; time: string } {
  const rng = createRng(seed);
  const year = 2020 + (Math.floor(rng() * 5));
  const month = Math.floor(rng() * 12) + 1;
  const day = Math.floor(rng() * 28) + 1;
  const hour = Math.floor(rng() * 24);
  const min = Math.floor(rng() * 60);
  const sec = Math.floor(rng() * 60);
  const p = (n: number) => String(n).padStart(2, '0');
  return {
    date: `${year}${p(month)}${p(day)}`,
    time: `${p(hour)}${p(min)}${p(sec)}`,
  };
}

function produceAstm(assetId: string, seed: number): NormalSample {
  const rng = createRng(seed);
  const rng2 = createRng(deriveSubSeed(seed, 'astm.uniform'));

  // 脱敏字段
  const patientId = anonymizedPatientId(assetId, deriveSubSeed(seed, 'astm.patientId'));
  const sampleId = anonymizedPatientId(assetId, deriveSubSeed(seed, 'astm.sampleId'));
  const testId = anonymizedPatientId(assetId, deriveSubSeed(seed, 'astm.testId'));
  const orderId = anonymizedPatientId(assetId, deriveSubSeed(seed, 'astm.orderId'));
  const resultCode = anonymizedPatientId(assetId, deriveSubSeed(seed, 'astm.resultCode'));
  const { date, time } = deriveDates(deriveSubSeed(seed, 'astm.date'));

  // Header record: H|\^&|||LIS-Host^1.0|||
  const headerRec = buildRecord('H', ['\\^&', '', '', 'LIS-Host^1.0', '', '']);
  // Patient record: P|1|<patientId>|||<name placeholder>||<dob>|<sex>
  const patientRec = buildRecord('P', ['1', patientId, '', '', 'PATIENT', '', '19700101', 'M']);
  // Order record: O|1|<sampleId>||^^^CBC||||||||
  const orderRec = buildRecord('O', ['1', sampleId, '', `^^^${testId}`, '', '', '', '', '', '']);
  // Result record: R|1|^^^GLU^Result|Glucose|100|mg/dL||||F
  const resultValue = String(60 + Math.floor(rng() * 200));
  const resultRec = buildRecord('R', ['1', `^^^${resultCode}^Result`, 'Glucose', resultValue, 'mg/dL', '', '', '', '', '', 'F']);
  // Comment record: C|1|Normal range 70-110
  const commentRec = buildRecord('C', ['1', `Note ${rngAscii(rng2, 4)}`]);
  // Last record: L|1|N
  const lastRec = buildRecord('L', ['1', 'N']);

  const records = [headerRec, patientRec, orderRec, resultRec, commentRec, lastRec];
  const recordsBody = records.join('\r');

  // frame = STX + frameType='H' + 记录 + ETX + checksum + CR
  // checksum 覆盖范围：从 STX 之后第一个字节（frameType）到 ETX 字节本身。
  const framePayloadForChecksum = Buffer.concat([
    Buffer.from('H', 'utf8'),
    Buffer.from(recordsBody, 'utf8'),
    Buffer.from([ETX]),
  ]);
  const checksum = computeChecksum(framePayloadForChecksum);

  const normal = Buffer.concat([
    Buffer.from([STX]),
    framePayloadForChecksum,
    Buffer.from(checksum, 'utf8'),
    Buffer.from([CR]),
  ]);

  // truncated：只有 STX + frameType + 第一条记录（无 ETX，无 checksum）
  const truncated = Buffer.concat([
    Buffer.from([STX]),
    Buffer.from('H', 'utf8'),
    Buffer.from(headerRec, 'utf8'),
  ]);

  // checksum-error：故意把 checksum 写成 00（与 computed 不一致）
  const checksumError = Buffer.concat([
    Buffer.from([STX]),
    framePayloadForChecksum,
    Buffer.from('00', 'utf8'),
    Buffer.from([CR]),
  ]);

  return {
    protocol: 'astm-e1394',
    normal,
    truncated,
    checksumError,
  };
}

export function createAstmE1394Sample(
  assetId: string,
  seed: number,
): NormalSample {
  return produceAstm(assetId, seed);
}
