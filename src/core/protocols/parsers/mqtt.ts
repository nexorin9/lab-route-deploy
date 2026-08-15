/**
 * MQTT 解析器。
 *
 * 支持 CONTROL PACKET 类型：
 *   - CONNECT (1)   → 抽 clientId / keepalive / cleanSession / protocol name+level / will
 *   - CONNACK (2)   → 抽 returnCode / sessionPresent
 *   - PUBLISH (3)   → 抽 topic / packetId (when QoS>0) / payload
 *   - SUBSCRIBE (8) → 抽 packetId + list of [topic, qos]
 *   - UNSUBSCRIBE (10) → 抽 packetId + list of topics
 *   - PINGREQ (12) / DISCONNECT (14) → 仅报 packetType
 *
 * 不支持的 packet type → 抛 ParserError('header_malformed')
 *
 * 复用 src/core/protocols/mqtt.ts 的 parseRemainingLength 解析逻辑，
 * 不共享代码以保持 parser / detector 的低耦合（detector 仅做「是否是 MQTT」判定，
 * parser 仅做「字段抽取」）。
 *
 * 字段命名（与 MQTT 3.1.1 / 5.0 协议对齐；二者可变头字段一致）：
 *   mqtt.packetType                 数字 1–14
 *   mqtt.packetTypeName             'CONNECT' | 'CONNACK' | 'PUBLISH' | ...
 *   mqtt.remainingLength             整体「剩余长度」字段
 *   mqtt.flags                      { dup, qos, retain, cleanSession, will, willRetain, password, username }
 *   mqtt.protocolName              仅 CONNECT
 *   mqtt.protocolLevel             仅 CONNECT
 *   mqtt.clientId                  仅 CONNECT
 *   mqtt.keepaliveSec              仅 CONNECT
 *   mqtt.willTopic / willMessage   仅 CONNECT（will flag = 1）
 *   mqtt.username / password       仅 CONNECT（依据 flags）
 *   mqtt.returnCode                仅 CONNACK
 *   mqtt.sessionPresent            仅 CONNACK
 *   mqtt.topic / packetId / payload 仅 PUBLISH
 *   mqtt.subscriptions             仅 SUBSCRIBE / UNSUBSCRIBE（数组）
 */

import { ParserError, toBufferOrFail, type ParseResult, type ProtocolParser } from './types.js';

const MQTT_PACKET_TYPES = {
  CONNECT: 1,
  CONNACK: 2,
  PUBLISH: 3,
  PUBREL: 6,
  SUBSCRIBE: 8,
  SUBACK: 9,
  UNSUBSCRIBE: 10,
  PINGREQ: 12,
  DISCONNECT: 14,
} as const;
type MqttPacketTypeName = keyof typeof MQTT_PACKET_TYPES;

const PACKET_TYPE_NAMES: Record<number, MqttPacketTypeName> = Object.fromEntries(
  Object.entries(MQTT_PACKET_TYPES).map(([name, code]) => [code, name as MqttPacketTypeName]),
);

/**
 * 解析剩余长度（变长编码：每字节 7 位 + 续位 bit 7）。
 * 返回 [value, bytesConsumed]；失败返回 null。
 */
function parseRemainingLength(buf: Buffer, startIdx: number): { value: number; consumed: number } | null {
  let multiplier = 1;
  let value = 0;
  let idx = startIdx;
  let consumed = 0;
  while (consumed < 4 && idx < buf.length) {
    const byte = buf[idx] ?? 0;
    value += (byte & 0x7f) * multiplier;
    consumed += 1;
    if ((byte & 0x80) === 0) {
      return { value, consumed };
    }
    multiplier *= 128;
    idx += 1;
  }
  return null;
}

/** 读 UTF-8 字符串（MQTT 字符串格式：2 字节大端长度 + UTF-8 字节）。 */
function readMqttString(buf: Buffer, offset: number): { value: string; consumed: number } | null {
  if (offset + 2 > buf.length) return null;
  const len = buf.readUInt16BE(offset);
  if (offset + 2 + len > buf.length) return null;
  const value = buf.subarray(offset + 2, offset + 2 + len).toString('utf8');
  return { value, consumed: 2 + len };
}

/** CONNECT 变头解析（flags + keepalive + payload 字段）。 */
function parseConnectVariableHeader(buf: Buffer, startOffset: number, warnings: string[]): {
  fields: Record<string, unknown>;
  consumed: number;
} | null {
  let offset = startOffset;
  // Protocol Name (UTF-8 字符串)
  const proto = readMqttString(buf, offset);
  if (!proto) {
    warnings.push('CONNECT: protocol name string truncated');
    return null;
  }
  offset += proto.consumed;
  // Protocol Level (1 byte)
  if (offset >= buf.length) return null;
  const level = buf[offset] ?? 0;
  offset += 1;
  // Connect Flags (1 byte)
  if (offset >= buf.length) return null;
  const flags = buf[offset] ?? 0;
  const cleanSession = (flags & 0x02) !== 0;
  const willFlag = (flags & 0x04) !== 0;
  const willQos = (flags & 0x18) >> 3;
  const willRetain = (flags & 0x20) !== 0;
  const passwordFlag = (flags & 0x40) !== 0;
  const usernameFlag = (flags & 0x80) !== 0;
  offset += 1;
  // Keep Alive (2 bytes)
  if (offset + 2 > buf.length) return null;
  const keepaliveSec = buf.readUInt16BE(offset);
  offset += 2;

  const fields: Record<string, unknown> = {
    protocolName: proto.value,
    protocolLevel: level,
    keepaliveSec,
    flags: {
      cleanSession,
      will: willFlag,
      willQos,
      willRetain,
      password: passwordFlag,
      username: usernameFlag,
    },
  };

  // Payload: clientId (必须), willTopic + willMessage (if willFlag), username (if usernameFlag), password (if passwordFlag)
  const clientId = readMqttString(buf, offset);
  if (!clientId) {
    warnings.push('CONNECT: clientId truncated');
    return null;
  }
  fields.clientId = clientId.value;
  offset += clientId.consumed;

  if (willFlag) {
    const willTopic = readMqttString(buf, offset);
    if (willTopic) {
      fields.willTopic = willTopic.value;
      offset += willTopic.consumed;
    }
    const willMsg = readMqttString(buf, offset);
    if (willMsg) {
      fields.willMessage = willMsg.value;
      offset += willMsg.consumed;
    } else {
      warnings.push('CONNECT: will flag set but will message truncated');
    }
  }
  if (usernameFlag) {
    const u = readMqttString(buf, offset);
    if (u) {
      fields.username = u.value;
      offset += u.consumed;
    } else {
      warnings.push('CONNECT: username flag set but username truncated');
    }
  }
  if (passwordFlag) {
    const p = readMqttString(buf, offset);
    if (p) {
      fields.password = p.value;
      offset += p.consumed;
    } else {
      warnings.push('CONNECT: password flag set but password truncated');
    }
  }

  return { fields, consumed: offset - startOffset };
}

/** MQTT 解析器。 */
export function createMqttParser(): ProtocolParser {
  return {
    name: 'mqtt-parser',
    protocol: 'mqtt',
    parse(sample: Buffer | Uint8Array): ParseResult {
      const warnings: string[] = [];
      const buf = toBufferOrFail(sample, 'mqtt');

      if (buf.length < 2) {
        throw new ParserError('truncated', 'MQTT sample shorter than 2 bytes', { protocol: 'mqtt' });
      }

      const first = buf[0] ?? 0;
      const packetType = (first >> 4) & 0x0f;
      const packetFlags = first & 0x0f;

      if (!(packetType in PACKET_TYPE_NAMES)) {
        throw new ParserError(
          'header_malformed',
          `MQTT unsupported packet type ${packetType}`,
          { protocol: 'mqtt' },
        );
      }

      const remaining = parseRemainingLength(buf, 1);
      if (!remaining) {
        throw new ParserError(
          'header_malformed',
          'MQTT remaining length encoding invalid or truncated',
          { protocol: 'mqtt' },
        );
      }
      const variableHeaderOffset = 1 + remaining.consumed;
      const baseFields: Record<string, unknown> = {
        packetType,
        packetTypeName: PACKET_TYPE_NAMES[packetType],
        remainingLength: remaining.value,
        flags: { raw: packetFlags },
      };

      // CONNECT
      if (packetType === MQTT_PACKET_TYPES.CONNECT) {
        if (packetFlags !== 0) {
          warnings.push(`CONNECT: reserved flags must be 0, got 0x${packetFlags.toString(16)}`);
        }
        const connect = parseConnectVariableHeader(buf, variableHeaderOffset, warnings);
        if (!connect) {
          throw new ParserError(
            'truncated',
            'CONNECT variable header / payload truncated',
            { protocol: 'mqtt' },
          );
        }
        Object.assign(baseFields, connect.fields);
        return { protocol: 'mqtt', fields: baseFields, warnings };
      }

      // CONNACK
      if (packetType === MQTT_PACKET_TYPES.CONNACK) {
        if (packetFlags !== 0) {
          warnings.push(`CONNACK: reserved flags must be 0, got 0x${packetFlags.toString(16)}`);
        }
        const ac = variableHeaderOffset;
        if (ac + 2 > buf.length) {
          throw new ParserError('truncated', 'CONNACK variable header truncated', { protocol: 'mqtt' });
        }
        const ackFlags = buf[ac] ?? 0;
        const returnCode = buf[ac + 1] ?? 0;
        baseFields.sessionPresent = (ackFlags & 0x01) !== 0;
        baseFields.returnCode = returnCode;
        return { protocol: 'mqtt', fields: baseFields, warnings };
      }

      // PUBLISH（最复杂——topic + packetId + payload）
      if (packetType === MQTT_PACKET_TYPES.PUBLISH) {
        const dup = (packetFlags & 0x08) !== 0;
        const qos = (packetFlags & 0x06) >> 1;
        const retain = (packetFlags & 0x01) !== 0;
        let offset = variableHeaderOffset;
        const topic = readMqttString(buf, offset);
        if (!topic) {
          throw new ParserError('truncated', 'PUBLISH topic truncated', { protocol: 'mqtt' });
        }
        offset += topic.consumed;
        let packetId: number | undefined;
        if (qos > 0) {
          if (offset + 2 > buf.length) {
            throw new ParserError('truncated', 'PUBLISH packetId truncated', { protocol: 'mqtt' });
          }
          packetId = buf.readUInt16BE(offset);
          offset += 2;
        }
        // 余下字节即 payload（可能为空）
        const payloadBuf = buf.subarray(offset);
        const payloadText = payloadBuf.length > 0 ? payloadBuf.toString('utf8') : '';
        Object.assign(baseFields.flags as Record<string, unknown>, {
          dup,
          qos,
          retain,
        });
        baseFields.topic = topic.value;
        if (packetId !== undefined) baseFields.packetId = packetId;
        baseFields.payload = payloadText;
        baseFields.payloadBytes = payloadBuf.length;
        return { protocol: 'mqtt', fields: baseFields, warnings };
      }

      // SUBSCRIBE / UNSUBSCRIBE 共享 packetId + topic list 解析
      if (packetType === MQTT_PACKET_TYPES.SUBSCRIBE || packetType === MQTT_PACKET_TYPES.UNSUBSCRIBE) {
        if (packetFlags !== 0x02) {
          warnings.push(
            `${PACKET_TYPE_NAMES[packetType]}: reserved flags should be 0x02, got 0x${packetFlags.toString(16)}`,
          );
        }
        let offset = variableHeaderOffset;
        if (offset + 2 > buf.length) {
          throw new ParserError('truncated', `${PACKET_TYPE_NAMES[packetType]} packetId truncated`, {
            protocol: 'mqtt',
          });
        }
        const packetId = buf.readUInt16BE(offset);
        offset += 2;
        const subscriptions: Array<{ topic: string; qos?: number }> = [];
        while (offset < buf.length) {
          const t = readMqttString(buf, offset);
          if (!t) break;
          offset += t.consumed;
          const item: { topic: string; qos?: number } = { topic: t.value };
          if (packetType === MQTT_PACKET_TYPES.SUBSCRIBE) {
            if (offset >= buf.length) break;
            item.qos = (buf[offset] ?? 0) & 0x03;
            offset += 1;
          }
          subscriptions.push(item);
        }
        baseFields.packetId = packetId;
        baseFields.subscriptions = subscriptions;
        return { protocol: 'mqtt', fields: baseFields, warnings };
      }

      // PINGREQ / DISCONNECT / 其余只回 packetType + remainingLength
      return { protocol: 'mqtt', fields: baseFields, warnings };
    },
  };
}
