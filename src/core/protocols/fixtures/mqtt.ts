/**
 * MQTT 3.1.1 样本生成器（CONNECT 报文）。
 *
 * 报文结构：
 *   <Fixed Header: 1B type+flags | 1B remainingLength | ...>
 *   <Variable Header: protocolName(2B len + UTF-8) | protocolLevel(1B) | connectFlags(1B) | keepAlive(2B)>
 *   <Payload: clientId(2B len + UTF-8)>
 *
 * 变体：
 *   - normal          完整 CONNECT 包含 clientId
 *   - truncated       保留 fixed header（type+length）+ 部分 protocolName（clientId 缺失）
 *   - checksum-error  remainingLength 字段与其余字节实际长度不一致（parser 进 warnings）
 */

import {
  anonymizedToken,
  createRng,
  deriveSubSeed,
  type NormalSample,
} from './generator.js';

const MQTT_PACKET_TYPE_CONNECT = 0x10;
const MQTT_PROTOCOL_NAME = 'MQTT';
const MQTT_PROTOCOL_LEVEL = 4; // MQTT 3.1.1

/** 写 MQTT 字符串（2B 大端长度 + UTF-8 字节）。 */
function writeMqttString(buf: number[], value: string): void {
  const utf8 = Buffer.from(value, 'utf8');
  buf.push((utf8.length >> 8) & 0xff, utf8.length & 0xff);
  for (const b of utf8) buf.push(b);
}

/** 把 byte[] 累加限制长度的 remaining length 编码（MQTT 变长编码：每字节 7 位 + 续位）。 */
function encodeRemainingLength(value: number): number[] {
  const out: number[] = [];
  let x = value;
  do {
    let digit = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) digit |= 0x80;
    out.push(digit);
  } while (x > 0);
  return out;
}

function produceMqtt(assetId: string, seed: number): NormalSample {
  const rng = createRng(seed);

  // 派生字段
  const clientId = `lab-${anonymizedToken(assetId, 'mqtt', deriveSubSeed(seed, 'mqtt.clientId'))}`;
  const keepAliveSec = 30 + (Math.floor(rng() * 60) % 90); // 30..120

  // 1. 构造 payload（不含 fixed header）
  const variableAndPayload: number[] = [];
  writeMqttString(variableAndPayload, MQTT_PROTOCOL_NAME);
  variableAndPayload.push(MQTT_PROTOCOL_LEVEL);
  // connect flags: clean session = 1, will flag = 0, will qos = 0, will retain = 0, password = 0, username = 0
  const connectFlags = 0x02;
  variableAndPayload.push(connectFlags);
  // keepAlive (2B big-endian)
  variableAndPayload.push((keepAliveSec >> 8) & 0xff, keepAliveSec & 0xff);
  // payload: clientId
  writeMqttString(variableAndPayload, clientId);

  const payloadBuf = Buffer.from(variableAndPayload);

  // 2. 完整报头（type + flags + remainingLength + payload）
  const remainingLength = encodeRemainingLength(payloadBuf.length);
  const normal = Buffer.concat([
    Buffer.from([MQTT_PACKET_TYPE_CONNECT]),
    Buffer.from(remainingLength),
    payloadBuf,
  ]);

  // 3. truncated：保留 fixed header + 部分 protocolName（截断到只有前 4 字节）
  // 截断点：protocolName 字符串只写 2 字节长度 + 1 字节 'M'（clientId 完全缺失）
  const truncatedPartial: number[] = [];
  truncatedPartial.push((MQTT_PROTOCOL_NAME.length >> 8) & 0xff);
  truncatedPartial.push(MQTT_PROTOCOL_NAME.length & 0xff);
  truncatedPartial.push('M'.charCodeAt(0));
  const truncated = Buffer.concat([
    Buffer.from([MQTT_PACKET_TYPE_CONNECT]),
    Buffer.from(encodeRemainingLength(payloadBuf.length)),
    Buffer.from(truncatedPartial),
  ]);

  // 4. checksum-error：remainingLength 字段被故意改写为比实际 payload 长度大 1
  // parser 仍能识别 packetType，但因 remaining length 与实际长度不符进 warnings
  const wrongRemainingLength = encodeRemainingLength(payloadBuf.length + 1);
  const checksumError = Buffer.concat([
    Buffer.from([MQTT_PACKET_TYPE_CONNECT]),
    Buffer.from(wrongRemainingLength),
    payloadBuf,
  ]);

  return {
    protocol: 'mqtt',
    normal,
    truncated,
    checksumError,
  };
}

export function createMqttSample(
  assetId: string,
  seed: number,
): NormalSample {
  return produceMqtt(assetId, seed);
}
