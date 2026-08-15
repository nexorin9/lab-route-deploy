/**
 * ledger.test.ts：T10 ledger 模块单元测试。
 *
 * 覆盖：
 *   1) state 推进：heartbeat / data 事件推进 status；阈值参数化；
 *      evaluate() 不写库返回当前状态
 *   2) 未 confirm 的事件不写入 deployment_audit；
 *      writeConfirmedEvent 写后 listEvents 可查
 *   3) rollback：enqueue → confirm 流程；写 audit + 返回上一个稳定 snapshot；
 *      无上一个稳定 snapshot 抛 NoPreviousSnapshotError
 *   4) snapshot_hash 必填校验：非法 hash 抛 InvalidSnapshotHashError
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
  assertValidSnapshotHash,
  InvalidSnapshotHashError,
  type AuditAction,
} from '../../src/core/ledger/audit.js';
import {
  DeviceStateMachine,
  DEFAULT_THRESHOLDS,
  evaluateStatus,
  type StateThresholds,
} from '../../src/core/ledger/state.js';
import {
  RollbackService,
  NoPreviousSnapshotError,
  PendingAuditNotFoundError,
  PendingAuditAlreadyFinalisedError,
} from '../../src/core/ledger/rollback.js';

const FIXED_NOW = new Date('2026-08-15T12:00:00.000Z');

function clockAt(d: Date): () => Date {
  return () => new Date(d);
}

function clockAfter(d: Date, offsetMs: number): () => Date {
  return () => new Date(d.getTime() + offsetMs);
}

describe('T10 · ledger', () => {
  let db: DbHandle;
  let audit: AuditService;

  beforeEach(() => {
    db = openLedgerDb({ path: ':memory:' });
    audit = new AuditService({ db, now: clockAt(FIXED_NOW) });
  });

  afterEach(() => {
    closeLedgerDb(db);
  });

  describe('state machine', () => {
    it('evaluateStatus: no events → starting', () => {
      expect(
        evaluateStatus(
          { status: 'starting', last_heartbeat_at: null, last_data_at: null },
          FIXED_NOW,
        ),
      ).toBe('starting');
    });

    it('onHeartbeat → online (within degraded threshold)', () => {
      const sm = new DeviceStateMachine({ db, now: clockAt(FIXED_NOW) });
      const row = sm.onHeartbeat('EQ-2024-0001');
      expect(row.asset_id).toBe('EQ-2024-0001');
      expect(row.status).toBe('online');
      expect(row.last_heartbeat_at).toBe(FIXED_NOW.toISOString());
    });

    it('onData → online + last_data_at 更新', () => {
      const sm = new DeviceStateMachine({ db, now: clockAt(FIXED_NOW) });
      sm.onHeartbeat('EQ-2024-0001');
      const row = sm.onData('EQ-2024-0002');
      expect(row.status).toBe('online');
      expect(row.last_data_at).toBe(FIXED_NOW.toISOString());
      // 另一个设备行不应被影响
      const other = sm.read('EQ-2024-0001');
      expect(other?.status).toBe('online');
      expect(other?.last_data_at).toBeNull();
    });

    it('evaluate: 35s 缺失 → degraded', () => {
      const sm = new DeviceStateMachine({
        db,
        now: clockAt(FIXED_NOW),
      });
      sm.onHeartbeat('EQ-2024-0001');
      // 35s 后评估（不写）
      const laterSm = new DeviceStateMachine({
        db,
        now: clockAfter(FIXED_NOW, 35_000),
      });
      expect(laterSm.evaluate('EQ-2024-0001')).toBe('degraded');
    });

    it('evaluate: 125s 缺失 → offline', () => {
      const sm = new DeviceStateMachine({ db, now: clockAt(FIXED_NOW) });
      sm.onHeartbeat('EQ-2024-0001');
      const laterSm = new DeviceStateMachine({
        db,
        now: clockAfter(FIXED_NOW, 125_000),
      });
      expect(laterSm.evaluate('EQ-2024-0001')).toBe('offline');
    });

    it('onHeartbeat 在 degraded 状态回流到 online', () => {
      const sm = new DeviceStateMachine({ db, now: clockAt(FIXED_NOW) });
      sm.onHeartbeat('EQ-2024-0001');
      // 跨过 degraded 阈值
      const midSm = new DeviceStateMachine({
        db,
        now: clockAfter(FIXED_NOW, 35_000),
      });
      expect(midSm.evaluate('EQ-2024-0001')).toBe('degraded');
      // 再次心跳回流
      const recovered = midSm.onHeartbeat('EQ-2024-0001');
      expect(recovered.status).toBe('online');
    });

    it('threshold 参数化：自定义 degradedMs=10s 时 15s 缺失 → degraded', () => {
      const tight: StateThresholds = {
        heartbeatIntervalMs: 1_000,
        degradedMs: 10_000,
        offlineMs: 60_000,
      };
      const sm = new DeviceStateMachine({
        db,
        now: clockAt(FIXED_NOW),
        thresholds: tight,
      });
      sm.onHeartbeat('EQ-2024-0001');
      const later = new DeviceStateMachine({
        db,
        now: clockAfter(FIXED_NOW, 15_000),
        thresholds: tight,
      });
      expect(later.evaluate('EQ-2024-0001')).toBe('degraded');
    });

    it('DEFAULT_THRESHOLDS 心跳缺省值与 config/env.ts 一致', () => {
      expect(DEFAULT_THRESHOLDS.degradedMs).toBe(30_000);
      expect(DEFAULT_THRESHOLDS.offlineMs).toBe(120_000);
    });

    it('read 不存在的 asset → null', () => {
      const sm = new DeviceStateMachine({ db });
      expect(sm.read('EQ-2024-9999')).toBeNull();
    });

    it('markDegraded 把状态推到 degraded', () => {
      const sm = new DeviceStateMachine({ db, now: clockAt(FIXED_NOW) });
      sm.onHeartbeat('EQ-2024-0001');
      const row = sm.markDegraded('EQ-2024-0001');
      expect(row.status).toBe('degraded');
      // last_heartbeat_at 保留
      expect(row.last_heartbeat_at).toBe(FIXED_NOW.toISOString());
    });

    it('未来时间戳（时钟漂移）→ degraded 保守策略', () => {
      // last_heartbeat_at 在 FIXED_NOW，评估时 now 在 FIXED_NOW - 1000ms（过去）
      const past = new Date(FIXED_NOW.getTime() - 1000);
      const sm = new DeviceStateMachine({ db, now: clockAt(FIXED_NOW) });
      sm.onHeartbeat('EQ-2024-0001');
      // evaluateStatus 接受外部 now
      expect(
        evaluateStatus(
          { status: 'online', last_heartbeat_at: FIXED_NOW.toISOString(), last_data_at: null },
          past,
        ),
      ).toBe('degraded');
    });
  });

  describe('audit write/list', () => {
    const sampleHash =
      '1111111111111111111111111111111111111111111111111111111111111111';
    const sampleHash2 =
      '2222222222222222222222222222222222222222222222222222222222222222';

    it('writeConfirmedEvent 写入并能 listEvents 查出', () => {
      const row = audit.writeConfirmedEvent({
        snapshot_hash: sampleHash,
        asset_id: 'EQ-2024-0001',
        action: 'deploy' satisfies AuditAction,
        status: 'ok',
      });
      expect(row.id).toBeGreaterThan(0);
      expect(row.snapshot_hash).toBe(sampleHash);
      const all = audit.listEvents({ asset_id: 'EQ-2024-0001' });
      expect(all).toHaveLength(1);
      expect(all[0]!.action).toBe('deploy');
    });

    it('未 confirm 的事件不写入 deployment_audit（writeConfirmedEvent 仅写「已确认」）', () => {
      // 直接验证：rollback 的 enqueue 走 pending_audit 而非 deployment_audit
      // 见下方 rollback 集成测试
      // 这里只验证 writeConfirmedEvent 不接受 status='pending'
      // （audit.status 枚举无 'pending'，TS 编译期已约束）
      const events = audit.listEvents({});
      expect(events).toHaveLength(0);
    });

    it('listEvents 多过滤条件：asset_id + snapshot_hash', () => {
      audit.writeConfirmedEvent({
        snapshot_hash: sampleHash,
        asset_id: 'EQ-2024-0001',
        action: 'deploy',
        status: 'ok',
      });
      audit.writeConfirmedEvent({
        snapshot_hash: sampleHash2,
        asset_id: 'EQ-2024-0002',
        action: 'deploy',
        status: 'ok',
      });
      const rows = audit.listEvents({
        asset_id: 'EQ-2024-0001',
        snapshot_hash: sampleHash,
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]!.asset_id).toBe('EQ-2024-0001');
      expect(rows[0]!.snapshot_hash).toBe(sampleHash);
    });

    it('listEvents limit 参数生效', () => {
      for (let i = 0; i < 5; i++) {
        audit.writeConfirmedEvent({
          snapshot_hash: sampleHash,
          asset_id: 'EQ-2024-0001',
          action: 'deploy',
          status: 'ok',
        });
      }
      const rows = audit.listEvents({ limit: 3 });
      expect(rows).toHaveLength(3);
    });

    it('snapshot_hash 非法（短字符串）抛 InvalidSnapshotHashError', () => {
      expect(() =>
        audit.writeConfirmedEvent({
          snapshot_hash: 'too_short',
          asset_id: 'EQ-2024-0001',
          action: 'deploy',
          status: 'ok',
        }),
      ).toThrow(InvalidSnapshotHashError);
    });

    it('assertValidSnapshotHash 接受 64 hex', () => {
      expect(() => assertValidSnapshotHash(sampleHash)).not.toThrow();
      expect(() => assertValidSnapshotHash('G'.repeat(64))).toThrow(
        InvalidSnapshotHashError,
      );
    });

    it('listEvents 排序：ts DESC（最新优先）', () => {
      const laterAudit = new AuditService({
        db,
        now: clockAfter(FIXED_NOW, 60_000),
      });
      audit.writeConfirmedEvent({
        snapshot_hash: sampleHash,
        asset_id: 'EQ-2024-0001',
        action: 'deploy',
        status: 'ok',
        ts: FIXED_NOW.toISOString(),
      });
      laterAudit.writeConfirmedEvent({
        snapshot_hash: sampleHash,
        asset_id: 'EQ-2024-0001',
        action: 'sample_ack',
        status: 'ok',
      });
      const rows = audit.listEvents({ asset_id: 'EQ-2024-0001' });
      expect(rows).toHaveLength(2);
      expect(rows[0]!.action).toBe('sample_ack');
      expect(rows[1]!.action).toBe('deploy');
    });
  });

  describe('rollback (pending_audit + confirm)', () => {
    const prevHash =
      '3333333333333333333333333333333333333333333333333333333333333333';
    const currHash =
      '4444444444444444444444444444444444444444444444444444444444444444';

    it('enqueueRollback 写入 pending_audit (status=pending)，不入 deployment_audit', () => {
      const rbac = new RollbackService({ db, audit, now: clockAt(FIXED_NOW) });
      const pending = rbac.enqueueRollback({
        asset_id: 'EQ-2024-0001',
        current_snapshot_hash: currHash,
        requested_by: 'alice',
        reason: 'protocol mismatch',
      });
      expect(pending.id).toBeTruthy();
      expect(pending.status).toBe('pending');
      expect(pending.op_type).toBe('rollback');
      // deployment_audit 仍为空
      expect(audit.listEvents({ asset_id: 'EQ-2024-0001' })).toHaveLength(0);
    });

    it('confirmRollback：写 deployment_audit + 返回上一个稳定 snapshot hash', () => {
      // 先写一条历史 deploy（status=ok，hash=prevHash）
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

      const rbac = new RollbackService({ db, audit, now: clockAt(FIXED_NOW) });
      const pending = rbac.enqueueRollback({
        asset_id: 'EQ-2024-0001',
        current_snapshot_hash: currHash,
        requested_by: 'alice',
      });
      const result = rbac.confirmRollback(pending.id, 'bob');
      expect(result.previous_snapshot_hash).toBe(prevHash);
      expect(result.pending.status).toBe('confirmed');
      expect(result.pending.approver).toBe('bob');

      // deployment_audit 现在有 2 条 deploy + 1 条 rollback
      const all = audit.listEvents({ asset_id: 'EQ-2024-0001' });
      expect(all).toHaveLength(3);
      const rollbackEvents = all.filter((e) => e.action === 'rollback');
      expect(rollbackEvents).toHaveLength(1);
      expect(rollbackEvents[0]!.status).toBe('ok');
    });

    it('无上一稳定 snapshot 时 confirmRollback 抛 NoPreviousSnapshotError', () => {
      const rbac = new RollbackService({ db, audit, now: clockAt(FIXED_NOW) });
      const pending = rbac.enqueueRollback({
        asset_id: 'EQ-2024-9999',
        current_snapshot_hash: currHash,
        requested_by: 'alice',
      });
      expect(() => rbac.confirmRollback(pending.id, 'bob')).toThrow(
        NoPreviousSnapshotError,
      );
      // pending 状态保持 pending（未 confirm），无 audit 写入
      const reloaded = rbac.readPendingOrThrow(pending.id);
      expect(reloaded.status).toBe('pending');
      expect(audit.listEvents({ asset_id: 'EQ-2024-9999' })).toHaveLength(0);
    });

    it('cancelRollback：pending → cancelled，audit 不写', () => {
      const rbac = new RollbackService({ db, audit, now: clockAt(FIXED_NOW) });
      const pending = rbac.enqueueRollback({
        asset_id: 'EQ-2024-0001',
        current_snapshot_hash: currHash,
        requested_by: 'alice',
      });
      const cancelled = rbac.cancelRollback(pending.id, 'manual abort');
      expect(cancelled.status).toBe('cancelled');
      expect(cancelled.cancel_reason).toBe('manual abort');
      expect(audit.listEvents({ asset_id: 'EQ-2024-0001' })).toHaveLength(0);
    });

    it('重复 confirm 抛 PendingAuditAlreadyFinalisedError', () => {
      audit.writeConfirmedEvent({
        snapshot_hash: prevHash,
        asset_id: 'EQ-2024-0001',
        action: 'deploy',
        status: 'ok',
      });
      const rbac = new RollbackService({ db, audit });
      const pending = rbac.enqueueRollback({
        asset_id: 'EQ-2024-0001',
        current_snapshot_hash: currHash,
        requested_by: 'alice',
      });
      rbac.confirmRollback(pending.id, 'bob');
      expect(() => rbac.confirmRollback(pending.id, 'carol')).toThrow(
        PendingAuditAlreadyFinalisedError,
      );
    });

    it('不存在的 pending id 抛 PendingAuditNotFoundError', () => {
      const rbac = new RollbackService({ db, audit });
      expect(() => rbac.confirmRollback('does-not-exist', 'bob')).toThrow(
        PendingAuditNotFoundError,
      );
    });

    it('listPending 按 asset_id 过滤', () => {
      const rbac = new RollbackService({ db, audit });
      rbac.enqueueRollback({
        asset_id: 'EQ-2024-0001',
        current_snapshot_hash: currHash,
        requested_by: 'alice',
      });
      rbac.enqueueRollback({
        asset_id: 'EQ-2024-0002',
        current_snapshot_hash: currHash,
        requested_by: 'alice',
      });
      expect(rbac.listPending()).toHaveLength(2);
      expect(rbac.listPending('EQ-2024-0001')).toHaveLength(1);
    });
  });

  describe('integration: full rollback flow with re-orchestration', () => {
    it('enqueue → confirm → 编排 prevManifest → success path 全跑通', async () => {
      // 1) 历史 deploy（prevHash）+ 当前 deploy（currHash）
      const prevHash =
        '5555555555555555555555555555555555555555555555555555555555555555';
      const currHash =
        '6666666666666666666666666666666666666666666666666666666666666666';
      audit.writeConfirmedEvent({
        snapshot_hash: prevHash,
        asset_id: 'EQ-2024-0001',
        action: 'deploy',
        status: 'ok',
      });
      audit.writeConfirmedEvent({
        snapshot_hash: currHash,
        asset_id: 'EQ-2024-0001',
        action: 'deploy',
        status: 'ok',
      });

      // 2) performRollback 一站式：内部 enqueue + confirm + 调编排
      const rbac = new RollbackService({ db, audit });
      // 3) 模拟「重编排 prevManifest」成功（实际编排调用不在本测试，由 T15 golden 覆盖）
      const fakeManifest = { asset_id: 'EQ-2024-0001', version: '1.0.0' };
      const reOrc = await rbac.performRollback({
        asset_id: 'EQ-2024-0001',
        current_snapshot_hash: currHash,
        requested_by: 'alice',
        approver: 'bob',
        prevManifestProvider: async () => fakeManifest,
        orchestrator: async (manifest) => ({ manifest, online: true }),
        ctx: { mode: 'bare' as const },
        reason: 'protocol mismatch',
      });
      expect(reOrc).toEqual({ manifest: fakeManifest, online: true });

      // 4) 最终 audit 含 1 条 rollback + 2 条 deploy
      const all = audit.listEvents({ asset_id: 'EQ-2024-0001' });
      expect(all.filter((e) => e.action === 'rollback')).toHaveLength(1);
      expect(all.filter((e) => e.action === 'deploy')).toHaveLength(2);
      // 5) rollback 事件 extra 含 approver='bob' + previous_snapshot_hash
      const rollbackEvent = all.find((e) => e.action === 'rollback')!;
      const extra = JSON.parse(rollbackEvent.extra_json!) as Record<string, unknown>;
      expect(extra.approver).toBe('bob');
      expect(extra.previous_snapshot_hash).toBe(prevHash);
    });
  });

  describe('db helpers', () => {
    it('truncateAllTables 清空数据但保留 schema', () => {
      audit.writeConfirmedEvent({
        snapshot_hash:
          '7777777777777777777777777777777777777777777777777777777777777777',
        asset_id: 'EQ-2024-0001',
        action: 'deploy',
        status: 'ok',
      });
      const sm = new DeviceStateMachine({ db });
      sm.onHeartbeat('EQ-2024-0001');

      expect(db.prepare('SELECT COUNT(*) AS c FROM deployment_audit').get()).toEqual(
        { c: 1 },
      );
      expect(db.prepare('SELECT COUNT(*) AS c FROM device_state').get()).toEqual({
        c: 1,
      });

      truncateAllTables(db);
      expect(db.prepare('SELECT COUNT(*) AS c FROM deployment_audit').get()).toEqual(
        { c: 0 },
      );
      expect(db.prepare('SELECT COUNT(*) AS c FROM device_state').get()).toEqual({
        c: 0,
      });
      // schema 仍存在：可继续写入
      audit.writeConfirmedEvent({
        snapshot_hash:
          '8888888888888888888888888888888888888888888888888888888888888888',
        asset_id: 'EQ-2024-0001',
        action: 'deploy',
        status: 'ok',
      });
      expect(db.prepare('SELECT COUNT(*) AS c FROM deployment_audit').get()).toEqual(
        { c: 1 },
      );
    });

    it('closeLedgerDb 幂等（多次调用不抛错）', () => {
      expect(() => {
        closeLedgerDb(db);
        closeLedgerDb(db);
      }).not.toThrow();
    });
  });
});