/**
 * tests/unit/confirm-queue.test.ts：T26 ConfirmQueue 单元测试
 *
 * 覆盖 5 个核心用例：
 *   1) enqueue → listPending 可见；不入 deployment_audit
 *   2) confirm with approver ≠ requested_by → 写 deployment_audit + status=confirmed
 *   3) confirm with approver == requested_by → ConflictError(code='four_eye_violation')
 *      deployment_audit 不写、pending 仍 pending
 *   4) cancel 一次后再次 confirm → PendingAuditAlreadyFinalisedError
 *   5) confirm approver 空字符串 → ConflictError(four_eye_violation)
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  openLedgerDb,
  closeLedgerDb,
  truncateAllTables,
  type DbHandle,
} from '../../src/core/ledger/db.js';
import { AuditService } from '../../src/core/ledger/audit.js';
import { ConfirmQueue } from '../../src/core/ledger/confirm-queue.js';
import { ConflictError } from '../../src/core/ledger/errors.js';
import {
  PendingAuditAlreadyFinalisedError,
  RollbackService,
} from '../../src/core/ledger/rollback.js';
import { SnapshotVersions } from '../../src/core/ledger/snapshot-versions.js';

const FIXED_NOW = new Date('2026-08-15T13:00:00.000Z');
const clockAt = (d: Date) => () => new Date(d);

const VALID_HASH_A = 'a'.repeat(64);
const VALID_HASH_B = 'b'.repeat(64);

describe('T26 · confirm-queue (five-eye + cross-typed enqueue)', () => {
  let db: DbHandle;
  let queue: ConfirmQueue;
  let audit: AuditService;

  beforeEach(() => {
    db = openLedgerDb({ path: ':memory:' });
    audit = new AuditService({ db, now: clockAt(FIXED_NOW) });
    const rollback = new RollbackService({ db, audit });
    queue = new ConfirmQueue({ db, audit, rollback, now: clockAt(FIXED_NOW) });
  });

  afterEach(() => {
    truncateAllTables(db);
    closeLedgerDb(db);
  });

  // 用例 1：enqueue → listPending 可见；不入 deployment_audit
  it('enqueue: pending_audit 写入 + listPending 可见 + deployment_audit 不写', () => {
    const pending = queue.enqueue({
      asset_id: 'EQ-2024-0001',
      op_type: 'rollback',
      snapshot_hash: VALID_HASH_A,
      requested_by: 'engineer.li',
      payload: { current_snapshot_hash: VALID_HASH_A, reason: 'protocol parse fails' },
      source: 'cli',
    });
    expect(pending.status).toBe('pending');
    expect(pending.op_type).toBe('rollback');
    expect(pending.requested_by).toBe('engineer.li');
    expect(pending.asset_id).toBe('EQ-2024-0001');

    const list = queue.listPending('EQ-2024-0001');
    expect(list).toHaveLength(1);
    expect(list[0]?.id).toBe(pending.id);

    const events = audit.listEvents({ asset_id: 'EQ-2024-0001' });
    expect(events).toHaveLength(0); // 未 confirm 不入 audit
  });

  // 用例 2：confirm with approver ≠ requested_by → 写 audit + status=confirmed
  it('confirm: approver ≠ requested_by → 写 deployment_audit rollback + status=confirmed + previous_snapshot_hash', () => {
    // 预置 2 条 ok-deploy 形成 snapshot 链（A 是 currentHash；B 是 previous）
    audit.writeConfirmedEvent({
      snapshot_hash: VALID_HASH_B,
      asset_id: 'EQ-2024-0001',
      action: 'deploy',
      status: 'ok',
      ts: '2026-08-14T00:00:00.000Z',
    });
    audit.writeConfirmedEvent({
      snapshot_hash: VALID_HASH_A,
      asset_id: 'EQ-2024-0001',
      action: 'deploy',
      status: 'ok',
      ts: '2026-08-15T00:00:00.000Z',
    });

    const pending = queue.enqueue({
      asset_id: 'EQ-2024-0001',
      op_type: 'rollback',
      snapshot_hash: VALID_HASH_A,
      requested_by: 'engineer.li',
      payload: { current_snapshot_hash: VALID_HASH_A, reason: 'mock rollback' },
    });
    const result = queue.confirm({
      pending_id: pending.id,
      approver: 'manager.wang',
    });
    expect(result.pending.status).toBe('confirmed');
    expect(result.pending.approver).toBe('manager.wang');
    expect(result.previous_snapshot_hash).toBe(VALID_HASH_B); // 沿 v1 降级路径（snapshot_versions 为空）
    expect(result.audit_event_id).toBeGreaterThan(0);

    const list = queue.listPending('EQ-2024-0001');
    expect(list).toHaveLength(0); // 已 confirmed

    const events = audit.listEvents({ asset_id: 'EQ-2024-0001', action: 'rollback' });
    expect(events).toHaveLength(1);
    expect(events[0]?.status).toBe('ok');
  });

  // 用例 3：approver == requested_by → ConflictError(four_eye_violation)；audit 不写
  it('confirm: approver == requested_by → ConflictError(four_eye_violation) + deployment_audit 不写 + pending 仍 pending', () => {
    audit.writeConfirmedEvent({
      snapshot_hash: VALID_HASH_B,
      asset_id: 'EQ-2024-0001',
      action: 'deploy',
      status: 'ok',
      ts: '2026-08-14T00:00:00.000Z',
    });
    audit.writeConfirmedEvent({
      snapshot_hash: VALID_HASH_A,
      asset_id: 'EQ-2024-0001',
      action: 'deploy',
      status: 'ok',
      ts: '2026-08-15T00:00:00.000Z',
    });
    const pending = queue.enqueue({
      asset_id: 'EQ-2024-0001',
      op_type: 'rollback',
      snapshot_hash: VALID_HASH_A,
      requested_by: 'engineer.li',
      payload: { current_snapshot_hash: VALID_HASH_A, reason: 'self-confirm attempt' },
    });

    expect(() =>
      queue.confirm({ pending_id: pending.id, approver: 'engineer.li' }),
    ).toThrowError(ConflictError);

    try {
      queue.confirm({ pending_id: pending.id, approver: 'engineer.li' });
    } catch (e) {
      expect(e).toBeInstanceOf(ConflictError);
      const ce = e as ConflictError;
      expect(ce.code).toBe('four_eye_violation');
      expect(ce.resourceId).toBe(pending.id);
      expect(ce.field).toBe('approver');
    }

    // pending 仍是 pending；deployment_audit 没有 rollback 事件
    const still = queue.read(pending.id);
    expect(still?.status).toBe('pending');
    expect(still?.approver).toBeNull();

    const events = audit.listEvents({ asset_id: 'EQ-2024-0001', action: 'rollback' });
    expect(events).toHaveLength(0);
  });

  // 用例 4：cancel 后再次 confirm → PendingAuditAlreadyFinalisedError
  it('cancel: 一次后再次 confirm → PendingAuditAlreadyFinalisedError（audit 不重复写）', () => {
    const pending = queue.enqueue({
      asset_id: 'EQ-2024-0001',
      op_type: 'target_change',
      snapshot_hash: VALID_HASH_A,
      requested_by: 'engineer.li',
      payload: { new_target_adapter: 'fhir-r5' },
    });
    queue.cancel({ pending_id: pending.id, reason: 'false alarm' });
    expect(() =>
      queue.confirm({ pending_id: pending.id, approver: 'manager.wang' }),
    ).toThrowError(PendingAuditAlreadyFinalisedError);

    const events = audit.listEvents({ asset_id: 'EQ-2024-0001' });
    expect(events).toHaveLength(0);
  });

  // 用例 5：approver 空字符串 → ConflictError(four_eye_violation)
  it('confirm: approver empty string → ConflictError(four_eye_violation)', () => {
    const pending = queue.enqueue({
      asset_id: 'EQ-2024-0001',
      op_type: 'target_change',
      snapshot_hash: VALID_HASH_A,
      requested_by: 'engineer.li',
      payload: {},
    });
    try {
      queue.confirm({ pending_id: pending.id, approver: '' });
      expect.fail('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(ConflictError);
      expect((e as ConflictError).code).toBe('four_eye_violation');
    }
    // pending 仍是 pending
    expect(queue.read(pending.id)?.status).toBe('pending');
  });
});
