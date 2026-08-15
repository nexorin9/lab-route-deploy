/**
 * 5 个协议解析器单元测试。
 *
 * 每个解析器 ≥ 2 个用例：合法样本（至少 1）+ 错误/截断样本（至少 1）。
 * 真实样本：从 data/samples/*.bin / .hl7 直接解析（与 T15 fixtures 一致）。
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { createHl7v2Parser } from '../../src/core/protocols/parsers/hl7v2.js';
import { createAstmE1394Parser } from '../../src/core/protocols/parsers/astm-e1394.js';
import { createDicomDimseParser } from '../../src/core/protocols/parsers/dicom-dimse.js';
import { createMqttParser } from '../../src/core/protocols/parsers/mqtt.js';
import { createModbusTcpParser } from '../../src/core/protocols/parsers/modbus-tcp.js';
import { ParserError } from '../../src/core/protocols/parsers/types.js';

const SAMPLES_DIR = resolve(import.meta.dirname, '../../data/samples');

function loadSample(name: string): Buffer {
  return readFileSync(resolve(SAMPLES_DIR, name));
}

describe('parsers/hl7v2', () => {
  const parser = createHl7v2Parser();

  it('parses MSH|^~\\& header + extracts control id + segments', () => {
    const buf = loadSample('eq0001.hl7');
    const r = parser.parse(buf);
    expect(r.protocol).toBe('hl7v2-mllp');
    const msh = r.fields.msh as Record<string, string>;
    expect(msh.encodingCharacters).toBe('^~\\&');
    expect(msh.sendingApplication).toBe('IMMUNO');
    expect(msh.sendingFacility).toBe('VAL');
    // Per actual MSH layout:  MSH-3 sending app, -4 sending facility, -5 receiving app, -6 receiving facility.
    // The eq0001.hl7 sample has 'IMMUNO|VAL|EMR|HIS' as fields[2..5], so
    // sendingApplication=IMMUNO, sendingFacility=VAL, receivingApplication=EMR, receivingFacility=HIS.
    expect(msh.receivingApplication).toBe('EMR');
    expect(msh.receivingFacility).toBe('HIS');
    expect(msh.messageControlId).toBeTruthy();
    expect(msh.messageType.startsWith('ORU')).toBe(true);
    expect(typeof msh.messageDatetime).toBe('string');
    expect(msh.messageDatetime.length).toBeGreaterThan(0);
    const segments = r.fields.segments as Array<{ name: string; fields: string[] }>;
    expect(segments.length).toBeGreaterThan(0);
    expect(segments.find((s) => s.name === 'PID')).toBeDefined();
    expect(segments.find((s) => s.name === 'OBX')).toBeDefined();
  });

  it('skips MLLP 0x0b frame header before MSH', () => {
    // 0x0b + 完整 MSH ... | <CR>
    const body = loadSample('eq0001.hl7');
    const wrapped = Buffer.concat([Buffer.from([0x0b]), body]);
    const r = parser.parse(wrapped);
    const msh = r.fields.msh as Record<string, string>;
    expect(msh.encodingCharacters).toBe('^~\\&');
    expect(msh.messageControlId).toBeTruthy();
  });

  it('truncated sample (header only) yields warnings, not throw', () => {
    // 仅 'MSH|^~\\&' 没有后续字段；MSH 应被切出 8 字段，< 12 触发 warning
    const buf = Buffer.from('MSH|^~\\&|IMMUNO|VAL|HIS|EMR');
    const r = parser.parse(buf);
    expect(r.warnings.length).toBeGreaterThan(0);
    const msh = r.fields.msh as Record<string, string>;
    expect(msh.sendingApplication).toBe('IMMUNO');
  });

  it('throws ParserError(wrong_protocol) when not MSH-prefixed', () => {
    const buf = Buffer.from('NOTHL7|^~\\&|...');
    try {
      parser.parse(buf);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ParserError);
      expect((err as ParserError).reason).toBe('wrong_protocol');
    }
  });
});

describe('parsers/astm-e1394', () => {
  const parser = createAstmE1394Parser();

  it('parses ASTM frame head + frame type + records', () => {
    const buf = loadSample('astm.bin');
    const r = parser.parse(buf);
    expect(r.protocol).toBe('astm-e1394');
    const f = r.fields as Record<string, unknown>;
    expect(f.frameType).toBe('H');
    expect(f.frameTypeLabel).toBe('header');
    expect(typeof f.recordCount).toBe('number');
    expect((f.recordCount as number) > 0).toBe(true);
    expect(Array.isArray(f.records)).toBe(true);
    // h-grid 第一条是 Header record：字段 'H|\^&|||...'
    expect((f.records as string[])[0].startsWith('H|')).toBe(true);
    if (f.patientId !== undefined) expect(typeof f.patientId).toBe('string');
  });

  it('detects ETX + validates checksum (warnings allowed)', () => {
    const buf = loadSample('astm.bin');
    const r = parser.parse(buf);
    const f = r.fields as Record<string, unknown>;
    expect(f.hasEtx).toBe(true);
    expect(typeof f.checksumComputed).toBe('string');
    expect((f.checksumComputed as string).length).toBe(2);
    // checksums 可能匹配 / 不匹配——任何情况都不抛错
    expect(typeof f.checksumMatched).toBe('boolean');
  });

  it('throws ParserError(wrong_protocol) without STX', () => {
    const buf = Buffer.from('HL7|^~\\&|...');
    try {
      parser.parse(buf);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ParserError);
      expect((err as ParserError).reason).toBe('wrong_protocol');
    }
  });

  it('throws ParserError(header_malformed) when second byte is not a frame-type letter', () => {
    // STX + '!'（非 ASTM_FRAME_TYPES 字母）
    const buf = Buffer.from([0x02, 0x21, 0x31, 0x7c, 0x31, 0x7c, 0x41]);
    try {
      parser.parse(buf);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ParserError);
      expect((err as ParserError).reason).toBe('header_malformed');
    }
  });
});

describe('parsers/dicom-dimse', () => {
  const parser = createDicomDimseParser();

  it('parses DICOM preamble + DICM magic + extracts UIDs', () => {
    const buf = loadSample('dicom.bin');
    const r = parser.parse(buf);
    expect(r.protocol).toBe('dicom-dimse');
    expect(typeof r.fields.transferSyntaxUid).toBe('string');
    expect(typeof r.fields.studyInstanceUid).toBe('string');
    expect(typeof r.fields.sopInstanceUid).toBe('string');
    expect(typeof r.fields.seriesInstanceUid).toBe('string');
    expect(typeof r.fields.datasetElementCount).toBe('number');
  });

  it('throws ParserError(wrong_protocol) when DICM magic is missing', () => {
    // 128B preamble + 'JPEG' (not DICM)
    const buf = Buffer.alloc(132, 0);
    Buffer.from('JPEG').copy(buf, 128);
    try {
      parser.parse(buf);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ParserError);
      expect((err as ParserError).reason).toBe('wrong_protocol');
    }
  });

  it('throws ParserError(truncated) for too-short sample (< 132 bytes)', () => {
    const buf = Buffer.from('preamble-short');
    try {
      parser.parse(buf);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ParserError);
      expect((err as ParserError).reason).toBe('truncated');
    }
  });
});

describe('parsers/mqtt', () => {
  const parser = createMqttParser();

  it('parses CONNECT packet — extracts protocolName/level/clientId/keepalive', () => {
    const buf = loadSample('mqtt.bin');
    const r = parser.parse(buf);
    expect(r.protocol).toBe('mqtt');
    expect(r.fields.packetType).toBe(1);
    expect(r.fields.packetTypeName).toBe('CONNECT');
    expect(r.fields.protocolName).toBe('MQTT');
    expect(r.fields.protocolLevel).toBe(4);
    expect(typeof r.fields.clientId).toBe('string');
    expect((r.fields.clientId as string).length).toBeGreaterThan(0);
    expect(typeof r.fields.keepaliveSec).toBe('number');
    const flags = r.fields.flags as Record<string, unknown>;
    expect(typeof flags.cleanSession).toBe('boolean');
  });

  it('constructs a CONNECT packet programmatically and verifies round-trip parsing', () => {
    // 构造一个 CONNECT 完整包（不含 will/username/password）
    // 结构：fixed header (1B + 1B+ remLen) | variable header | payload
    // variable header：protoName string(2B-len + N) + level(1) + flags(1) + keepalive(2) = 6 + 1 + 1 + 2 = 10 bytes
    // payload：clientId string(2B-len + N) — 没有单独的 payloadLen 字段
    const clientId = 'DESENSITIZED_CLIENT';
    const protoName = 'MQTT';
    const protoLevel = 4;
    const connectFlags = 0x02; // cleanSession = 1; 其余 = 0
    const keepalive = 60;

    const protoNameBuf = Buffer.concat([
      Buffer.from([0x00, protoName.length]),
      Buffer.from(protoName, 'utf8'),
    ]);
    const clientIdBuf = Buffer.concat([
      Buffer.from([0x00, clientId.length]),
      Buffer.from(clientId, 'utf8'),
    ]);

    // 剩余长度 = protoNameBuf(6) + level(1) + flags(1) + keepalive(2) + clientIdBuf(2 + clientId.length)
    const remLen = protoNameBuf.length + 1 + 1 + 2 + clientIdBuf.length;

    const packet = Buffer.concat([
      Buffer.from([0x10]), // CONNECT type=1, flags=0
      Buffer.from([remLen & 0x7f]),
      protoNameBuf,
      Buffer.from([protoLevel]),
      Buffer.from([connectFlags]),
      Buffer.from([(keepalive >> 8) & 0xff, keepalive & 0xff]),
      clientIdBuf,
    ]);

    const r = parser.parse(packet);
    expect(r.fields.packetTypeName).toBe('CONNECT');
    expect(r.fields.clientId).toBe(clientId);
    expect(r.fields.keepaliveSec).toBe(keepalive);
    const flags = r.fields.flags as Record<string, unknown>;
    expect(flags.cleanSession).toBe(true);
    expect(flags.will).toBe(false);
    expect(flags.username).toBe(false);
    expect(flags.password).toBe(false);
  });

  it('throws ParserError(header_malformed) for unsupported packet type', () => {
    // packet type 0 (reserved)
    const buf = Buffer.from([0x00, 0x04, 0x4d, 0x51, 0x54, 0x54]);
    try {
      parser.parse(buf);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ParserError);
      expect((err as ParserError).reason).toBe('header_malformed');
    }
  });

  it('throws ParserError(truncated) for too-short sample', () => {
    const buf = Buffer.from([0x10]);
    try {
      parser.parse(buf);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ParserError);
      expect((err as ParserError).reason).toBe('truncated');
    }
  });
});

describe('parsers/modbus-tcp', () => {
  const parser = createModbusTcpParser();

  it('parses ReadHoldingRegisters (fc=3) request — startingAddress + quantityOfRegisters', () => {
    const buf = loadSample('modbus-tcp.bin');
    const r = parser.parse(buf);
    expect(r.protocol).toBe('modbus-tcp');
    expect(typeof r.fields.transactionId).toBe('number');
    expect(r.fields.protocolId).toBe(0x0000);
    expect(typeof r.fields.length).toBe('number');
    expect(typeof r.fields.unitId).toBe('number');
    expect(r.fields.functionCode).toBe(3);
    expect(r.fields.fcName).toBe('ReadHoldingRegisters');
    expect(r.fields.direction).toBe('request');
    expect(typeof r.fields.startingAddress).toBe('number');
    expect(typeof r.fields.quantityOfRegisters).toBe('number');
  });

  it('parses Modbus exception response (fc=0x83)', () => {
    // transactionId=0x0001, protocolId=0x0000, length=2, unitId=1, fc=0x83 (ReadHoldingRegisters exception)
    const buf = Buffer.from([
      0x00, 0x01, 0x00, 0x00, 0x00, 0x02, 0x01, 0x83, 0x02,
    ]);
    const r = parser.parse(buf);
    expect(r.fields.functionCode).toBe(0x83);
    expect(r.fields.isException).toBe(true);
    expect(r.fields.exceptionCode).toBe(3); // IllegalDataValue
  });

  it('throws ParserError(wrong_protocol) when protocol identifier != 0', () => {
    // 非 Modbus：protocol identifier = 0x0001
    const buf = Buffer.from([
      0x00, 0x01, 0x00, 0x01, 0x00, 0x06, 0x01, 0x03, 0x00, 0x00, 0x00, 0x03,
    ]);
    try {
      parser.parse(buf);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ParserError);
      expect((err as ParserError).reason).toBe('wrong_protocol');
    }
  });

  it('throws ParserError(truncated) for too-short sample', () => {
    const buf = Buffer.from([0x00, 0x01, 0x00, 0x00]);
    try {
      parser.parse(buf);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ParserError);
      expect((err as ParserError).reason).toBe('truncated');
    }
  });
});
