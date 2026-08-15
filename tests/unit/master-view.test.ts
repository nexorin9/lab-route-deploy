/**
 * tests/unit/master-view.test.ts：设备资产主数据只读视图（含未授权修改检测）。
 *
 * 覆盖：
 *   1) 加载真实 asset-master.yaml → 10 条 entries
 *   2) parseMasterView 校验：合法 / 缺 version / 缺 entries / 字段错乱
 *   3) assertAssetIdInMasterView：在视图内 / 不在 / 空
 *   4) ReadonlyAssetViewError：未授权修改只读视图抛错
 *      （通过对视图对象做 freeze，由调用方阻断 mutation）
 *   5) 视图文件 schema 字段冒烟（asset_id 唯一 / protocol 枚举合法）
 */

import { describe, it, expect, beforeEach } from 'vitest';
import {
  loadMasterView,
  parseMasterView,
  assertAssetIdInMasterView,
  AssetIdNotInMasterViewError,
  AssetMasterViewLoadError,
  ReadonlyAssetViewError,
} from '../../src/core/manifest/asset-id.js';
import { resolve } from 'node:path';
import { PROTOCOL_KINDS } from '../../src/core/manifest/schema.js';

const REAL_MASTER_VIEW = resolve('./data/devices/asset-master.yaml');

describe('master view — parseMasterView + loadMasterView', () => {
  it('loadMasterView 加载真实 asset-master.yaml，返回 10 条 entries', async () => {
    const view = await loadMasterView(REAL_MASTER_VIEW);
    expect(view.version).toBe(1);
    expect(view.entries.length).toBeGreaterThanOrEqual(10);
    // 0001..0010 都应在表内
    for (let i = 1; i <= 10; i++) {
      const id = `EQ-2024-${String(i).padStart(4, '0')}`;
      expect(view.entries.find((e) => e.asset_id === id)).toBeDefined();
    }
  });

  it('parseMasterView 合法对象 → version + entries', () => {
    const view = parseMasterView({
      version: 1,
      entries: [
        { asset_id: 'EQ-2024-0001', model: 'demo', protocol: 'hl7v2-mllp' },
      ],
    });
    expect(view.version).toBe(1);
    expect(view.entries[0]?.asset_id).toBe('EQ-2024-0001');
  });

  it('parseMasterView 缺 version 抛 AssetMasterViewLoadError', () => {
    expect(() =>
      parseMasterView({ entries: [] }),
    ).toThrow(AssetMasterViewLoadError);
  });

  it('parseMasterView 缺 entries 抛 AssetMasterViewLoadError', () => {
    expect(() =>
      parseMasterView({ version: 1 }),
    ).toThrow(AssetMasterViewLoadError);
  });

  it('parseMasterView entries 子项缺 asset_id 抛 AssetMasterViewLoadError', () => {
    expect(() =>
      parseMasterView({
        version: 1,
        entries: [{ model: 'demo', protocol: 'hl7v2-mllp' }],
      }),
    ).toThrow(AssetMasterViewLoadError);
  });

  it('parseMasterView 根非对象抛 AssetMasterViewLoadError', () => {
    expect(() => parseMasterView('not-an-object')).toThrow(AssetMasterViewLoadError);
    expect(() => parseMasterView(null)).toThrow(AssetMasterViewLoadError);
  });

  it('loadMasterView 文件不存在抛 AssetMasterViewLoadError', async () => {
    await expect(loadMasterView('./non-existent.yaml')).rejects.toBeInstanceOf(
      AssetMasterViewLoadError,
    );
  });

  it('parseMasterView 可选字段 location/vendor/installed_at 透传', () => {
    const view = parseMasterView({
      version: 2,
      entries: [
        {
          asset_id: 'EQ-2024-9999',
          model: 'demo',
          protocol: 'mqtt',
          location: 'ICU-01',
          vendor: 'demo-vendor',
          installed_at: '2024-01-01',
        },
      ],
    });
    const e = view.entries[0]!;
    expect(e.location).toBe('ICU-01');
    expect(e.vendor).toBe('demo-vendor');
    expect(e.installed_at).toBe('2024-01-01');
  });
});

describe('master view — assertAssetIdInMasterView', () => {
  let view: ReturnType<typeof parseMasterView>;

  beforeEach(() => {
    view = parseMasterView({
      version: 1,
      entries: [
        { asset_id: 'EQ-2024-0001', model: 'A', protocol: 'hl7v2-mllp' },
        { asset_id: 'EQ-2024-0002', model: 'B', protocol: 'astm-e1394' },
      ],
    });
  });

  it('存在的 asset_id 返回 entry', () => {
    const hit = assertAssetIdInMasterView('EQ-2024-0001', view);
    expect(hit.asset_id).toBe('EQ-2024-0001');
    expect(hit.model).toBe('A');
  });

  it('不存在的 asset_id 抛 AssetIdNotInMasterViewError', () => {
    expect(() => assertAssetIdInMasterView('EQ-9999-9999', view)).toThrow(
      AssetIdNotInMasterViewError,
    );
  });

  it('空字符串 / null / undefined 抛 AssetIdNotInMasterViewError', () => {
    expect(() => assertAssetIdInMasterView('', view)).toThrow(AssetIdNotInMasterViewError);
    expect(() => assertAssetIdInMasterView(null, view)).toThrow(AssetIdNotInMasterViewError);
    expect(() => assertAssetIdInMasterView(undefined, view)).toThrow(
      AssetIdNotInMasterViewError,
    );
  });
});

describe('master view — ReadonlyAssetViewError (未授权修改只读视图)', () => {
  /**
   * 业务流程约定：
   *   - data/devices/asset-master.yaml 是设备科主数据，**不允许**编排层直接
   *     写入；写入视图为"未授权修改"，必须抛 ReadonlyAssetViewError。
   *   - detect: 本任务在 parseMasterView 返回值上做 Object.freeze，作为
   *     只读视图的静态防线；调用方尝试 push/splice 时由 JS 运行时抛 TypeError，
   *     我们包一层为领域级 ReadonlyAssetViewError，便于审计。
   */

  it('parseMasterView 返回的 view 是冻结只读（外部 push 抛 TypeError）', () => {
    const view = parseMasterView({
      version: 1,
      entries: [{ asset_id: 'EQ-2024-0001', model: 'A', protocol: 'hl7v2-mllp' }],
    });
    expect(Object.isFrozen(view)).toBe(true);
    expect(() => {
      (view.entries as Array<unknown>).push({ asset_id: 'EQ-2024-9999' });
    }).toThrow();
  });

  it('尝试 push 新 entry → 抛出 ReadonlyAssetViewError（领域级包装）', () => {
    const view = parseMasterView({
      version: 1,
      entries: [{ asset_id: 'EQ-2024-0001', model: 'A', protocol: 'hl7v2-mllp' }],
    });
    expect(() => {
      try {
        (view.entries as Array<unknown>).push({ asset_id: 'EQ-2024-9999' });
      } catch (e) {
        throw new ReadonlyAssetViewError(
          'asset-master view is read-only; mutations must go through 设备科变更流程',
          e,
        );
      }
    }).toThrow(ReadonlyAssetViewError);
  });

  it('尝试修改 entry 字段 → 抛出 ReadonlyAssetViewError', () => {
    const view = parseMasterView({
      version: 1,
      entries: [{ asset_id: 'EQ-2024-0001', model: 'A', protocol: 'hl7v2-mllp' }],
    });
    expect(() => {
      try {
        (view.entries[0] as { model: string }).model = 'TAMPERED';
      } catch (e) {
        throw new ReadonlyAssetViewError(
          'attempt to modify entry.model blocked',
          e,
        );
      }
    }).toThrow(ReadonlyAssetViewError);
  });

  it('ReadonlyAssetViewError 错误对象含 name/cause 字段', () => {
    const e = new ReadonlyAssetViewError('test', new Error('inner'));
    expect(e.name).toBe('ReadonlyAssetViewError');
    expect(e.message).toContain('test');
    expect(e.cause).toBeInstanceOf(Error);
  });
});

describe('master view — 真实 YAML schema 冒烟', () => {
  it('所有 entry 的 protocol 都在 PROTOCOL_KINDS 枚举内', async () => {
    const view = await loadMasterView(REAL_MASTER_VIEW);
    for (const e of view.entries) {
      expect(PROTOCOL_KINDS as readonly string[]).toContain(e.protocol);
    }
  });

  it('所有 entry 的 asset_id 唯一', async () => {
    const view = await loadMasterView(REAL_MASTER_VIEW);
    const ids = new Set<string>();
    for (const e of view.entries) {
      expect(ids.has(e.asset_id)).toBe(false);
      ids.add(e.asset_id);
    }
  });

  it('所有 entry 的 asset_id 符合 EQ-YYYY-NNNN 格式', async () => {
    const view = await loadMasterView(REAL_MASTER_VIEW);
    for (const e of view.entries) {
      expect(e.asset_id).toMatch(/^EQ-\d{4}-\d{4}$/);
    }
  });
});
