/**
 * 协议探测器注册表单元测试。
 *
 * 覆盖 task 4 的 4 个用例：
 *   1. 单命中：返回 selected=该候选
 *   2. 多命中按优先级：priority 小的胜出
 *   3. 并列（priority 与 confidence 都相同）按注册顺序
 *   4. 无命中：抛 ProtocolNotDetectedError
 *
 * 额外覆盖（健壮性）：
 *   - 探测器抛错降级为未命中，不影响其他探测器
 *   - 同名 register 抛 DetectorAlreadyRegisteredError
 *   - unregister 闭包可撤销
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

/**
 * 构造一个静态探测器（直接返回固定结果），便于测试合并规则。
 */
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
 * 构造一个合法的 16B+ 样本：含 MLLP 包裹（0x0b ... 0x1c 0x0d），通过
 * T17 新增的 validateSample 前置检查（既有 16 字节最短 + 非全可打印 ASCII）。
 */
function validBinarySample(): Buffer {
  const head = Buffer.from([0x0b]);
  const body = Buffer.from('MSH|^~\\&|IMMUNO|VAL|EMR|HIS|2024');
  const tail = Buffer.from([0x1c, 0x0d]);
  return Buffer.concat([head, body, tail]);
}

describe('core/protocols/registry', () => {
  let registry: ReturnType<typeof createProtocolRegistry>;

  beforeEach(() => {
    registry = createProtocolRegistry();
  });

  it('用例 1：单命中 → selected 等于该候选', () => {
    registry.register(
      staticDetector({
        name: 'hl7v2-detector',
        protocol: 'hl7v2-mllp',
        priority: 10,
        result: detected(0.95, ['matched MSH header']),
      }),
    );

    const r = registry.detectAll(baseManifest, validBinarySample());
    expect(r.selected).not.toBeNull();
    expect(r.selected?.protocol).toBe('hl7v2-mllp');
    expect(r.selected?.confidence).toBeCloseTo(0.95, 5);
    expect(r.selected?.hints).toContain('matched MSH header');
  });

  it('用例 2：多命中按优先级（priority 数字小者优先）', () => {
    // 两个探测器 confidence 相同；priority 不同
    registry.register(
      staticDetector({
        name: 'weak-dicom',
        protocol: 'dicom-dimse',
        priority: 100,
        result: detected(0.8, ['weak port-based guess']),
      }),
    );
    registry.register(
      staticDetector({
        name: 'strong-hl7v2',
        protocol: 'hl7v2-mllp',
        priority: 10,
        result: detected(0.8, ['matched MSH header']),
      }),
    );

    const r = registry.detectAll(baseManifest, validBinarySample());
    expect(r.selected?.protocol).toBe('hl7v2-mllp');
    expect(r.selected?.detector).toBe('strong-hl7v2');
    expect(r.candidates).toHaveLength(2);
  });

  it('用例 2b：优先级相同时按 confidence 降序', () => {
    registry.register(
      staticDetector({
        name: 'low-conf',
        protocol: 'astm-e1394',
        priority: 50,
        result: detected(0.6, ['weak frame match']),
      }),
    );
    registry.register(
      staticDetector({
        name: 'high-conf',
        protocol: 'hl7v2-mllp',
        priority: 50,
        result: detected(0.95, ['strong MSH header']),
      }),
    );

    const r = registry.detectAll(baseManifest, validBinarySample());
    expect(r.selected?.protocol).toBe('hl7v2-mllp');
    expect(r.selected?.detector).toBe('high-conf');
  });

  it('用例 3：priority + confidence 并列时按注册顺序', () => {
    registry.register(
      staticDetector({
        name: 'first-registered',
        protocol: 'astm-e1394',
        priority: 50,
        result: detected(0.8, ['ASTM frame candidate']),
      }),
    );
    registry.register(
      staticDetector({
        name: 'second-registered',
        protocol: 'hl7v2-mllp',
        priority: 50,
        result: detected(0.8, ['HL7 frame candidate']),
      }),
    );

    const r = registry.detectAll(baseManifest, validBinarySample());
    expect(r.selected?.detector).toBe('first-registered');
    expect(r.selected?.protocol).toBe('astm-e1394');
  });

  it('用例 4：无命中 → detectOrThrow 抛 ProtocolNotDetectedError', () => {
    registry.register(
      staticDetector({
        name: 'never-matches',
        protocol: 'hl7v2-mllp',
        priority: 10,
        result: notDetected(['no MSH header']),
      }),
    );

    expect(() => registry.detectOrThrow(baseManifest, validBinarySample())).toThrow(
      ProtocolNotDetectedError,
    );

    try {
      registry.detectOrThrow(baseManifest, validBinarySample());
    } catch (err) {
      expect(err).toBeInstanceOf(ProtocolNotDetectedError);
      const e = err as ProtocolNotDetectedError;
      expect(e.asset_id).toBe('EQ-2024-0001');
      expect(e.candidates).toHaveLength(1);
      expect(e.candidates[0].confidence).toBe(0);
    }
  });

  it('健壮性：单探测器抛错 → 降级未命中，不影响其他探测器', () => {
    registry.register({
      name: 'broken-detector',
      protocol: 'hl7v2-mllp',
      priority: 10,
      detect: () => {
        throw new Error('boom');
      },
    });
    registry.register(
      staticDetector({
        name: 'healthy-detector',
        protocol: 'hl7v2-mllp',
        priority: 20,
        result: detected(0.9, ['healthy']),
      }),
    );

    const r = registry.detectAll(baseManifest, validBinarySample());
    expect(r.selected?.detector).toBe('healthy-detector');
    // 抛出异常的探测器仍出现在 candidates 中，但 confidence=0
    const broken = r.candidates.find((c) => c.detector === 'broken-detector');
    expect(broken).toBeDefined();
    expect(broken?.confidence).toBe(0);
    expect(broken?.hints[0]).toMatch(/threw/);
  });

  it('健壮性：所有探测器抛错 → 抛 ProtocolNotDetectedError 且 candidates 全部 confidence=0', () => {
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

    expect(() => registry.detectOrThrow(baseManifest, validBinarySample())).toThrow(
      ProtocolNotDetectedError,
    );
    const { candidates } = registry.detectAll(baseManifest, validBinarySample());
    expect(candidates).toHaveLength(2);
    expect(candidates.every((c) => c.confidence === 0)).toBe(true);
  });

  it('同名注册抛 DetectorAlreadyRegisteredError', () => {
    registry.register(
      staticDetector({
        name: 'dup',
        protocol: 'hl7v2-mllp',
        priority: 10,
        result: detected(0.9),
      }),
    );
    expect(() =>
      registry.register(
        staticDetector({
          name: 'dup',
          protocol: 'hl7v2-mllp',
          priority: 20,
          result: detected(0.5),
        }),
      ),
    ).toThrow(DetectorAlreadyRegisteredError);
  });

  it('unregister 闭包可撤销注册', () => {
    const unregister = registry.register(
      staticDetector({
        name: 'tmp',
        protocol: 'hl7v2-mllp',
        priority: 10,
        result: detected(0.9),
      }),
    );
    expect(registry.list()).toHaveLength(1);
    unregister();
    expect(registry.list()).toHaveLength(0);
  });

  it('空注册表 → detectAll 返回 selected=null；detectOrThrow 抛 ProtocolNotDetectedError', () => {
    const r = registry.detectAll(baseManifest, validBinarySample());
    expect(r.selected).toBeNull();
    expect(r.candidates).toHaveLength(0);
    expect(() => registry.detectOrThrow(baseManifest, validBinarySample())).toThrow(
      ProtocolNotDetectedError,
    );
  });

  it('list() 返回只读快照（外部 push/splice 不影响内部）', () => {
    registry.register(
      staticDetector({
        name: 'only',
        protocol: 'hl7v2-mllp',
        priority: 10,
        result: detected(0.9),
      }),
    );
    const list = registry.list();
    expect(list).toHaveLength(1);
    expect(() => {
      (list as unknown as ProtocolDetector[]).push({} as ProtocolDetector);
    }).toThrow();
    expect(registry.list()).toHaveLength(1);
  });
});

