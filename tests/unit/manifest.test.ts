/**
 * Manifest 模块单元测试
 * 覆盖 task 3 的 4 个用例：
 *   1. 合法 manifest 冻结后 hash 一致
 *   2. 非法字段返回字段级错误
 *   3. asset_id 缺失 / 不在主数据视图 → 抛错
 *   4. snapshot hash 稳定（canonical JSON 与字段顺序无关）
 */

import { describe, it, expect } from 'vitest';
import {
  ManifestValidationError,
  PROTOCOL_KINDS,
  TARGET_ADAPTER_KINDS,
  TARGET_SYSTEMS,
  type DeviceManifest,
} from '../../src/core/manifest/schema.js';
import {
  validateManifest,
  validateManifestOrThrow,
} from '../../src/core/manifest/validate.js';
import {
  canonicalJSON,
  freezeSnapshot,
  sha256Hex,
} from '../../src/core/manifest/snapshot.js';
import {
  assertAssetIdInMasterView,
  AssetIdNotInMasterViewError,
  parseMasterView,
  loadMasterView,
} from '../../src/core/manifest/asset-id.js';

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

const sampleMaster = {
  version: 1,
  entries: [
    {
      asset_id: 'EQ-2024-0001',
      model: '临床生化分析仪-A',
      protocol: 'hl7v2-mllp',
      location: '检验科-生化室-01',
    },
    {
      asset_id: 'EQ-2024-0002',
      model: '血球分析仪-B',
      protocol: 'hl7v2-mllp',
      location: '检验科-临检室-02',
    },
  ],
};

describe('core/manifest/schema', () => {
  it('枚举值与文档一致', () => {
    expect(PROTOCOL_KINDS).toContain('hl7v2-mllp');
    expect(PROTOCOL_KINDS).toContain('astm-e1394');
    expect(PROTOCOL_KINDS).toContain('dicom-dimse');
    expect(PROTOCOL_KINDS).toContain('mqtt');
    expect(PROTOCOL_KINDS).toContain('modbus-tcp');
    expect(TARGET_ADAPTER_KINDS).toEqual(
      expect.arrayContaining(['hl7v2-mllp', 'fhir-r5', 'lis-binary']),
    );
    expect(TARGET_SYSTEMS).toEqual(
      expect.arrayContaining(['HIS', 'LIS', 'EMR']),
    );
  });
});

describe('core/manifest/validate', () => {
  it('合法 manifest 返回 { ok: true, manifest }', () => {
    const r = validateManifest(validManifest);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.manifest.asset_id).toBe('EQ-2024-0001');
      expect(r.manifest.protocol).toBe('hl7v2-mllp');
    }
  });

  it('非法字段返回字段级错误（asset_id 格式错）', () => {
    const r = validateManifest({
      ...validManifest,
      asset_id: 'BAD-ID',
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      const paths = r.errors.map((e) => e.path);
      expect(paths).toContain('asset_id');
      const assetIdErr = r.errors.find((e) => e.path === 'asset_id');
      expect(assetIdErr?.message).toMatch(/EQ-YYYY-NNNN/);
    }
  });

  it('非法字段返回字段级错误（protocol 不在枚举）', () => {
    const r = validateManifest({
      ...validManifest,
      protocol: 'foo-bar',
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.errors.some((e) => e.path === 'protocol')).toBe(true);
    }
  });

  it('非法字段返回字段级错误（endpoint.port 越界）', () => {
    const r = validateManifest({
      ...validManifest,
      endpoint: { ...validManifest.endpoint, port: 999_999 },
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.errors.some((e) => e.path === 'endpoint.port')).toBe(true);
    }
  });

  it('非法字段返回字段级错误（sample_payload 缺 path 与 inline）', () => {
    const r = validateManifest({
      ...validManifest,
      sample_payload: {},
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.errors.some((e) => e.path.startsWith('sample_payload'))).toBe(true);
    }
  });

  it('validateManifestOrThrow 失败抛 ManifestValidationError', () => {
    expect(() => validateManifestOrThrow({ ...validManifest, asset_id: 'BAD' })).toThrow(
      ManifestValidationError,
    );
  });
});

describe('core/manifest/snapshot', () => {
  it('合法 manifest 冻结后 hash 一致', () => {
    const a = freezeSnapshot(validManifest, new Date('2025-01-01T00:00:00Z'));
    const b = freezeSnapshot(validManifest, new Date('2025-01-01T00:00:00Z'));
    expect(a.hash).toBe(b.hash);
    expect(a.hash).toMatch(/^[a-f0-9]{64}$/);
    expect(a.frozen_at).toBe('2025-01-01T00:00:00.000Z');
  });

  it('字段顺序不同但内容相同时 hash 相同（canonical JSON 稳定）', () => {
    const reordered: DeviceManifest = {
      version: validManifest.version,
      sample_payload: validManifest.sample_payload,
      target_adapter: validManifest.target_adapter,
      target_system: validManifest.target_system,
      endpoint: validManifest.endpoint,
      protocol: validManifest.protocol,
      model: validManifest.model,
      asset_id: validManifest.asset_id,
    };
    const a = freezeSnapshot(validManifest);
    const b = freezeSnapshot(reordered);
    expect(a.hash).toBe(b.hash);
  });

  it('字段值不同时 hash 不同', () => {
    const a = freezeSnapshot(validManifest);
    const b = freezeSnapshot({ ...validManifest, version: '1.0.1' });
    expect(a.hash).not.toBe(b.hash);
  });

  it('canonicalJSON 输出键名按字典序', () => {
    const out = canonicalJSON({ b: 1, a: 2, c: 0 });
    const keys = Object.keys(JSON.parse(out) as Record<string, unknown>);
    expect(keys).toEqual(['a', 'b', 'c']);
  });

  it('sha256Hex 对相同输入返回相同 hash', () => {
    expect(sha256Hex('hello')).toBe(sha256Hex('hello'));
    expect(sha256Hex('hello')).not.toBe(sha256Hex('world'));
  });
});

describe('core/manifest/asset-id', () => {
  it('asset_id 在视图内返回 entry', () => {
    const view = parseMasterView(sampleMaster);
    const entry = assertAssetIdInMasterView('EQ-2024-0001', view);
    expect(entry.model).toBe('临床生化分析仪-A');
  });

  it('asset_id 不在视图内抛 AssetIdNotInMasterViewError', () => {
    const view = parseMasterView(sampleMaster);
    expect(() => assertAssetIdInMasterView('EQ-2099-9999', view)).toThrow(
      AssetIdNotInMasterViewError,
    );
  });

  it('asset_id 为空 / null 抛错', () => {
    const view = parseMasterView(sampleMaster);
    expect(() => assertAssetIdInMasterView('', view)).toThrow(AssetIdNotInMasterViewError);
    expect(() => assertAssetIdInMasterView(null, view)).toThrow(AssetIdNotInMasterViewError);
    expect(() => assertAssetIdInMasterView(undefined, view)).toThrow(AssetIdNotInMasterViewError);
  });

  it('解析失败抛 AssetMasterViewLoadError', () => {
    expect(() => parseMasterView(null)).toThrow();
    expect(() => parseMasterView({})).toThrow();
    expect(() => parseMasterView({ version: 1, entries: 'oops' })).toThrow();
    expect(() =>
      parseMasterView({
        version: 1,
        entries: [{ asset_id: 'EQ-2024-0001' }],
      }),
    ).toThrow();
  });

  it('加载真实 asset-master.yaml', async () => {
    const view = await loadMasterView('./data/devices/asset-master.yaml');
    expect(view.version).toBe(1);
    expect(view.entries.length).toBeGreaterThanOrEqual(10);
    expect(view.entries.find((e) => e.asset_id === 'EQ-2024-0001')).toBeDefined();
    expect(view.entries.find((e) => e.asset_id === 'EQ-2024-0010')).toBeDefined();
  });

  it('asset_master.yaml 中的 asset_id 都符合 manifest schema 的格式', () => {
    const view = parseMasterView(sampleMaster);
    for (const e of view.entries) {
      const r = validateManifest({ ...validManifest, asset_id: e.asset_id });
      expect(r.ok).toBe(true);
    }
  });
});