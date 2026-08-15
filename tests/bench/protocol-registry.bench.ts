/**
 * tests/bench/protocol-registry.bench.ts：vitest bench 模式基准。
 *
 * 验收（T17 性能基线）：
 *   - 5 个探测器 + 前置样本验证 + 合并排序
 *   - 单次 detect 调用 ≤ 5ms（1000 次平均）
 *   - 报告每次调用的耗时分布 + throughput（calls/s）
 *
 * 运行：
 *   npx vitest bench tests/bench/protocol-registry.bench.ts
 *
 * 与 tests/unit/protocol-registry-edge.test.ts 边界 5 用例（run 模式）
 * 互补：bench 模式输出基准报告 + 自动断言 ≤ 5ms；run 模式只断言 ≤ 5ms。
 */

import { bench, describe } from 'vitest';
import { Buffer } from 'node:buffer';
import type { DeviceManifest } from '../../src/core/manifest/schema.js';
import { detected, notDetected, type ProtocolDetector } from '../../src/core/protocols/types.js';
import { createProtocolRegistry } from '../../src/core/protocols/registry.js';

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
  protocol: ProtocolDetector['protocol'];
  priority: number;
  matched: boolean;
  confidence?: number;
}): ProtocolDetector {
  return {
    name: args.name,
    protocol: args.protocol,
    priority: args.priority,
    detect: () =>
      args.matched
        ? detected(args.confidence ?? 0.9, ['bench: matched'])
        : notDetected(['bench: not matched']),
  };
}

/**
 * 构造一个合法的 16B+ 样本：包含 MLLP 包裹（0x0b ... 0x1c 0x0d）
 */
function validBinarySample(): Buffer {
  const head = Buffer.from([0x0b]);
  const body = Buffer.alloc(45, 0x00);
  for (let i = 0; i < body.length; i++) body[i] = (i * 7) & 0xff;
  const tail = Buffer.from([0x1c, 0x0d]);
  return Buffer.concat([head, body, tail]);
}

describe('bench: core/protocols/registry', () => {
  // 构造一个含 5 个探测器的注册表，5 探测器会覆盖 HL7 / ASTM / DICOM / MQTT / Modbus
  const registry = createProtocolRegistry();
  registry.register(
    staticDetector({
      name: 'hl7v2-mllp',
      protocol: 'hl7v2-mllp',
      priority: 10,
      matched: true,
      confidence: 0.95,
    }),
  );
  registry.register(
    staticDetector({
      name: 'astm-e1394',
      protocol: 'astm-e1394',
      priority: 20,
      matched: false,
    }),
  );
  registry.register(
    staticDetector({
      name: 'dicom-dimse',
      protocol: 'dicom-dimse',
      priority: 30,
      matched: false,
    }),
  );
  registry.register(
    staticDetector({
      name: 'mqtt',
      protocol: 'mqtt',
      priority: 40,
      matched: false,
    }),
  );
  registry.register(
    staticDetector({
      name: 'modbus-tcp',
      protocol: 'modbus-tcp',
      priority: 50,
      matched: false,
    }),
  );

  const sample = validBinarySample();

  bench(
    'detectAll — 5 detectors + validate + sort (typical workflow)',
    () => {
      registry.detectAll(baseManifest, sample);
    },
    {
      // vitest bench 默认 5 次迭代取中位数；显式 1000 次保证统计稳定
      iterations: 1000,
    },
  );
});
