/**
 * aggregate.test.ts：T27 设备台账事件聚合测试。
 *
 * 覆盖：
 *   1) getDeviceSummary：empty / single / multiple / 错误事件边界（lastErrors 限定 10 条）
 *   2) getRecentErrors：empty / single / multiple / limit=0 边界
 *   3) getDeploymentsByProtocol：empty / single / multiple / 无 protocol 字段归入 unknown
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
import { LedgerAggregator, DEFAULT_LAST_ERRORS_LIMIT } from '../../src/core/ledger/aggregate.js';
import { DeviceStateMachine } from '../../src/core/ledger/state.js';
import { AuditService } from '../../src/core/ledger/audit.js';

const FIXED_NOW = new Date('2026-08-15T12:00:00.000Z');

function clockAt(d: Date): () => Date {
  return () => new Date(d);
}

/** 构造合法 64 字符小写 hex snapshot hash（便于校验写入）。 */
function fakeHash(seed: number): string {
  return seed.toString(16).padStart(64, '0');
}

describe('T27 · ledger/aggregate', () => {
  let db: DbHandle;
  let audit: AuditService;
  let sm: DeviceStateMachine;
  let agg: LedgerAggregator;

  beforeEach(() => {
    db = openLedgerDb({ path: ':memory:' });
    audit = new AuditService({ db, now: clockAt(FIXED_NOW) });
    sm = new DeviceStateMachine({ db, now: clockAt(FIXED_NOW) });
    agg = new LedgerAggregator({ db });
  });

  afterEach(() => {
    closeLedgerDb(db);
  });

  describe('getDeviceSummary', () => {
    it('空数据 → total=0 + 全部状态=0 + lastErrors=[]', () => {
      const summary = agg.getDeviceSummary();
      expect(summary.total).toBe(0);
      expect(summary.online).toBe(0);
      expect(summary.degraded).toBe(0);
      expect(summary.offline).toBe(0);
      expect(summary.starting).toBe(0);
      expect(summary.lastErrors).toEqual([]);
    });

    it('单台设备（online）→ total=1 + online=1 + 其他=0', () => {
      sm.onHeartbeat('EQ-2024-0001');
      const summary = agg.getDeviceSummary();
      expect(summary.total).toBe(1);
      expect(summary.online).toBe(1);
      expect(summary.degraded).toBe(0);
      expect(summary.offline).toBe(0);
      expect(summary.starting).toBe(0);
      expect(summary.lastErrors).toEqual([]);
    });

    it('多台设备跨多种状态 → counts 正确', () => {
      // 7 台设备：3 online + 2 degraded + 1 offline + 1 starting
      sm.onHeartbeat('EQ-2024-0001');
      sm.onHeartbeat('EQ-2024-0002');
      sm.onData('EQ-2024-0003'); // data 自动推到 online
      sm.markDegraded('EQ-2024-0004');
      sm.markDegraded('EQ-2024-0005');
      // 手动置 offline（markOffline 不存在；用 upsert 替代）
      db.prepare(
        `INSERT INTO device_state (asset_id, status, last_heartbeat_at, last_data_at, updated_at)
         VALUES (?, 'offline', ?, ?, ?)
         ON CONFLICT(asset_id) DO UPDATE SET status='offline'`,
      ).run('EQ-2024-0006', null, null, FIXED_NOW.toISOString());
      // starting：无任何事件的设备 → 不写入 device_state（device_state 由 onHeartbeat/onData 触发）
      // 为模拟 starting，插入一行 status='starting'
      db.prepare(
        `INSERT INTO device_state (asset_id, status, last_heartbeat_at, last_data_at, updated_at)
         VALUES (?, 'starting', NULL, NULL, ?)`,
      ).run('EQ-2024-0007', FIXED_NOW.toISOString());

      const summary = agg.getDeviceSummary();
      expect(summary.total).toBe(7);
      expect(summary.online).toBe(3);
      expect(summary.degraded).toBe(2);
      expect(summary.offline).toBe(1);
      expect(summary.starting).toBe(1);
    });

    it('lastErrors 边界：>10 条错误事件 → 仅返回最近 10 条（按 ts DESC）', () => {
      // 写入 15 条 error 事件（不同 ts）
      for (let i = 0; i < 15; i++) {
        const ts = new Date(FIXED_NOW.getTime() + i * 1000).toISOString();
        audit.writeConfirmedEvent({
          snapshot_hash: fakeHash(i + 1),
          asset_id: `EQ-2024-${String(i).padStart(4, '0')}`,
          action: 'sample_ack',
          status: 'error',
          ts,
          extra: { error: { name: 'RouteError', message: `fail-${i}` } },
        });
      }
      const summary = agg.getDeviceSummary();
      expect(summary.lastErrors.length).toBe(DEFAULT_LAST_ERRORS_LIMIT);
      expect(summary.lastErrors.length).toBe(10);
      // 最新一条（i=14，ts 最大）排第一
      expect(summary.lastErrors[0]!.asset_id).toBe('EQ-2024-0014');
      expect(summary.lastErrors[0]!.error).toBe('fail-14');
      // 第 10 条（i=5）排最后
      expect(summary.lastErrors[9]!.asset_id).toBe('EQ-2024-0005');
      expect(summary.lastErrors[9]!.error).toBe('fail-5');
    });

    it('返回对象是冻结的（Object.freeze）', () => {
      const summary = agg.getDeviceSummary();
      expect(Object.isFrozen(summary)).toBe(true);
      expect(Object.isFrozen(summary.lastErrors)).toBe(true);
    });
  });

  describe('getRecentErrors', () => {
    it('空数据 → []', () => {
      expect(agg.getRecentErrors(10)).toEqual([]);
    });

    it('单条错误 → 返回该条 + error 字段从 extra_json 抽取', () => {
      audit.writeConfirmedEvent({
        snapshot_hash: fakeHash(1),
        asset_id: 'EQ-2024-0001',
        action: 'sample_ack',
        status: 'error',
        extra: { error: { name: 'RouteError', message: 'connection refused' } },
      });
      const errs = agg.getRecentErrors(10);
      expect(errs.length).toBe(1);
      expect(errs[0]!.asset_id).toBe('EQ-2024-0001');
      expect(errs[0]!.action).toBe('sample_ack');
      expect(errs[0]!.status).toBe('error');
      expect(errs[0]!.error).toBe('connection refused');
      expect(errs[0]!.snapshot_hash).toBe(fakeHash(1));
    });

    it('多条错误 + limit=3 → 返回 ts DESC 排序的最近 3 条', () => {
      // 5 条 error，按 ts 升序写入
      for (let i = 0; i < 5; i++) {
        const ts = new Date(FIXED_NOW.getTime() + i * 1000).toISOString();
        audit.writeConfirmedEvent({
          snapshot_hash: fakeHash(i + 1),
          asset_id: `EQ-2024-${String(i).padStart(4, '0')}`,
          action: 'sample_ack',
          status: 'error',
          ts,
          extra: { error: { name: 'RouteError', message: `err-${i}` } },
        });
      }
      const errs = agg.getRecentErrors(3);
      expect(errs.length).toBe(3);
      // i=4（最新）排第一；i=2 排最后
      expect(errs[0]!.asset_id).toBe('EQ-2024-0004');
      expect(errs[1]!.asset_id).toBe('EQ-2024-0003');
      expect(errs[2]!.asset_id).toBe('EQ-2024-0002');
    });

    it('limit=0 边界 → []', () => {
      audit.writeConfirmedEvent({
        snapshot_hash: fakeHash(1),
        asset_id: 'EQ-2024-0001',
        action: 'sample_ack',
        status: 'error',
        extra: { error: { message: 'oops' } },
      });
      expect(agg.getRecentErrors(0)).toEqual([]);
    });

    it('limit 负数边界 → []（与 limit=0 一致）', () => {
      audit.writeConfirmedEvent({
        snapshot_hash: fakeHash(1),
        asset_id: 'EQ-2024-0001',
        action: 'sample_ack',
        status: 'error',
        extra: { error: { message: 'oops' } },
      });
      expect(agg.getRecentErrors(-1)).toEqual([]);
    });

    it('limit=NaN/Infinity 边界 → []', () => {
      expect(agg.getRecentErrors(Number.NaN)).toEqual([]);
      expect(agg.getRecentErrors(Number.POSITIVE_INFINITY)).toEqual([]);
    });

    it('只返 status=error，不混入 status=ok / pending 等', () => {
      audit.writeConfirmedEvent({
        snapshot_hash: fakeHash(1),
        asset_id: 'EQ-2024-0001',
        action: 'deploy',
        status: 'ok',
        extra: { error: { message: 'should not appear' } },
      });
      audit.writeConfirmedEvent({
        snapshot_hash: fakeHash(2),
        asset_id: 'EQ-2024-0002',
        action: 'sample_ack',
        status: 'error',
        extra: { error: { message: 'real error' } },
      });
      audit.writeConfirmedEvent({
        snapshot_hash: fakeHash(3),
        asset_id: 'EQ-2024-0003',
        action: 'deploy',
        status: 'pending',
        extra: { error: { message: 'pending not error' } },
      });
      const errs = agg.getRecentErrors(10);
      expect(errs.length).toBe(1);
      expect(errs[0]!.asset_id).toBe('EQ-2024-0002');
      expect(errs[0]!.error).toBe('real error');
    });

    it('extra_json 解析失败 → error 字段为空字符串（不抛错）', () => {
      // 直接 INSERT 一行带坏 JSON
      db.prepare(
        `INSERT INTO deployment_audit (snapshot_hash, asset_id, action, status, ts, extra_json)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(
        fakeHash(1),
        'EQ-2024-0001',
        'sample_ack',
        'error',
        FIXED_NOW.toISOString(),
        'not-a-valid-json{',
      );
      const errs = agg.getRecentErrors(10);
      expect(errs.length).toBe(1);
      expect(errs[0]!.error).toBe('');
    });

    it('返回数组是冻结的（Object.freeze）', () => {
      const errs = agg.getRecentErrors(10);
      expect(Object.isFrozen(errs)).toBe(true);
    });
  });

  describe('getDeploymentsByProtocol', () => {
    it('空数据 → {}', () => {
      expect(agg.getDeploymentsByProtocol()).toEqual({});
    });

    it('单条部署 + 顶层 protocol → {hl7v2-mllp: 1}', () => {
      audit.writeConfirmedEvent({
        snapshot_hash: fakeHash(1),
        asset_id: 'EQ-2024-0001',
        action: 'deploy',
        status: 'ok',
        extra: {
          protocol: 'hl7v2-mllp',
          events: [{ type: 'detected', protocol: 'hl7v2-mllp' }],
        },
      });
      const counts = agg.getDeploymentsByProtocol();
      expect(counts).toEqual({ 'hl7v2-mllp': 1 });
    });

    it('多条部署跨协议 → counts 正确', () => {
      // 3 条 HL7 + 2 条 ASTM + 1 条 MQTT
      const writes = [
        { protocol: 'hl7v2-mllp', n: 3 },
        { protocol: 'astm-e1394', n: 2 },
        { protocol: 'mqtt', n: 1 },
      ];
      let i = 0;
      for (const group of writes) {
        for (let k = 0; k < group.n; k++) {
          audit.writeConfirmedEvent({
            snapshot_hash: fakeHash(++i),
            asset_id: `EQ-2024-${String(i).padStart(4, '0')}`,
            action: 'deploy',
            status: 'ok',
            extra: { protocol: group.protocol },
          });
        }
      }
      const counts = agg.getDeploymentsByProtocol();
      expect(counts).toEqual({
        'hl7v2-mllp': 3,
        'astm-e1394': 2,
        mqtt: 1,
      });
    });

    it('protocol 字段缺失 → 归入 unknown 桶', () => {
      // 部署成功但 extra_json 无 protocol 字段
      audit.writeConfirmedEvent({
        snapshot_hash: fakeHash(1),
        asset_id: 'EQ-2024-0001',
        action: 'deploy',
        status: 'ok',
        extra: { control_id: 'C-001' },
      });
      audit.writeConfirmedEvent({
        snapshot_hash: fakeHash(2),
        asset_id: 'EQ-2024-0002',
        action: 'deploy',
        status: 'ok',
        // 无 extra 字段 → extra_json=null
      });
      const counts = agg.getDeploymentsByProtocol();
      expect(counts).toEqual({ unknown: 2 });
    });

    it('protocol 提取走 events[].protocol 回退路径', () => {
      // 顶层无 protocol；events 数组中第一条带 protocol 的事件生效
      audit.writeConfirmedEvent({
        snapshot_hash: fakeHash(1),
        asset_id: 'EQ-2024-0001',
        action: 'deploy',
        status: 'ok',
        extra: {
          events: [
            { type: 'detected', protocol: 'dicom-dimse' },
            { type: 'built' },
          ],
        },
      });
      const counts = agg.getDeploymentsByProtocol();
      expect(counts).toEqual({ 'dicom-dimse': 1 });
    });

    it('只统计 action=deploy AND status=ok；其他组合不计入', () => {
      audit.writeConfirmedEvent({
        snapshot_hash: fakeHash(1),
        asset_id: 'EQ-2024-0001',
        action: 'deploy',
        status: 'ok',
        extra: { protocol: 'hl7v2-mllp' },
      });
      audit.writeConfirmedEvent({
        snapshot_hash: fakeHash(2),
        asset_id: 'EQ-2024-0002',
        action: 'deploy',
        status: 'error',
        extra: { protocol: 'hl7v2-mllp' },
      });
      audit.writeConfirmedEvent({
        snapshot_hash: fakeHash(3),
        asset_id: 'EQ-2024-0003',
        action: 'rollback',
        status: 'ok',
        extra: { protocol: 'astm-e1394' },
      });
      audit.writeConfirmedEvent({
        snapshot_hash: fakeHash(4),
        asset_id: 'EQ-2024-0004',
        action: 'sample_ack',
        status: 'ok',
        extra: { protocol: 'mqtt' },
      });
      const counts = agg.getDeploymentsByProtocol();
      expect(counts).toEqual({ 'hl7v2-mllp': 1 });
    });

    it('结果按 count DESC 排序 + 冻结', () => {
      audit.writeConfirmedEvent({
        snapshot_hash: fakeHash(1),
        asset_id: 'EQ-2024-0001',
        action: 'deploy',
        status: 'ok',
        extra: { protocol: 'mqtt' },
      });
      audit.writeConfirmedEvent({
        snapshot_hash: fakeHash(2),
        asset_id: 'EQ-2024-0002',
        action: 'deploy',
        status: 'ok',
        extra: { protocol: 'hl7v2-mllp' },
      });
      audit.writeConfirmedEvent({
        snapshot_hash: fakeHash(3),
        asset_id: 'EQ-2024-0003',
        action: 'deploy',
        status: 'ok',
        extra: { protocol: 'hl7v2-mllp' },
      });
      audit.writeConfirmedEvent({
        snapshot_hash: fakeHash(4),
        asset_id: 'EQ-2024-0004',
        action: 'deploy',
        status: 'ok',
        extra: { protocol: 'hl7v2-mllp' },
      });
      const counts = agg.getDeploymentsByProtocol();
      expect(Object.isFrozen(counts)).toBe(true);
      // 3 > 1 → hl7v2-mllp 在前
      const keys = Object.keys(counts);
      expect(keys[0]).toBe('hl7v2-mllp');
      expect(keys[1]).toBe('mqtt');
      expect(counts['hl7v2-mllp']).toBe(3);
      expect(counts['mqtt']).toBe(1);
    });

    it('truncateAllTables 后 → {}（清空可重置）', () => {
      audit.writeConfirmedEvent({
        snapshot_hash: fakeHash(1),
        asset_id: 'EQ-2024-0001',
        action: 'deploy',
        status: 'ok',
        extra: { protocol: 'hl7v2-mllp' },
      });
      expect(agg.getDeploymentsByProtocol()).toEqual({ 'hl7v2-mllp': 1 });
      truncateAllTables(db);
      expect(agg.getDeploymentsByProtocol()).toEqual({});
    });
  });
});
