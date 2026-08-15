/**
 * 五个协议探测器的单元测试。
 *
 * 覆盖 task 5 的目标：
 *   1. HL7 v2 MLLP：MSH|^~\& 前缀识别（带/不带 0x0b MLLS 帧头）+ 端口推断
 *   2. ASTM E1394：STX (0x02) + 帧类型字母识别 + 端口推断
 *   3. DICOM DIMSE：128 字节 preamble + 'DICM' magic + 端口推断
 *   4. MQTT：CONNECT (0x10) 固定头 + 变长剩余长度校验 + 端口推断
 *   5. Modbus TCP：MBAP 头（protocol=0、length 合法、unit id、function code）+ 端口推断
 *
 * 每个探测器 2–3 个用例：正样本 / 负样本（字节不属于此协议）/ 边界（端口命中但样本不匹配）
 */

import { describe, it, expect } from 'vitest';
import type { DeviceManifest } from '../../src/core/manifest/schema.js';
import { createHl7v2MllpDetector } from '../../src/core/protocols/hl7v2-mllp.js';
import { createAstmE1394Detector } from '../../src/core/protocols/astm-e1394.js';
import { createDicomDimseDetector } from '../../src/core/protocols/dicom-dimse.js';
import { createMqttDetector } from '../../src/core/protocols/mqtt.js';
import { createModbusTcpDetector } from '../../src/core/protocols/modbus-tcp.js';

/**
 * 构造最小可用的 DeviceManifest（不同协议给不同端口）。
 */
function makeManifest(overrides: Partial<DeviceManifest> = {}): DeviceManifest {
  return {
    asset_id: 'EQ-2024-0001',
    model: 'TestDevice',
    protocol: 'hl7v2-mllp',
    endpoint: { host: '127.0.0.1', port: 6661, transport: 'tcp' },
    target_system: 'LIS',
    target_adapter: 'hl7v2-mllp',
    version: '1.0.0',
    sample_payload: { path: 'data/samples/test.bin' },
    ...overrides,
  };
}

describe('core/protocols/hl7v2-mllp detector', () => {
  const detector = createHl7v2MllpDetector();

  it('正样本：MSH|^~\\& 前缀 + 端口 6661 → 高置信命中', () => {
    const sample = Buffer.from('MSH|^~\\&|LIS|HOSP|...');
    const r = detector.detect(makeManifest(), sample);
    expect(r.matched).toBe(true);
    expect(r.confidence).toBeGreaterThanOrEqual(0.95);
    expect(r.hints.join('|')).toMatch(/MSH/);
  });

  it('正样本：MLLS 0x0b 帧头 + MSH|^~\\& → 仍命中（跳过首字节 0x0b）', () => {
    const sample = Buffer.concat([Buffer.from([0x0b]), Buffer.from('MSH|^~\\&|...')]);
    const r = detector.detect(makeManifest(), sample);
    expect(r.matched).toBe(true);
    expect(r.confidence).toBeGreaterThanOrEqual(0.95);
  });

  it('负样本：非 MSH 字节 + 非默认端口 → 不命中', () => {
    const sample = Buffer.from('NOT_HL7_DATA');
    const r = detector.detect(makeManifest({ endpoint: { host: 'h', port: 9999, transport: 'tcp' } }), sample);
    expect(r.matched).toBe(false);
    expect(r.confidence).toBe(0);
  });

  it('边界：端口 6661 命中但样本无 MSH → 中等置信（端口弱信号）', () => {
    const sample = Buffer.from('??????');
    const r = detector.detect(makeManifest(), sample);
    expect(r.matched).toBe(true);
    expect(r.confidence).toBeGreaterThanOrEqual(0.6);
    expect(r.confidence).toBeLessThan(0.95);
  });
});

describe('core/protocols/astm-e1394 detector', () => {
  const detector = createAstmE1394Detector();

  it('正样本：STX(0x02) + H 帧头 + 端口 5000 → 高置信命中', () => {
    const sample = Buffer.concat([Buffer.from([0x02, 0x48]), Buffer.from('|HEADER|...')]);
    const r = detector.detect(
      makeManifest({ protocol: 'astm-e1394', endpoint: { host: 'h', port: 5000, transport: 'tcp' } }),
      sample,
    );
    expect(r.matched).toBe(true);
    expect(r.confidence).toBeGreaterThanOrEqual(0.95);
  });

  it('正样本：STX(0x02) + L 帧头（Last frame）→ 命中', () => {
    const sample = Buffer.concat([Buffer.from([0x02, 0x4c]), Buffer.from('|LAST|')]);
    const r = detector.detect(
      makeManifest({ protocol: 'astm-e1394', endpoint: { host: 'h', port: 1234, transport: 'tcp' } }),
      sample,
    );
    expect(r.matched).toBe(true);
    expect(r.confidence).toBeGreaterThanOrEqual(0.9);
  });

  it('负样本：首字节非 0x02 → 不命中', () => {
    const sample = Buffer.from('AAAA');
    const r = detector.detect(makeManifest(), sample);
    expect(r.matched).toBe(false);
  });

  it('边界：端口 5000 命中但样本无 STX → 中等置信', () => {
    const sample = Buffer.from('no frame here');
    const r = detector.detect(
      makeManifest({ endpoint: { host: 'h', port: 5000, transport: 'tcp' } }),
      sample,
    );
    expect(r.matched).toBe(true);
    expect(r.confidence).toBeGreaterThanOrEqual(0.6);
    expect(r.confidence).toBeLessThan(0.95);
  });
});

describe('core/protocols/dicom-dimse detector', () => {
  const detector = createDicomDimseDetector();

  it('正样本：128 字节 preamble + DICM magic + 端口 11112 → 高置信命中', () => {
    const preamble = Buffer.alloc(128, 0x00);
    const magic = Buffer.from('DICM', 'ascii');
    const rest = Buffer.from('|rest of dataset|');
    const sample = Buffer.concat([preamble, magic, rest]);
    const r = detector.detect(
      makeManifest({ protocol: 'dicom-dimse', endpoint: { host: 'h', port: 11112, transport: 'tcp' } }),
      sample,
    );
    expect(r.matched).toBe(true);
    expect(r.confidence).toBeGreaterThanOrEqual(0.95);
  });

  it('正样本：DICM magic 命中但端口非默认 → 仍命中（magic 是强信号）', () => {
    const preamble = Buffer.alloc(128, 0x00);
    const magic = Buffer.from('DICM', 'ascii');
    const sample = Buffer.concat([preamble, magic, Buffer.from('|x|')]);
    const r = detector.detect(makeManifest(), sample);
    expect(r.matched).toBe(true);
    expect(r.confidence).toBeGreaterThanOrEqual(0.9);
  });

  it('负样本：长度 < 132 字节 → 不命中', () => {
    const sample = Buffer.from('short');
    const r = detector.detect(makeManifest(), sample);
    expect(r.matched).toBe(false);
  });

  it('边界：端口命中但样本无 DICM → 中等置信', () => {
    const sample = Buffer.from('not a dicom preamble');
    const r = detector.detect(
      makeManifest({ endpoint: { host: 'h', port: 11112, transport: 'tcp' } }),
      sample,
    );
    expect(r.matched).toBe(true);
    expect(r.confidence).toBeGreaterThanOrEqual(0.6);
    expect(r.confidence).toBeLessThan(0.95);
  });
});

describe('core/protocols/mqtt detector', () => {
  const detector = createMqttDetector();

  it('正样本：CONNECT 包 (0x10) + 端口 1883 → 高置信命中', () => {
    // CONNECT 剩余长度：14 字节（最小 CONNECT payload）
    // 0x10 = CONNECT, flags = 0
    // payload: protocol name length (2) + 'MQTT'(4) + level(1) + flags(1) + keepalive(2) + clientId len(2) = 12
    // 但 CONNECT 剩余长度至少 12（这里写 14 表示还有 clientId 后续）
    const sample = Buffer.from([
      0x10, // CONNECT, flags = 0
      0x0e, // 剩余长度 = 14
      0x00, 0x04, // protocol name length = 4
      0x4d, 0x51, 0x54, 0x54, // 'MQTT'
      0x04, // protocol level (v3.1.1)
      0x02, // flags (clean session)
      0x00, 0x3c, // keepalive = 60
      0x00, 0x04, // clientId length = 4
      0x41, 0x42, 0x43, 0x44, // 'ABCD'
    ]);
    const r = detector.detect(
      makeManifest({ protocol: 'mqtt', endpoint: { host: 'h', port: 1883, transport: 'mqtt' } }),
      sample,
    );
    expect(r.matched).toBe(true);
    expect(r.confidence).toBeGreaterThanOrEqual(0.95);
  });

  it('正样本：PUBLISH 包 (0x30) + 端口 8883 → 命中', () => {
    // 0x30 = PUBLISH + flags
    // QoS = 0, DUP = 0, RETAIN = 0
    // remaining = 0
    const sample = Buffer.from([0x30, 0x00]);
    const r = detector.detect(
      makeManifest({ protocol: 'mqtt', endpoint: { host: 'h', port: 8883, transport: 'mqtts' } }),
      sample,
    );
    expect(r.matched).toBe(true);
  });

  it('负样本：固定头 packet type 越界 (>14) → 不命中', () => {
    const sample = Buffer.from([0xf0, 0x00]);
    const r = detector.detect(makeManifest(), sample);
    expect(r.matched).toBe(false);
  });

  it('负样本：CONNECT flags != 0 → 不命中', () => {
    const sample = Buffer.from([0x15, 0x04]); // 0x15 = CONNECT with flags = 5 (reserved)
    const r = detector.detect(makeManifest(), sample);
    expect(r.matched).toBe(false);
  });

  it('边界：端口 1883 命中但样本非 MQTT → 中等置信', () => {
    const sample = Buffer.from('plain text');
    const r = detector.detect(
      makeManifest({ endpoint: { host: 'h', port: 1883, transport: 'mqtt' } }),
      sample,
    );
    expect(r.matched).toBe(true);
    expect(r.confidence).toBeGreaterThanOrEqual(0.6);
    expect(r.confidence).toBeLessThan(0.95);
  });
});

describe('core/protocols/modbus-tcp detector', () => {
  const detector = createModbusTcpDetector();

  it('正样本：MBAP 头合法 + protocol=0 + fc=3 + 端口 502 → 高置信命中', () => {
    // MBAP: txn=0x0001, protocol=0x0000, length=0x0006, unitId=0x01
    // PDU: fc=0x03 (Read Holding Registers), startAddr=0x0000, qty=0x000a
    const sample = Buffer.from([
      0x00, 0x01, // transaction id
      0x00, 0x00, // protocol id (must be 0)
      0x00, 0x06, // length (unitId + fc + data)
      0x01, // unit id
      0x03, // function code: Read Holding Registers
      0x00, 0x00, // starting address
      0x00, 0x0a, // quantity of registers
    ]);
    const r = detector.detect(
      makeManifest({ protocol: 'modbus-tcp', endpoint: { host: 'h', port: 502, transport: 'tcp' } }),
      sample,
    );
    expect(r.matched).toBe(true);
    expect(r.confidence).toBeGreaterThanOrEqual(0.95);
  });

  it('正样本：异常响应 fc=0x81 + 端口命中 → 命中', () => {
    // 0x81 = 0x01 (Read Coils) 异常位
    const sample = Buffer.from([
      0x00, 0x02,
      0x00, 0x00,
      0x00, 0x03, // length = 3 (unitId + fc + exception code)
      0x01,
      0x81, // fc = exception response for Read Coils
      0x02, // exception code (illegal data address)
    ]);
    const r = detector.detect(
      makeManifest({ protocol: 'modbus-tcp', endpoint: { host: 'h', port: 502, transport: 'tcp' } }),
      sample,
    );
    expect(r.matched).toBe(true);
  });

  it('负样本：protocol id != 0 → 不命中', () => {
    const sample = Buffer.from([
      0x00, 0x01,
      0x00, 0x01, // protocol id = 1 (NOT Modbus)
      0x00, 0x06,
      0x01,
      0x03,
      0x00, 0x00,
      0x00, 0x0a,
    ]);
    const r = detector.detect(makeManifest(), sample);
    expect(r.matched).toBe(false);
  });

  it('负样本：长度 < 8 字节 → 不命中', () => {
    const sample = Buffer.from([0x00, 0x01, 0x00]);
    const r = detector.detect(makeManifest(), sample);
    expect(r.matched).toBe(false);
  });

  it('边界：端口 502 命中但样本非 MBAP → 中等置信', () => {
    const sample = Buffer.from('not modbus');
    const r = detector.detect(
      makeManifest({ endpoint: { host: 'h', port: 502, transport: 'tcp' } }),
      sample,
    );
    expect(r.matched).toBe(true);
    expect(r.confidence).toBeGreaterThanOrEqual(0.6);
    expect(r.confidence).toBeLessThan(0.95);
  });
});