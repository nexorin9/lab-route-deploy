/**
 * tests/integration/confirm-flow.test.ts：T26 confirm-queue CLI + API 联动集成测试
 *
 * 覆盖 2 个跨入口流程：
 *   1) CLI enqueue → API list 可见 → API confirm（approver 不同人）→ audit 写入
 *   2) CLI enqueue → API confirm（approver == requested_by）→ 409 + audit 不写 → CLI cancel
 *
 * 测试策略：
 *   - 用 in-memory SQLite + Hono in-process fetch（无需真实 HTTP server）
 *   - CLI 走真实 runConfirm/runListPending/runCancel 函数（不启子进程），复用 CLI 内部确认逻辑
 *   - 共用一份 DB handle，验证两个入口能正确看到对方写入的数据
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';

import { createTestableApi } from '../../src/api/index.js';
import {
  openLedgerDb,
  closeLedgerDb,
  truncateAllTables,
  type DbHandle,
} from '../../src/core/ledger/db.js';
import { AuditService } from '../../src/core/ledger/audit.js';
import { ConfirmQueue } from '../../src/core/ledger/confirm-queue.js';
import { RollbackService } from '../../src/core/ledger/rollback.js';
import {
  runCancel,
  runConfirm,
  runListPending,
} from '../../src/cli/commands/confirm.js';
import { createCliContext, type CliContext } from '../../src/cli/context.js';
import type { ApiServices } from '../../src/api/types.js';

let db: DbHandle | null = null;
let workspaceDir = '';
let masterViewPath = '';

beforeEach(async () => {
  db = openLedgerDb({ path: ':memory:' });
  workspaceDir = `${tmpdir()}/lab-confirm-flow-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(resolve(workspaceDir, 'devices'), { recursive: true });
  masterViewPath = resolve(workspaceDir, 'asset-master.yaml');
  await writeFile(
    masterViewPath,
    `version: 1\nentries:\n  - asset_id: EQ-2024-0001\n    model: TestAnalyzer\n    protocol: hl7v2-mllp\n  - asset_id: EQ-2024-0002\n    model: BenchMate\n    protocol: fhir-r5\n`,
    'utf8',
  );
});

afterEach(async () => {
  if (db) {
    truncateAllTables(db);
    closeLedgerDb(db);
    db = null;
  }
  if (workspaceDir) {
    await rm(workspaceDir, { recursive: true, force: true });
  }
});

function makeApiServices(): ApiServices {
  if (!db) throw new Error('db not initialized');
  const audit = new AuditService({ db });
  const rollback = new RollbackService({ db, audit });
  const confirmQueue = new ConfirmQueue({ db, audit, rollback });
  return {
    db,
    audit,
    rollback,
    confirmQueue,
    devicesDir: resolve(workspaceDir, 'devices'),
    masterViewPath,
    close: async () => {
      // no-op
    },
  };
}

const VALID_HASH_A = 'a'.repeat(64);
const VALID_HASH_B = 'b'.repeat(64);

function makeCliContext(): CliContext {
  if (!db) throw new Error('db not initialized');
  return createCliContext({
    db,
    skipLoadEnv: true,
    format: 'json',
  });
}

describe('T26 · confirm-flow (CLI ↔ API cross-entrypoint)', () => {
  // 用例 1：CLI enqueue → API list 可见 → API confirm（approver 不同人）→ audit 写入
  it('flow-1: CLI enqueue → API list/confirm (different approver) → audit rollback 写入', async () => {
    // 预置 2 条 ok-deploy（让 previous_snapshot_hash 可查）
    const services = makeApiServices();
    services.audit.writeConfirmedEvent({
      snapshot_hash: VALID_HASH_B,
      asset_id: 'EQ-2024-0001',
      action: 'deploy',
      status: 'ok',
      ts: '2026-08-14T00:00:00.000Z',
    });
    services.audit.writeConfirmedEvent({
      snapshot_hash: VALID_HASH_A,
      asset_id: 'EQ-2024-0001',
      action: 'deploy',
      status: 'ok',
      ts: '2026-08-15T00:00:00.000Z',
    });

    // 1) CLI 端 enqueue（用 CLI 函数 + ctx）
    const cliCtx = makeCliContext();
    const cliQueue = new ConfirmQueue({ db: cliCtx.db });
    const pending = cliQueue.enqueue({
      asset_id: 'EQ-2024-0001',
      op_type: 'rollback',
      snapshot_hash: VALID_HASH_A,
      requested_by: 'engineer.li',
      payload: { current_snapshot_hash: VALID_HASH_A, reason: 'mock rollback' },
      source: 'cli',
    });
    expect(pending.status).toBe('pending');
    cliCtx.close();

    // 2) API 端 list 可见
    const app = createTestableApi(makeApiServices());
    const listRes = await app.fetch(
      new Request('http://test/api/confirm?asset_id=EQ-2024-0001'),
    );
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { items: unknown[]; total: number };
    expect(listBody.total).toBe(1);

    // 3) API 端 confirm（approver 不同人）
    const confirmRes = await app.fetch(
      new Request(`http://test/api/confirm/${pending.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ approver: 'manager.wang' }),
      }),
    );
    expect(confirmRes.status).toBe(200);
    const confirmBody = (await confirmRes.json()) as {
      id: string;
      status: string;
      approver: string;
      previous_snapshot_hash: string;
      audit_event_id: number;
    };
    expect(confirmBody.status).toBe('confirmed');
    expect(confirmBody.approver).toBe('manager.wang');
    expect(confirmBody.previous_snapshot_hash).toBe(VALID_HASH_B);

    // 4) audit 写入了 rollback 事件
    const apiServices = makeApiServices();
    const events = apiServices.audit.listEvents({
      asset_id: 'EQ-2024-0001',
      action: 'rollback',
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.status).toBe('ok');
  });

  // 用例 2：CLI enqueue → API confirm（approver == requested_by）→ 409 + audit 不写 → CLI cancel
  it('flow-2: CLI enqueue → API confirm same approver → 409 four_eye_violation → CLI cancel', async () => {
    const services = makeApiServices();
    services.audit.writeConfirmedEvent({
      snapshot_hash: VALID_HASH_B,
      asset_id: 'EQ-2024-0001',
      action: 'deploy',
      status: 'ok',
      ts: '2026-08-14T00:00:00.000Z',
    });
    services.audit.writeConfirmedEvent({
      snapshot_hash: VALID_HASH_A,
      asset_id: 'EQ-2024-0001',
      action: 'deploy',
      status: 'ok',
      ts: '2026-08-15T00:00:00.000Z',
    });

    // 1) CLI enqueue
    const cliCtx = makeCliContext();
    const cliQueue = new ConfirmQueue({ db: cliCtx.db });
    const pending = cliQueue.enqueue({
      asset_id: 'EQ-2024-0001',
      op_type: 'rollback',
      snapshot_hash: VALID_HASH_A,
      requested_by: 'engineer.li',
      payload: { current_snapshot_hash: VALID_HASH_A },
    });
    cliCtx.close();

    // 2) API confirm with same approver → 409 four_eye_violation
    const app = createTestableApi(makeApiServices());
    const badRes = await app.fetch(
      new Request(`http://test/api/confirm/${pending.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ approver: 'engineer.li' }),
      }),
    );
    expect(badRes.status).toBe(409);
    const errBody = (await badRes.json()) as { code: string; error: string };
    expect(errBody.code).toBe('four_eye_violation');
    expect(errBody.error).toMatch(/four-eye/i);

    // 3) audit 没有 rollback 事件
    const apiServices = makeApiServices();
    const events = apiServices.audit.listEvents({
      asset_id: 'EQ-2024-0001',
      action: 'rollback',
    });
    expect(events).toHaveLength(0);

    // 4) pending 仍 pending（list 还可见）
    const listRes = await app.fetch(new Request('http://test/api/confirm'));
    const listBody = (await listRes.json()) as { items: Array<{ id: string; status: string }>; total: number };
    expect(listBody.total).toBe(1);
    expect(listBody.items[0]?.status).toBe('pending');

    // 5) CLI cancel（用不同 db handle 但同 in-memory；改用同 handle 重新创建 ctx）
    const ctx2 = makeCliContext();
    // 重新灌入 pending（同 DB：内存 DB 在同进程内跨调用是同一个；ctx 重新 open 即可）
    const cancelled = runCancel(pending.id, { reason: 'self-confirm rejected' }, ctx2);
    expect(cancelled.status).toBe('cancelled');

    // 6) 再次 confirm → 409 already_finalised
    const confirmRes2 = await app.fetch(
      new Request(`http://test/api/confirm/${pending.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ approver: 'manager.wang' }),
      }),
    );
    expect(confirmRes2.status).toBe(409);
    const errBody2 = (await confirmRes2.json()) as { code: string };
    expect(errBody2.code).toBe('already_finalised');

    // 7) 验证 listPending CLI 端不再返回该条
    const list = runListPending(ctx2, 'EQ-2024-0001');
    expect(list).toHaveLength(0);
  });
});
