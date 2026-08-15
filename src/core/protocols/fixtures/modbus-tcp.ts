/**
 * Modbus TCP 样本生成器（ReadHoldingRegisters 请求）。
 *
 * 报文结构（与 parser 期待对齐）：
 *   <MBAP Header (7B)>
 *     - Transaction Identifier  (2B, big-endian)
 *     - Protocol Identifier     (2B, big-endian) = 0x0000
 *     - Length                  (2B, big-endian) = 1 + PDU 字节数
 *     - Unit Identifier         (1B)
 *   <PDU>
 *     - Function Code           (1B) = 0x03 ReadHoldingRegisters
 *     - Starting Address        (2B, big-endian)
 *     - Quantity of Registers   (2B, big-endian)
 *
 * 变体：
 *   - normal          完整 ReadHoldingRegisters 请求
 *   - truncated       MBAP 头完整 + function code 但 data 截断（PDU < 4B）
 *   - checksum-error  length 字段被故意改写为明显越界（> 253）触发 parser 校验失败
 */

import {
  createRng,
  deriveSubSeed,
  type NormalSample,
} from './generator.js';

const MODBUS_PROTOCOL_ID = 0x0000;
const FC_READ_HOLDING_REGISTERS = 0x03;

function produceModbusTcp(assetId: string, seed: number): NormalSample {
  const rng = createRng(seed);

  // 派生字段（基于 seed，不暴露真实寄存器值）
  const transactionId = (assetId
    .split('')
    .reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, seed) + (Math.floor(rng() * 1000))) & 0xffff;
  const unitId = 1 + (Math.floor(rng() * 5) % 10); // 1..10
  const startingAddress = Math.floor(rng() * 100);
  const quantity = 1 + (Math.floor(rng() * 10) % 10); // 1..10

  // PDU: function code (1B) + startingAddress (2B) + quantity (2B)
  const pdu = Buffer.alloc(5);
  pdu[0] = FC_READ_HOLDING_REGISTERS;
  pdu.writeUInt16BE(startingAddress, 1);
  pdu.writeUInt16BE(quantity, 3);

  // length = unitId(1B) + PDU(5B) = 6
  const length = 1 + pdu.length;

  // MBAP 头
  const mbap = Buffer.alloc(7);
  mbap.writeUInt16BE(transactionId, 0);
  mbap.writeUInt16BE(MODBUS_PROTOCOL_ID, 2);
  mbap.writeUInt16BE(length, 4);
  mbap[6] = unitId;

  const normal = Buffer.concat([mbap, pdu]);

  // truncated：MBAP 头完整 + function code，但只 1B starting address（缺 quantity）
  const truncated = Buffer.concat([
    mbap,
    Buffer.from([FC_READ_HOLDING_REGISTERS, 0x00, 0x01]),
  ]);

  // checksum-error：length 字段故意改写为 254（> 253 上限），parser 抛 header_malformed
  const badMbap = Buffer.from(mbap);
  badMbap.writeUInt16BE(254, 4);
  const checksumError = Buffer.concat([badMbap, pdu]);

  return {
    protocol: 'modbus-tcp',
    normal,
    truncated,
    checksumError,
  };
}

export function createModbusTcpSample(
  assetId: string,
  seed: number,
): NormalSample {
  return produceModbusTcp(assetId, seed);
}
