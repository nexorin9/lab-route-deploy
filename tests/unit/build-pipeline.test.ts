/**
 * Build Pipeline 模块单元测试
 * 覆盖 task 6 的 4 个用例：
 *   1. 合法 manifest 产出容器配置 + snapshot hash 稳定
 *   2. 不合法 manifest 抛 BuildError（stage='validate'）
 *   3. logger 阶段顺序为 validate → freeze → generate
 *   4. 同 manifest 多次调用 hash 相同（同 frozen_at 注入）
 *
 * + 额外覆盖：每个协议的默认端口映射、容器配置结构完整性。
 */

import { describe, it, expect } from 'vitest';
import {
  BuildError,
  runEdgeBuildPipeline,
  type EdgeBuildResult,
} from '../../src/core/pipeline/build.js';
import { createInMemoryLogger } from '../../src/core/pipeline/logger.js';
import {
  defaultPortFor,
  defaultTransportFor,
  generateContainerConfig,
} from '../../src/core/pipeline/container-config.js';
import type { DeviceManifest, ProtocolKind } from '../../src/core/manifest/schema.js';

const validManifest: DeviceManifest = {
  asset_id: 'EQ-2024-0001',
  model: '临床生化分析仪-A',
  protocol: 'hl7v2-mllp',
  endpoint: {
    host: '127.0.0.1',
    port: 6661,
    transport: 'tcp',
  },
  target_system: 'LIS',
  target_adapter: 'hl7v2-mllp',
  version: '1.0.0',
  sample_payload: {
    path: 'data/samples/eq0001-normal.bin',
  },
};

describe('core/pipeline/build · 合法 manifest', () => {
  it('合法 manifest 产出容器配置 + snapshot hash 稳定', () => {
    const logger = createInMemoryLogger();
    const r: EdgeBuildResult = runEdgeBuildPipeline(validManifest, {
      protocol: 'hl7v2-mllp',
      logger,
      now: () => new Date('2025-01-01T00:00:00Z'),
    });

    expect(r.snapshot_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(r.asset_id).toBe('EQ-2024-0001');
    expect(r.protocol).toBe('hl7v2-mllp');
    expect(r.frozen_at).toBe('2025-01-01T00:00:00.000Z');
    expect(r.container_config.reference).toBe('lab-route-deploy/edge:hl7v2-mllp:1.0.0');
    expect(r.container_config.image).toBe('lab-route-deploy/edge:hl7v2-mllp');
    expect(r.container_config.tag).toBe('1.0.0');
    expect(r.container_config.env.EDGE_ASSET_ID).toBe('EQ-2024-0001');
    expect(r.container_config.env.EDGE_TARGET_SYSTEM).toBe('LIS');
    expect(r.container_config.ports.length).toBeGreaterThanOrEqual(1);
    expect(r.container_config.ports[0]?.containerPort).toBe(6661);
    expect(r.container_config.ports[0]?.protocol).toBe('hl7v2-mllp');
    expect(r.container_config.volumes.length).toBeGreaterThanOrEqual(3);
    expect(r.container_config.restart).toBe('on-failure');
  });

  it('同 manifest 多次调用 hash 稳定（hash 不依赖 frozen_at）', () => {
    const r1 = runEdgeBuildPipeline(validManifest, {
      protocol: 'hl7v2-mllp',
      now: () => new Date('2025-01-01T00:00:00Z'),
    });
    const r2 = runEdgeBuildPipeline(validManifest, {
      protocol: 'hl7v2-mllp',
      now: () => new Date('2099-12-31T23:59:59Z'),
    });
    expect(r1.snapshot_hash).toBe(r2.snapshot_hash);
  });

  it('字段值不同则 hash 不同', () => {
    const r1 = runEdgeBuildPipeline(validManifest, { protocol: 'hl7v2-mllp' });
    const r2 = runEdgeBuildPipeline({ ...validManifest, version: '1.0.1' }, {
      protocol: 'hl7v2-mllp',
    });
    expect(r1.snapshot_hash).not.toBe(r2.snapshot_hash);
  });
});

describe('core/pipeline/build · 不合法 manifest', () => {
  it('非法 asset_id 抛 BuildError stage=validate', () => {
    const logger = createInMemoryLogger();
    expect(() =>
      runEdgeBuildPipeline({ ...validManifest, asset_id: 'BAD' }, {
        protocol: 'hl7v2-mllp',
        logger,
      }),
    ).toThrow(BuildError);

    try {
      runEdgeBuildPipeline({ ...validManifest, asset_id: 'BAD' }, {
        protocol: 'hl7v2-mllp',
        logger,
      });
    } catch (e) {
      expect(e).toBeInstanceOf(BuildError);
      expect((e as BuildError).stage).toBe('validate');
    }

    // 验证 logger 记录了 error 事件
    const errors = logger.byStage('validate').filter((e) => e.level === 'error');
    expect(errors.length).toBeGreaterThanOrEqual(1);
  });

  it('非法 protocol 字段抛 BuildError stage=validate', () => {
    expect(() =>
      runEdgeBuildPipeline({ ...validManifest, protocol: 'foo-bar' as unknown as ProtocolKind }, {
        protocol: 'hl7v2-mllp',
      }),
    ).toThrow(BuildError);
  });

  it('缺 sample_payload 抛 BuildError stage=validate', () => {
    expect(() =>
      runEdgeBuildPipeline({ ...validManifest, sample_payload: {} }, {
        protocol: 'hl7v2-mllp',
      }),
    ).toThrow(BuildError);
  });
});

describe('core/pipeline/build · logger 阶段顺序', () => {
  it('阶段顺序为 validate → freeze → generate（合法 manifest）', () => {
    const logger = createInMemoryLogger();
    runEdgeBuildPipeline(validManifest, { protocol: 'hl7v2-mllp', logger });

    const stages = logger.entries().map((e) => `${e.level}:${e.stage}`);
    // 期望至少包含：info:validate(ok) → info:freeze(ok) → info:generate(ok)
    // （start 不计数在断言里，但保证顺序）
    const infoStages = logger
      .entries()
      .filter((e) => e.level === 'info')
      .map((e) => e.stage);

    // validate 应出现在 freeze 之前
    const validateIdx = infoStages.indexOf('validate');
    const freezeIdx = infoStages.indexOf('freeze');
    const generateIdx = infoStages.indexOf('generate');

    expect(validateIdx).toBeGreaterThanOrEqual(0);
    expect(freezeIdx).toBeGreaterThan(validateIdx);
    expect(generateIdx).toBeGreaterThan(freezeIdx);

    // 每个阶段的 info 数 ≥ 1（start + ok）
    expect(logger.byStage('validate').filter((e) => e.level === 'info').length).toBeGreaterThanOrEqual(2);
    expect(logger.byStage('freeze').filter((e) => e.level === 'info').length).toBeGreaterThanOrEqual(2);
    expect(logger.byStage('generate').filter((e) => e.level === 'info').length).toBeGreaterThanOrEqual(2);

    // 验证 stages 数组顺序
    expect(stages).toContain('info:validate');
    expect(stages).toContain('info:freeze');
    expect(stages).toContain('info:generate');
  });

  it('非法 manifest 在 validate 阶段记录 error 并抛错', () => {
    const logger = createInMemoryLogger();
    try {
      runEdgeBuildPipeline({ ...validManifest, asset_id: 'BAD' }, {
        protocol: 'hl7v2-mllp',
        logger,
      });
    } catch {
      // expected
    }

    const validateErrors = logger.byStage('validate').filter((e) => e.level === 'error');
    expect(validateErrors.length).toBe(1);

    // freeze / generate 不应被执行
    expect(logger.byStage('freeze').length).toBe(0);
    expect(logger.byStage('generate').length).toBe(0);
  });
});

describe('core/pipeline/container-config', () => {
  it('5 个协议默认端口与文档一致', () => {
    expect(defaultPortFor('hl7v2-mllp')).toBe(6661);
    expect(defaultPortFor('astm-e1394')).toBe(5000);
    expect(defaultPortFor('dicom-dimse')).toBe(11112);
    expect(defaultPortFor('mqtt')).toBe(1883);
    expect(defaultPortFor('modbus-tcp')).toBe(502);
  });

  it('5 个协议默认传输方式为 tcp', () => {
    for (const p of ['hl7v2-mllp', 'astm-e1394', 'dicom-dimse', 'mqtt', 'modbus-tcp'] as const) {
      expect(defaultTransportFor(p)).toBe('tcp');
    }
  });

  it('生成的容器配置包含环境变量端点 + 目标系统', () => {
    const cfg = generateContainerConfig(validManifest, 'hl7v2-mllp');
    expect(cfg.env.EDGE_DEVICE_HOST).toBe('127.0.0.1');
    expect(cfg.env.EDGE_DEVICE_PORT).toBe('6661');
    expect(cfg.env.EDGE_TARGET_SYSTEM).toBe('LIS');
    expect(cfg.env.EDGE_TARGET_ADAPTER).toBe('hl7v2-mllp');
    expect(cfg.env.EDGE_MANIFEST_VERSION).toBe('1.0.0');
  });

  it('manifest.endpoint.port 与协议默认一致时不重复暴露端口', () => {
    const cfg = generateContainerConfig(validManifest, 'hl7v2-mllp');
    // HL7 v2 MLLP 默认 6661，manifest 也是 6661
    expect(cfg.ports.length).toBe(1);
    expect(cfg.ports[0]?.containerPort).toBe(6661);
  });

  it('manifest.endpoint.port 与协议默认不一致时同时暴露两个端口', () => {
    const cfg = generateContainerConfig(
      { ...validManifest, endpoint: { ...validManifest.endpoint, port: 9999 } },
      'hl7v2-mllp',
    );
    expect(cfg.ports.length).toBe(2);
    const ports = cfg.ports.map((p) => p.containerPort).sort();
    expect(ports).toEqual([6661, 9999]);
  });

  it('挂载点包含 sample / config / audit-log / snapshot 四个用途', () => {
    const cfg = generateContainerConfig(validManifest, 'hl7v2-mllp');
    const purposes = cfg.volumes.map((v) => v.purpose).sort();
    expect(purposes).toEqual(['audit-log', 'config', 'sample', 'snapshot']);
  });
});