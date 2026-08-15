/**
 * tests/unit/protocol-registry-edge.test.ts：协议探测器注册表边界场景。
 *
 * 覆盖 T17 的 5 类边界场景：
 *   1) conflict 选最高：多个探测器同时命中 → 按 (priority ↑, confidence ↓,
 *      注册顺序 ↑) 选 selected，其余全部出现在 candidates[] 中
 *   2) 单探测器抛错降级：单个 detector 抛异常时不影响其他探测器
 *   3) 全部抛错抛 NotDetected：所有 detector 都抛错 → 抛 ProtocolNotDetectedError
 *      且 candidates 全部 confidence=0
 *   4) 空样本抛错：sample 为 null / undefined / length=0 / length<16
 *      / 纯可打印 ASCII → 抛 InvalidSampleError（继承自 ProtocolNotDetectedError）
 *   5) 性能基准：5 个探测器 + 验证 + 合并，单次 detect 调用 ≤ 5ms
 *      （1000 次平均；用 performance.now 测量）
 *
 * 注意：与 tests/unit/protocols-registry.test.ts（T04）互补，
 * 本文件聚焦**多命中冲突 + 抛错降级 + 样本前置验证 + 性能** 4 类。
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { Buffer } from 'node:buffer';
import type { DeviceManifest, ProtocolKind } from '../../src/core/manifest/schema.js';
import {
  type ProtocolDetector,
  type DetectResult,
  ProtocolNotDetectedError,
  detected,
  notDetected,
} from '../../src/core/protocols/types.js';
import {
  createProtocolRegistry,
  DetectorAlreadyRegisteredError,
  InvalidSampleError,
  MIN_SAMPLE_BYTES,
} from '../../src/core/protocols/registry.js';

const baseManifest: DeviceManifest = {
  asset_id: 'EQ-2024-0001',
  model: '临床生化分析仪-A',
  protocol: 'hl7v2-mllp',
  endpoint: { host: '127.0.0.1', port: 6661, transport: 'tcp' },
  target_system: 'LIS',
  target_adapter: 'hl7v2-mllp',
  version: '1.0.0',
  sample_payload: { path: 'data/samples/eq0001-normal.bin' },
};

function staticDetector(args: {
  name: string;
  protocol: ProtocolKind;
  priority: number;
  result: DetectResult;
}): ProtocolDetector {
  return {
    name: args.name,
    protocol: args.protocol,
    priority: args.priority,
    detect: () => args.result,
  };
}

/**
 * 构造一个合法的 16B+ 样本：包含 MLLP 包裹（0x0b ... 0x1c 0x0d）
 * 让 validateSample 顺利通过。
 */
function validBinarySample(seed = 0): Buffer {
  // 16 字节：前 0x0b、末 0x1c 0x0d、中间填 0x00..0xff 一段种子数据
  const head = Buffer.from([0x0b]);
  const body = Buffer.alloc(13, 0x00);
  for (let i = 0; i < 13; i++) {
    body[i] = (i * 7 + seed) & 0xff;
  }
  const tail = Buffer.from([0x1c, 0x0d]);
  return Buffer.concat([head, body, tail]);
}

describe('core/protocols/registry · edge cases', () => {
  let registry: ReturnType<typeof createProtocolRegistry>;

  beforeEach(() => {
    registry = createProtocolRegistry();
  });

  it('边界 1：多命中 conflict → selected 选 (priority, confidence, 注册顺序) 最优；其余进 candidates[]', () => {
    // 3 个探测器同时 confidence > 0，期望：
    //   selected = priority=5 (高优先级)
    //   candidates[] 长度=3，包含 3 个 detector
    registry.register(
      staticDetector({
        name: 'low-priority-hl7',
        protocol: 'hl7v2-mllp',
        priority: 100,
        result: detected(0.6, ['weak match']),
      }),
    );
    registry.register(
      staticDetector({
        name: 'high-priority-astm',
        protocol: 'astm-e1394',
        priority: 5,
        result: detected(0.7, ['strong frame match']),
      }),
    );
    registry.register(
      staticDetector({
        name: 'medium-priority-hl7',
        protocol: 'hl7v2-mllp',
        priority: 50,
        result: detected(0.85, ['strong MSH header']),
      }),
    );

    const r = registry.detectAll(baseManifest, validBinarySample());
    expect(r.selected).not.toBeNull();
    expect(r.selected?.detector).toBe('high-priority-astm');
    expect(r.candidates).toHaveLength(3);
    // 候选项顺序：priority=5 > priority=50 > priority=100
    expect(r.candidates.map((c) => c.detector)).toEqual([
      'high-priority-astm',
      'medium-priority-hl7',
      'low-priority-hl7',
    ]);
    // 全部候选项都保留 confidence > 0（用于审计与冲突诊断）
    expect(r.candidates.every((c) => c.confidence > 0)).toBe(true);
  });

  it('边界 2：单探测器抛错降级 → 其它探测器仍能胜出', () => {
    registry.register({
      name: 'broken-1',
      protocol: 'hl7v2-mllp',
      priority: 10,
      detect: () => {
        throw new Error('broken-1 exploded');
      },
    });
    registry.register({
      name: 'broken-2',
      protocol: 'astm-e1394',
      priority: 20,
      detect: () => {
        throw new Error('broken-2 exploded');
      },
    });
    registry.register(
      staticDetector({
        name: 'healthy',
        protocol: 'mqtt',
        priority: 30,
        result: detected(0.92, ['strong CONNECT header']),
      }),
    );

    const r = registry.detectAll(baseManifest, validBinarySample());
    expect(r.selected?.detector).toBe('healthy');
    expect(r.candidates).toHaveLength(3);
    // 抛错的探测器 confidence=0，hints 包含 "threw"
    const b1 = r.candidates.find((c) => c.detector === 'broken-1');
    const b2 = r.candidates.find((c) => c.detector === 'broken-2');
    expect(b1?.confidence).toBe(0);
    expect(b2?.confidence).toBe(0);
    expect(b1?.hints[0]).toMatch(/threw/);
    expect(b2?.hints[0]).toMatch(/threw/);
  });

  it('边界 3：所有探测器抛错 → 抛 ProtocolNotDetectedError 且 candidates 全部 confidence=0', () => {
    registry.register({
      name: 'b1',
      protocol: 'hl7v2-mllp',
      priority: 10,
      detect: () => {
        throw new Error('a');
      },
    });
    registry.register({
      name: 'b2',
      protocol: 'astm-e1394',
      priority: 20,
      detect: () => {
        throw new Error('b');
      },
    });
    registry.register({
      name: 'b3',
      protocol: 'mqtt',
      priority: 30,
      detect: () => {
        throw new Error('c');
      },
    });

    expect(() => registry.detectOrThrow(baseManifest, validBinarySample())).toThrow(
      ProtocolNotDetectedError,
    );

    try {
      registry.detectOrThrow(baseManifest, validBinarySample());
    } catch (err) {
      expect(err).toBeInstanceOf(ProtocolNotDetectedError);
      const e = err as ProtocolNotDetectedError;
      expect(e.asset_id).toBe('EQ-2024-0001');
      expect(e.candidates).toHaveLength(3);
      expect(e.candidates.every((c) => c.confidence === 0)).toBe(true);
    }
  });

  describe('边界 4：空 / 超短 / 纯文本样本 → 抛 InvalidSampleError', () => {
    it('4a) sample=null → InvalidSampleError(empty)', () => {
      expect(() => registry.detectOrThrow(baseManifest, null)).toThrow(InvalidSampleError);
      try {
        registry.detectOrThrow(baseManifest, null);
      } catch (err) {
        const e = err as InvalidSampleError;
        expect(e).toBeInstanceOf(ProtocolNotDetectedError);
        expect(e.invalid_reason).toBe('empty');
        expect(e.asset_id).toBe('EQ-2024-0001');
        expect(e.message).toMatch(/empty/);
      }
    });

    it('4b) sample=undefined → InvalidSampleError(empty)', () => {
      expect(() => registry.detectOrThrow(baseManifest, undefined)).toThrow(InvalidSampleError);
    });

    it('4c) sample=Buffer.alloc(0) → InvalidSampleError(empty)', () => {
      expect(() => registry.detectOrThrow(baseManifest, Buffer.alloc(0))).toThrow(
        InvalidSampleError,
      );
    });

    it('4d) sample 长度 < 16 → InvalidSampleError(too_short)', () => {
      expect(() => registry.detectOrThrow(baseManifest, Buffer.alloc(15))).toThrow(
        InvalidSampleError,
      );
      try {
        registry.detectOrThrow(baseManifest, Buffer.alloc(15));
      } catch (err) {
        const e = err as InvalidSampleError;
        expect(e.invalid_reason).toBe('too_short');
        expect(e.message).toContain('15');
      }
    });

    it('4e) sample 全是可打印 ASCII (>=16B) → InvalidSampleError(pure_text)', () => {
      const textSample = Buffer.from('this is plain text without any binary control chars');
      expect(textSample.length).toBeGreaterThanOrEqual(MIN_SAMPLE_BYTES);
      expect(() => registry.detectOrThrow(baseManifest, textSample)).toThrow(InvalidSampleError);
      try {
        registry.detectOrThrow(baseManifest, textSample);
      } catch (err) {
        const e = err as InvalidSampleError;
        expect(e.invalid_reason).toBe('pure_text');
        expect(e.message).toMatch(/printable ASCII/);
      }
    });

    it('4f) sample 含 0x0b（MLLP start）→ 通过验证（不是 pure_text）', () => {
      // 包含 0x0b 的样本，validateSample 应当放行（不是纯文本）
      const mllpSample = Buffer.alloc(20, 0x41);
      mllpSample[0] = 0x0b; // <VT> MLLP start
      mllpSample[18] = 0x1c; // <FS>
      mllpSample[19] = 0x0d; // <CR>
      // 这个探测器会返回 notDetected（没有 MSH 头），但不会因为 validateSample 抛错
      registry.register(
        staticDetector({
          name: 'no-match',
          protocol: 'hl7v2-mllp',
          priority: 10,
          result: notDetected(['no MSH header']),
        }),
      );
      // 应该抛 ProtocolNotDetectedError（来自探测器全部未命中），
      // 而不是 InvalidSampleError
      try {
        registry.detectOrThrow(baseManifest, mllpSample);
        expect.fail('should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(ProtocolNotDetectedError);
        expect(err).not.toBeInstanceOf(InvalidSampleError);
      }
    });

    it('4g) detectAll 同样执行验证（与 detectOrThrow 行为一致）', () => {
      expect(() => registry.detectAll(baseManifest, null)).toThrow(InvalidSampleError);
    });
  });

  it('边界 5：性能基准 — 5 个探测器 + 验证 + 合并，单次 detect ≤ 5ms（1000 次平均）', () => {
    // 注册 5 个常见探测器（HL7 / ASTM / DICOM / MQTT / Modbus）
    registry.register(
      staticDetector({
        name: 'hl7v2-mllp',
        protocol: 'hl7v2-mllp',
        priority: 10,
        result: detected(0.95, ['matched MSH header']),
      }),
    );
    registry.register(
      staticDetector({
        name: 'astm-e1394',
        protocol: 'astm-e1394',
        priority: 20,
        result: notDetected(['no STX frame']),
      }),
    );
    registry.register(
      staticDetector({
        name: 'dicom-dimse',
        protocol: 'dicom-dimse',
        priority: 30,
        result: notDetected(['no DICM magic']),
      }),
    );
    registry.register(
      staticDetector({
        name: 'mqtt',
        protocol: 'mqtt',
        priority: 40,
        result: notDetected(['no CONNECT header']),
      }),
    );
    registry.register(
      staticDetector({
        name: 'modbus-tcp',
        protocol: 'modbus-tcp',
        priority: 50,
        result: notDetected(['no MBAP header']),
      }),
    );

    const sample = validBinarySample(42);

    // 预热（避免 V8 JIT 编译干扰首次测量）
    for (let i = 0; i < 50; i++) {
      registry.detectAll(baseManifest, sample);
    }

    const N = 1000;
    const start = performance.now();
    for (let i = 0; i < N; i++) {
      registry.detectAll(baseManifest, sample);
    }
    const elapsedMs = performance.now() - start;
    const avgMs = elapsedMs / N;

    // 打印性能数据（vitest 失败时也会显示）
    // eslint-disable-next-line no-console
    console.log(
      `[bench] protocol-registry 1000 calls: total=${elapsedMs.toFixed(2)}ms, avg=${avgMs.toFixed(4)}ms/call`,
    );

    // 验收：平均 ≤ 5ms（含 Node.js v22 + 5 探测器静态分发）
    expect(avgMs).toBeLessThan(5);
  });
});

describe('core/protocols/registry · exports', () => {
  it('导出 MIN_SAMPLE_BYTES 常量（默认 16）', () => {
    expect(MIN_SAMPLE_BYTES).toBe(16);
  });

  it('导出 InvalidSampleError 类（继承自 ProtocolNotDetectedError）', () => {
    const e = new InvalidSampleError('EQ-2024-0001', 'empty', 'test');
    expect(e).toBeInstanceOf(ProtocolNotDetectedError);
    expect(e).toBeInstanceOf(InvalidSampleError);
    expect(e.name).toBe('InvalidSampleError');
    expect(e.invalid_reason).toBe('empty');
  });

  it('导出 DetectorAlreadyRegisteredError 类（沿用 T04）', () => {
    expect(new DetectorAlreadyRegisteredError('x').name).toBe('DetectorAlreadyRegisteredError');
  });
});
