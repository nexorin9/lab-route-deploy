/**
 * HL7 v2 样本生成器。
 *
 * 产出符合 HL7 v2.5 语法 + 解析器抽字段期待的字节流：
 *   MSH|^~\&|sendingApp|sendingFacility|receivingApp|receivingFacility|datetime||
 *       messageType^triggerEvent|controlId|processingId|versionId
 *   PID|||anonymizedPatientId|||...|<CR>
 *   OBR|||...<CR>
 *   OBX|||...<CR>
 *
 * 变体：
 *   - normal          完整 MSH + PID + OBR + OBX
 *   - truncated       只保留 MSH 头 + 部分 PID；触发 parser warnings
 *   - checksum-error  MSH.10 messageControlId 故意写坏（虽然 HL7 v2 不强制
 *                     controlId 校验，但解析器会把 controlId 抽出与原 manifest
 *                     不一致，模拟「重放或传输错误」）
 */

import {
  anonymizedPatientId,
  createRng,
  deriveSubSeed,
  rngAscii,
  rngInt,
  type NormalSample,
} from './generator.js';

const HL7_DEFAULT_MESSAGE_TYPE = 'ORU^R01';
const HL7_VERSION = '2.5';
const HL7_FIELD_SEP = '|';
const HL7_ENCODING = '^~\\&';

/**
 * 派生 datetime 字段（YYYYMMDDHHMMSS 形态，固定 main seed 派生）。
 * 不取真实时间，保证 reproducibility。
 */
function deriveDateTime(seed: number): string {
  const rng = createRng(seed);
  const year = 2020 + rngInt(rng, 0, 4); // 2020..2024
  const month = rngInt(rng, 1, 12).toString().padStart(2, '0');
  const day = rngInt(rng, 1, 28).toString().padStart(2, '0');
  const hour = rngInt(rng, 0, 23).toString().padStart(2, '0');
  const min = rngInt(rng, 0, 59).toString().padStart(2, '0');
  const sec = rngInt(rng, 0, 59).toString().padStart(2, '0');
  return `${year}${month}${day}${hour}${min}${sec}`;
}

/**
 * 用 {seed, assetId} 派生 controlId（保持「asset 语义 + 不暴露真实 ID」）。
 */
function deriveControlId(seed: number, assetId: string): string {
  const rng = createRng(deriveSubSeed(seed, 'hl7v2.controlId'));
  const suffix = rngAscii(rng, 6);
  return `MSG${suffix}`;
}

/**
 * 生成 HL7 v2 完整 ORU 消息（normal variant）。
 * 字段顺序与 src/core/protocols/parsers/hl7v2.ts 期待的字段顺序一致。
 */
function produceHl7v2(assetId: string, seed: number): NormalSample {
  const rng = createRng(seed);

  // 脱敏字段
  const patientId = anonymizedPatientId(assetId, deriveSubSeed(seed, 'hl7v2.pidNonce'));
  const datetime = deriveDateTime(deriveSubSeed(seed, 'hl7v2.datetime'));
  const controlId = deriveControlId(seed, assetId);
  const orderId = anonymizedPatientId(assetId, deriveSubSeed(seed, 'hl7v2.orderId'));
  const obrFiller = anonymizedPatientId(assetId, deriveSubSeed(seed, 'hl7v2.obrFiller'));
  const obxValue = rngInt(rng, 1, 999);

  // HL7 v2: MSH-1 即字段分隔符本身（'|'），所以数组第一项是 'MSH'、第二项
  // 直接是 MSH-2（encoding chars），不再单独写 '|'——join 之后得到的字符串
  // 形如 "MSH|^~\&|IMMUNO|VAL|EMR|HIS|datetime||ORU^R01|controlId|P|2.5"。
  // 拆分后 fields[1]=encoding chars, fields[2]=sending app, ..., fields[9]=controlId.
  const msh = [
    'MSH',
    HL7_ENCODING,
    'IMMUNO',
    'VAL',
    'EMR',
    'HIS',
    datetime,
    '',
    HL7_DEFAULT_MESSAGE_TYPE,
    controlId,
    'P',
    HL7_VERSION,
  ].join(HL7_FIELD_SEP);

  const pid = [
    'PID',
    '1',
    '',
    patientId,
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
  ].join(HL7_FIELD_SEP);

  const obr = ['OBR', '1', orderId, '', 'CBC^Complete Blood Count', '', obrFiller].join(HL7_FIELD_SEP);

  const obx = ['OBX', '1', 'NM', 'WBC^White Blood Cell Count', '', String(obxValue), '10*3/uL', 'N'].join(
    HL7_FIELD_SEP,
  );

  const body = [msh, pid, obr, obx].join('\r') + '\r';

  const normal = Buffer.from(body, 'utf8');

  // truncated：MSH 头只有 8 字段（< 12 触发 parser 的 'MSH segment has ... fields' warning），
  // 同时缺少 PID/OBR/OBX 段；也保留 PID 段但只含段名 + 1 字段（截断）。
  const truncatedMsH = [
    'MSH',
    HL7_ENCODING,
    'IMMUNO',
    'VAL',
    'EMR',
    'HIS',
    datetime,
  ].join(HL7_FIELD_SEP);
  const truncatedBody = `${truncatedMsH}\rPID|1\r`;
  const truncated = Buffer.from(truncatedBody, 'utf8');

  // checksum-error：MSH-10 controlId 字段被故意改写为不一致（模拟重放篡改）
  const tampered = msh.replace(controlId, controlId + 'X');
  const checksumError = Buffer.from(`${tampered}\r${pid}\r${obr}\r${obx}\r`, 'utf8');

  return {
    protocol: 'hl7v2-mllp',
    normal,
    truncated,
    checksumError,
  };
}

export function createHl7v2Sample(
  assetId: string,
  seed: number,
): NormalSample {
  return produceHl7v2(assetId, seed);
}
