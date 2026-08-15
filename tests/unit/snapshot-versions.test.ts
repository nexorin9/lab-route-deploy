/**
 * snapshot-versions.test.ts：T23 snapshot 哈希持久化与版本链单元测试。
 *
 * 覆盖：
 *   1) writeSnapshotVersion：写入后 UNIQUE(asset_id, hash) 幂等（同 hash 返回旧行）
 *   2) 同 manifest 多次 freeze 哈希相同 → 幂等成功
 *   3) markStable / markUnstable 状态切换
 *   4) listStableVersions 按 frozen_at DESC 排序
 *   5) getParentHash 沿 parent_hash 链查询
 *   6) findPreviousStableSnapshot 沿 parent_hash 链回退到上一稳定版
 *   7) hash 校验：非法 hash 抛 InvalidSnapshotHashError
 *   8) parent_hash 必须存在；不存在抛 SnapshotVersionError
 *   9) SampshotVersions 集成 rollback：rollback 沿 parent_hash 链
 *  10) parent_hash 链空（首版部署）→ 降级 v1 通过 deployment_audit
 *
 * 测试 DB 使用 ':memory:'，每个 describe 用 beforeEach 重置。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  openLedgerDb,
  closeLedgerDb,
  truncateAllTables,
  type DbHandle,
} from '../../src/core/ledger/db.js';
import {
  AuditService,
  InvalidSnapshotHashError,
} from '../../src/core/ledger/audit.js';
import {
  SnapshotVersions,
  SnapshotVersionError,
  type SnapshotVersionRow,
} from '../../src/core/ledger/snapshot-versions.js';
import {
  RollbackService,
  NoPreviousSnapshotError,
} from '../../src/core/ledger/rollback.js';

const FIXED_NOW = new Date('2026-08-15T12:00:00.000Z');

function clockAt(d: Date): () => Date {
  return () => new Date(d);
}

function clockAfter(d: Date, offsetMs: number): () => Date {
  return () => new Date(d.getTime() + offsetMs);
}

/** 测试用 manifest JSON（脱敏） */
function makeManifestJson(assetId: string, version: string): string {
  return JSON.stringify({
    asset_id: assetId,
    version,
    model: 'TEST-MODEL',
    protocol: 'hl7v2-mllp',
    endpoint: { host: '127.0.0.1', port: 6661 },
    target_system: 'HIS',
    target_adapter: 'hl7v2-mllp',
    sample_payload: { path: `<EXAMPLE_SAMPLE_${assetId}>` },
  });
}

/** 64 字符小写十六进制 hash */
function fakeHash(seed: number): string {
  const hex = (seed * 2654435761).toString(16).padStart(8, '0');
  // 重复到 64 字符
  return (hex + hex + hex + hex + hex + hex + hex + hex).slice(0, 64);
}

describe('T23 · snapshot_versions', () => {
  let db: DbHandle;
  let audit: AuditService;
  let versions: SnapshotVersions;

  beforeEach(() => {
    db = openLedgerDb({ path: ':memory:' });
    audit = new AuditService({ db, now: clockAt(FIXED_NOW) });
    versions = new SnapshotVersions({ db, now: clockAt(FIXED_NOW) });
  });

  afterEach(() => {
    closeLedgerDb(db);
  });

  describe('writeSnapshotVersion', () => {
    it('写入一行并能 readByHash 读出', () => {
      const hash = fakeHash(1);
      const row = versions.writeSnapshotVersion({
        asset_id: 'EQ-2024-0001',
        hash,
        manifest_json: makeManifestJson('EQ-2024-0001', '1.0.0'),
        frozen_at: FIXED_NOW.toISOString(),
      });
      expect(row.asset_id).toBe('EQ-2024-0001');
      expect(row.hash).toBe(hash);
      expect(row.parent_hash).toBeNull();
      expect(row.is_stable).toBe(0);
      expect(row.frozen_at).toBe(FIXED_NOW.toISOString());

      const read = versions.readByHash('EQ-2024-0001', hash);
      expect(read).toEqual(row);
    });

    it('同 (asset_id, hash) 二次写入幂等（UNIQUE 冲突视为成功）', () => {
      const hash = fakeHash(2);
      const first = versions.writeSnapshotVersion({
        asset_id: 'EQ-2024-0001',
        hash,
        manifest_json: makeManifestJson('EQ-2024-0001', '1.0.0'),
      });
      const second = versions.writeSnapshotVersion({
        asset_id: 'EQ-2024-0001',
        hash,
        manifest_json: makeManifestJson('EQ-2024-0001', '1.0.0-modified'),
        // 二次写入尝试改 manifest_json → 实际应返回旧行（不更新）
      });
      expect(second.id).toBe(first.id);
      expect(second.manifest_json).toBe(first.manifest_json);
    });

    it('同 manifest 多次 freeze 哈希相同 → 幂等成功（hash 接管幂等）', () => {
      // 模拟编排层 freezeSameManifest 多次：多次调用 writeSnapshotVersion 应只写一次
      const hash = fakeHash(3);
      let writtenCount = 0;
      for (let i = 0; i < 5; i++) {
        versions.writeSnapshotVersion({
          asset_id: 'EQ-2024-0001',
          hash,
          manifest_json: makeManifestJson('EQ-2024-0001', '1.0.0'),
        });
        writtenCount++;
      }
      // 5 次调用都幂等成功
      expect(writtenCount).toBe(5);
      const all = versions.listAllVersions('EQ-2024-0001');
      expect(all).toHaveLength(1);
      expect(all[0]!.hash).toBe(hash);
    });

    it('非法 hash 抛 InvalidSnapshotHashError', () => {
      expect(() =>
        versions.writeSnapshotVersion({
          asset_id: 'EQ-2024-0001',
          hash: 'too_short',
          manifest_json: '{}',
        }),
      ).toThrow(InvalidSnapshotHashError);
    });

    it('parent_hash 指向不存在的行 → 抛 SnapshotVersionError', () => {
      expect(() =>
        versions.writeSnapshotVersion({
          asset_id: 'EQ-2024-0001',
          hash: fakeHash(4),
          manifest_json: makeManifestJson('EQ-2024-0001', '2.0.0'),
          parent_hash: fakeHash(999),
        }),
      ).toThrow(SnapshotVersionError);
    });

    it('parent_hash 指向有效行 → 写入成功', () => {
      const parentHash = fakeHash(5);
      const childHash = fakeHash(6);
      versions.writeSnapshotVersion({
        asset_id: 'EQ-2024-0001',
        hash: parentHash,
        manifest_json: makeManifestJson('EQ-2024-0001', '1.0.0'),
      });
      const child = versions.writeSnapshotVersion({
        asset_id: 'EQ-2024-0001',
        hash: childHash,
        manifest_json: makeManifestJson('EQ-2024-0001', '2.0.0'),
        parent_hash: parentHash,
      });
      expect(child.parent_hash).toBe(parentHash);
    });

    it('不同 asset_id 共享同一 hash 互不影响（全局 UNIQUE 用复合键）', () => {
      const hash = fakeHash(7);
      versions.writeSnapshotVersion({
        asset_id: 'EQ-2024-0001',
        hash,
        manifest_json: '{}',
      });
      const second = versions.writeSnapshotVersion({
        asset_id: 'EQ-2024-0002',
        hash,
        manifest_json: '{}',
      });
      expect(second.asset_id).toBe('EQ-2024-0002');
      expect(second.hash).toBe(hash);
      expect(versions.listAllVersions('EQ-2024-0001')).toHaveLength(1);
      expect(versions.listAllVersions('EQ-2024-0002')).toHaveLength(1);
    });
  });

  describe('markStable / markUnstable', () => {
    it('markStable 0 → 1', () => {
      const hash = fakeHash(10);
      versions.writeSnapshotVersion({
        asset_id: 'EQ-2024-0001',
        hash,
        manifest_json: '{}',
      });
      const updated = versions.markStable('EQ-2024-0001', hash);
      expect(updated.is_stable).toBe(1);
    });

    it('markStable 已是 1 → 幂等', () => {
      const hash = fakeHash(11);
      versions.writeSnapshotVersion({
        asset_id: 'EQ-2024-0001',
        hash,
        manifest_json: '{}',
        is_stable: 1,
      });
      const updated = versions.markStable('EQ-2024-0001', hash);
      expect(updated.is_stable).toBe(1);
    });

    it('markStable 不存在的 hash → 抛 SnapshotVersionError', () => {
      expect(() =>
        versions.markStable('EQ-2024-0001', fakeHash(999)),
      ).toThrow(SnapshotVersionError);
    });

    it('markUnstable 1 → 0', () => {
      const hash = fakeHash(12);
      versions.writeSnapshotVersion({
        asset_id: 'EQ-2024-0001',
        hash,
        manifest_json: '{}',
        is_stable: 1,
      });
      const updated = versions.markUnstable('EQ-2024-0001', hash);
      expect(updated.is_stable).toBe(0);
    });
  });

  describe('listStableVersions', () => {
    it('只返回 is_stable=1 的行，按 frozen_at DESC 排序', () => {
      const laterVersions = new SnapshotVersions({
        db,
        now: clockAfter(FIXED_NOW, 60_000),
      });
      // 写入 3 行：v1 stable=1, v2 stable=0, v3 stable=1
      versions.writeSnapshotVersion({
        asset_id: 'EQ-2024-0001',
        hash: fakeHash(20),
        manifest_json: '{}',
        frozen_at: FIXED_NOW.toISOString(),
        is_stable: 1,
      });
      versions.writeSnapshotVersion({
        asset_id: 'EQ-2024-0001',
        hash: fakeHash(21),
        manifest_json: '{}',
        frozen_at: FIXED_NOW.toISOString(),
        is_stable: 0,
      });
      laterVersions.writeSnapshotVersion({
        asset_id: 'EQ-2024-0001',
        hash: fakeHash(22),
        manifest_json: '{}',
        frozen_at: FIXED_NOW.toISOString(),
        is_stable: 1,
      });

      const stable = versions.listStableVersions('EQ-2024-0001');
      expect(stable).toHaveLength(2);
      expect(stable[0]!.hash).toBe(fakeHash(22)); // 最新稳定版
      expect(stable[1]!.hash).toBe(fakeHash(20)); // 旧稳定版
    });

    it('无任何 stable 行 → 返回空数组', () => {
      versions.writeSnapshotVersion({
        asset_id: 'EQ-2024-0001',
        hash: fakeHash(30),
        manifest_json: '{}',
        is_stable: 0,
      });
      expect(versions.listStableVersions('EQ-2024-0001')).toHaveLength(0);
    });

    it('listAllVersions 包含不稳定行', () => {
      versions.writeSnapshotVersion({
        asset_id: 'EQ-2024-0001',
        hash: fakeHash(31),
        manifest_json: '{}',
        is_stable: 1,
      });
      versions.writeSnapshotVersion({
        asset_id: 'EQ-2024-0001',
        hash: fakeHash(32),
        manifest_json: '{}',
        is_stable: 0,
      });
      const all = versions.listAllVersions('EQ-2024-0001');
      expect(all).toHaveLength(2);
    });
  });

  describe('getParentHash', () => {
    it('读父哈希', () => {
      const parentHash = fakeHash(40);
      const childHash = fakeHash(41);
      versions.writeSnapshotVersion({
        asset_id: 'EQ-2024-0001',
        hash: parentHash,
        manifest_json: '{}',
      });
      versions.writeSnapshotVersion({
        asset_id: 'EQ-2024-0001',
        hash: childHash,
        manifest_json: '{}',
        parent_hash: parentHash,
      });
      expect(versions.getParentHash('EQ-2024-0001', childHash)).toBe(parentHash);
    });

    it('首版 parent_hash 为 null', () => {
      const hash = fakeHash(42);
      versions.writeSnapshotVersion({
        asset_id: 'EQ-2024-0001',
        hash,
        manifest_json: '{}',
      });
      expect(versions.getParentHash('EQ-2024-0001', hash)).toBeNull();
    });

    it('不存在的 hash → 返 null', () => {
      expect(versions.getParentHash('EQ-2024-0001', fakeHash(999))).toBeNull();
    });
  });

  describe('findPreviousStableSnapshot', () => {
    it('沿 parent_hash 链回退到上一稳定版', () => {
      // 链：v1 (stable) → v2 (unstable) → v3 (stable) → v4 (unstable)
      // 当前 hash=v4 → 上一稳定版 = v3
      const v1 = fakeHash(50);
      const v2 = fakeHash(51);
      const v3 = fakeHash(52);
      const v4 = fakeHash(53);
      versions.writeSnapshotVersion({
        asset_id: 'EQ-2024-0001',
        hash: v1,
        manifest_json: '{}',
        is_stable: 1,
      });
      versions.writeSnapshotVersion({
        asset_id: 'EQ-2024-0001',
        hash: v2,
        manifest_json: '{}',
        parent_hash: v1,
        is_stable: 0,
      });
      versions.writeSnapshotVersion({
        asset_id: 'EQ-2024-0001',
        hash: v3,
        manifest_json: '{}',
        parent_hash: v2,
        is_stable: 1,
      });
      versions.writeSnapshotVersion({
        asset_id: 'EQ-2024-0001',
        hash: v4,
        manifest_json: '{}',
        parent_hash: v3,
        is_stable: 0,
      });
      const prev = versions.findPreviousStableSnapshot('EQ-2024-0001', v4);
      expect(prev).toBe(v3);
    });

    it('当前 hash 本身是 stable 且无其他版本 → 返回 null（无 previous）', () => {
      const hash = fakeHash(60);
      versions.writeSnapshotVersion({
        asset_id: 'EQ-2024-0001',
        hash,
        manifest_json: '{}',
        is_stable: 1,
      });
      // rollback 语义：排除 current → 没有 parent → 返回 null
      expect(versions.findPreviousStableSnapshot('EQ-2024-0001', hash)).toBeNull();
    });

    it('沿链无稳定版 → 返回 null', () => {
      const v1 = fakeHash(70);
      const v2 = fakeHash(71);
      versions.writeSnapshotVersion({
        asset_id: 'EQ-2024-0001',
        hash: v1,
        manifest_json: '{}',
        is_stable: 0,
      });
      versions.writeSnapshotVersion({
        asset_id: 'EQ-2024-0001',
        hash: v2,
        manifest_json: '{}',
        parent_hash: v1,
        is_stable: 0,
      });
      expect(versions.findPreviousStableSnapshot('EQ-2024-0001', v2)).toBeNull();
    });

    it('currentHash=null → 取最新稳定版', () => {
      const v1 = fakeHash(80);
      const v2 = fakeHash(81);
      versions.writeSnapshotVersion({
        asset_id: 'EQ-2024-0001',
        hash: v1,
        manifest_json: '{}',
        is_stable: 1,
      });
      const laterVersions = new SnapshotVersions({
        db,
        now: clockAfter(FIXED_NOW, 60_000),
      });
      laterVersions.writeSnapshotVersion({
        asset_id: 'EQ-2024-0001',
        hash: v2,
        manifest_json: '{}',
        parent_hash: v1,
        is_stable: 1,
      });
      expect(versions.findPreviousStableSnapshot('EQ-2024-0001', null)).toBe(v2);
    });
  });

  describe('rollback 集成：沿 parent_hash 链回退', () => {
    it('snapshot_versions 有链 → confirmRollback 沿链回退', () => {
      const rbac = new RollbackService({ db, audit, snapshotVersions: versions });
      const v1 = fakeHash(90);
      const v2 = fakeHash(91);
      // 写入 v1 stable=1, v2 stable=1（链 v1 → v2）
      versions.writeSnapshotVersion({
        asset_id: 'EQ-2024-0001',
        hash: v1,
        manifest_json: makeManifestJson('EQ-2024-0001', '1.0.0'),
        is_stable: 1,
      });
      versions.writeSnapshotVersion({
        asset_id: 'EQ-2024-0001',
        hash: v2,
        manifest_json: makeManifestJson('EQ-2024-0001', '2.0.0'),
        parent_hash: v1,
        is_stable: 1,
      });

      // rollback from v2 → 应回退到 v1
      const pending = rbac.enqueueRollback({
        asset_id: 'EQ-2024-0001',
        current_snapshot_hash: v2,
        requested_by: 'alice',
      });
      const result = rbac.confirmRollback(pending.id, 'bob');
      expect(result.previous_snapshot_hash).toBe(v1);
    });

    it('snapshot_versions 链无稳定版 → 抛 NoPreviousSnapshotError', () => {
      const rbac = new RollbackService({ db, audit, snapshotVersions: versions });
      const v1 = fakeHash(100);
      // v1 不稳定
      versions.writeSnapshotVersion({
        asset_id: 'EQ-2024-0001',
        hash: v1,
        manifest_json: '{}',
        is_stable: 0,
      });
      const pending = rbac.enqueueRollback({
        asset_id: 'EQ-2024-0001',
        current_snapshot_hash: v1,
        requested_by: 'alice',
      });
      expect(() => rbac.confirmRollback(pending.id, 'bob')).toThrow(
        NoPreviousSnapshotError,
      );
    });

    it('snapshot_versions 表为空 → 降级 v1（按 deployment_audit ts DESC）', () => {
      // 不写入 snapshot_versions，但写 deployment_audit（v1 兼容路径）
      const rbac = new RollbackService({ db, audit, snapshotVersions: versions });
      const prevHash = fakeHash(110);
      const currHash = fakeHash(111);
      audit.writeConfirmedEvent({
        snapshot_hash: prevHash,
        asset_id: 'EQ-2024-0001',
        action: 'deploy',
        status: 'ok',
        ts: FIXED_NOW.toISOString(),
      });
      audit.writeConfirmedEvent({
        snapshot_hash: currHash,
        asset_id: 'EQ-2024-0001',
        action: 'deploy',
        status: 'ok',
        ts: FIXED_NOW.toISOString(),
      });

      const pending = rbac.enqueueRollback({
        asset_id: 'EQ-2024-0001',
        current_snapshot_hash: currHash,
        requested_by: 'alice',
      });
      const result = rbac.confirmRollback(pending.id, 'bob');
      expect(result.previous_snapshot_hash).toBe(prevHash);
    });
  });

  describe('findLatestSnapshot', () => {
    it('返回最新行（按 frozen_at DESC）', () => {
      const v1 = fakeHash(120);
      const v2 = fakeHash(121);
      versions.writeSnapshotVersion({
        asset_id: 'EQ-2024-0001',
        hash: v1,
        manifest_json: '{}',
        frozen_at: FIXED_NOW.toISOString(),
      });
      const laterVersions = new SnapshotVersions({
        db,
        now: clockAfter(FIXED_NOW, 60_000),
      });
      laterVersions.writeSnapshotVersion({
        asset_id: 'EQ-2024-0001',
        hash: v2,
        manifest_json: '{}',
        parent_hash: v1,
        frozen_at: FIXED_NOW.toISOString(),
      });
      const latest = versions.findLatestSnapshot('EQ-2024-0001');
      expect(latest?.hash).toBe(v2);
    });

    it('无任何行 → 返回 null', () => {
      expect(versions.findLatestSnapshot('EQ-2024-9999')).toBeNull();
    });
  });

  describe('db helpers', () => {
    it('truncateAllTables 清空 snapshot_versions 但保留 schema', () => {
      versions.writeSnapshotVersion({
        asset_id: 'EQ-2024-0001',
        hash: fakeHash(130),
        manifest_json: '{}',
      });
      expect(
        db.prepare('SELECT COUNT(*) AS c FROM snapshot_versions').get(),
      ).toEqual({ c: 1 });

      truncateAllTables(db);
      expect(
        db.prepare('SELECT COUNT(*) AS c FROM snapshot_versions').get(),
      ).toEqual({ c: 0 });

      // schema 仍存在：可继续写入
      versions.writeSnapshotVersion({
        asset_id: 'EQ-2024-0001',
        hash: fakeHash(131),
        manifest_json: '{}',
      });
      expect(
        db.prepare('SELECT COUNT(*) AS c FROM snapshot_versions').get(),
      ).toEqual({ c: 1 });
    });
  });
});
