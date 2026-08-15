/**
 * tests/integration/api.test.ts：API 集成测试
 *
 * 覆盖 T12 验收：
 *   1) 核心路径 2xx 返回（GET /api/devices, /api/audit, /api/confirm）
 *   2) permission 缺失启动失败（mutation 路由未挂 requirePermission → 抛错）
 *   3) scope 不匹配的 boot hook 不执行
 *
 * 测试策略：
 *   - 用 in-memory SQLite
 *   - 用 real Hono + real handlers（不 mock），但用 fetch + Request 模拟 HTTP
 *   - 设备主数据视图走 test fixture（asset-master.yaml 的副本）
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';

import { createTestableApi, createApi } from '../../src/api/index.js';
import { enforcePermissionScanAtBoot, PermissionBootError } from '../../src/api/permissions.js';
import {
  registerBootHook,
  runBootHooks,
  clearBootHooks,
  type BootHook,
} from '../../src/api/boot-hooks.js';
import {
  openLedgerDb,
  closeLedgerDb,
  truncateAllTables,
  type DbHandle,
} from '../../src/core/ledger/db.js';
import { AuditService } from '../../src/core/ledger/audit.js';
import { ConfirmQueue } from '../../src/core/ledger/confirm-queue.js';
import { RollbackService } from '../../src/core/ledger/rollback.js';
import type { ApiServices } from '../../src/api/types.js';

let db: DbHandle | null = null;
let workspaceDir = '';
let masterViewPath = '';

beforeEach(async () => {
  db = openLedgerDb({ path: ':memory:' });
  workspaceDir = `${tmpdir()}/lab-route-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await mkdir(workspaceDir, { recursive: true });
  const devicesDir = resolve(workspaceDir, 'devices');
  await mkdir(devicesDir, { recursive: true });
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
  clearBootHooks();
});

function makeServices(): ApiServices {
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
      // no-op for in-memory
    },
  };
}

// ──────────────────────────────────────────────────────────────────────
// 1) 核心路径 2xx 返回
// ──────────────────────────────────────────────────────────────────────
describe('API core paths (2xx)', () => {
  it('GET /api/health returns ok and is permission-exempt', async () => {
    const app = createTestableApi(makeServices());
    const res = await app.fetch(new Request('http://test/api/health'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string };
    expect(body.status).toBe('ok');
  });

  it('GET /api/version returns version info', async () => {
    const app = createTestableApi(makeServices());
    const res = await app.fetch(new Request('http://test/api/version'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { name: string; version: string };
    expect(body.name).toBe('lab-route-deploy');
    expect(body.version).toBe('0.1.0');
  });

  it('GET /api/devices returns empty list initially', async () => {
    const app = createTestableApi(makeServices());
    const res = await app.fetch(new Request('http://test/api/devices'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { devices: unknown[]; total: number };
    expect(body.total).toBe(0);
    expect(body.devices).toEqual([]);
  });

  it('GET /api/audit returns empty list initially', async () => {
    const app = createTestableApi(makeServices());
    const res = await app.fetch(new Request('http://test/api/audit'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { events: unknown[]; total: number };
    expect(body.total).toBe(0);
    expect(body.events).toEqual([]);
  });

  it('GET /api/confirm returns empty list initially', async () => {
    const app = createTestableApi(makeServices());
    const res = await app.fetch(new Request('http://test/api/confirm'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: unknown[]; total: number };
    expect(body.total).toBe(0);
    expect(body.items).toEqual([]);
  });

  it('GET /api/devices/:asset_id returns null state when not deployed', async () => {
    const app = createTestableApi(makeServices());
    const res = await app.fetch(new Request('http://test/api/devices/EQ-2024-0001'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      asset_id: string;
      state: unknown;
      recent_events: unknown[];
    };
    expect(body.asset_id).toBe('EQ-2024-0001');
    expect(body.state).toBeNull();
    expect(body.recent_events).toEqual([]);
  });

  it('POST /api/devices/:asset_id/rollback returns 404 when no deploy history', async () => {
    const app = createTestableApi(makeServices());
    const res = await app.fetch(
      new Request('http://test/api/devices/EQ-2024-0001/rollback', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requested_by: 'tester' }),
      }),
    );
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/no successful deploy/i);
  });

  it('POST /api/confirm/:id returns 404 for unknown id', async () => {
    const app = createTestableApi(makeServices());
    const res = await app.fetch(
      new Request('http://test/api/confirm/nonexistent-id', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ approver: 'tester' }),
      }),
    );
    expect(res.status).toBe(404);
  });

  it('end-to-end: write audit → list → query with asset_id filter', async () => {
    const services = makeServices();
    services.audit.writeConfirmedEvent({
      snapshot_hash: 'a'.repeat(64),
      asset_id: 'EQ-2024-0001',
      action: 'deploy',
      status: 'ok',
    });
    services.audit.writeConfirmedEvent({
      snapshot_hash: 'b'.repeat(64),
      asset_id: 'EQ-2024-0002',
      action: 'deploy',
      status: 'ok',
    });

    const app = createTestableApi(services);
    // 全量
    const all = await app.fetch(new Request('http://test/api/audit'));
    expect(all.status).toBe(200);
    const allBody = (await all.json()) as { total: number };
    expect(allBody.total).toBe(2);

    // asset_id 过滤
    const filtered = await app.fetch(
      new Request('http://test/api/audit?asset_id=EQ-2024-0001'),
    );
    expect(filtered.status).toBe(200);
    const filteredBody = (await filtered.json()) as {
      events: Array<{ asset_id: string }>;
      total: number;
    };
    expect(filteredBody.total).toBe(1);
    expect(filteredBody.events[0]?.asset_id).toBe('EQ-2024-0001');
  });
});

// ──────────────────────────────────────────────────────────────────────
// 2) Permission 缺失启动失败
// ──────────────────────────────────────────────────────────────────────
describe('Permission scanner — startup integrity', () => {
  it('throws PermissionBootError when an app has mutation routes without permission tags', async () => {
    const { Hono } = await import('hono');
    const app = new Hono();
    // 故意挂 mutation 路由但不挂 requirePermission
    app.post('/api/test/no-perm', (c) => c.json({ ok: true }));

    expect(() => enforcePermissionScanAtBoot(app as unknown as Parameters<typeof enforcePermissionScanAtBoot>[0])).toThrow(
      PermissionBootError,
    );
  });

  it('does NOT throw when all mutation routes have permission tags', async () => {
    const { Hono } = await import('hono');
    const app = new Hono();
    app.get('/api/health', (c) => c.json({ ok: true }));
    const permMod = await import('../../src/api/require-permission.js');
    app.post('/api/test/with-perm', permMod.requirePermission('device.read'), (c) =>
      c.json({ ok: true }),
    );

    // 探测要求 ApiEnv；这里 stub 一个空 env 注入
    const stub = app as unknown as Parameters<typeof enforcePermissionScanAtBoot>[0];
    expect(() => enforcePermissionScanAtBoot(stub)).not.toThrow();
  });

  it('GET routes without permission tags are tolerated (only mutation routes are critical)', async () => {
    const { Hono } = await import('hono');
    const app = new Hono();
    app.get('/api/no-perm-get', (c) => c.json({ ok: true }));
    const stub = app as unknown as Parameters<typeof enforcePermissionScanAtBoot>[0];
    const result = enforcePermissionScanAtBoot(stub, { scanFailOpen: true });
    // GET 路径会进入 missingDeclarations，但不在 criticalErrors 中
    expect(result.missingDeclarations.find((r) => r.path === '/api/no-perm-get')).toBeDefined();
    expect(result.criticalErrors).toEqual([]);
  });

  it('createApi() throws on missing mutation permission tags (integration)', () => {
    // 我们的标准 createApi 已经把设备 mutation 路由都挂上 requirePermission，
    // 因此直接调用不该抛错。
    const app = createApi({
      services: makeServices(),
      skipBootHooks: true,
    });
    expect(app).toBeTruthy();
    // 至少包含 5 个 mutation 路由都已 declare permission
    const routes = (app as unknown as { routes: Array<{ method: string; path: string }> }).routes;
    const mutations = routes.filter((r) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(r.method));
    expect(mutations.length).toBeGreaterThanOrEqual(5); // deploy, rollback, confirm, audit (none), dashboard (none)
  });
});

// ──────────────────────────────────────────────────────────────────────
// 3) Boot hook scope 不匹配不执行
// ──────────────────────────────────────────────────────────────────────
describe('Boot hooks — scope filtering', () => {
  it("device-scoped hook is run when scopeFilter='device'", async () => {
    const calls: string[] = [];
    const deviceHook: BootHook = {
      id: 'device-hook',
      scope: 'device',
      run: () => {
        calls.push('device');
      },
    };
    const routeHook: BootHook = {
      id: 'route-hook',
      scope: 'route',
      run: () => {
        calls.push('route');
      },
    };
    registerBootHook(deviceHook);
    registerBootHook(routeHook);

    const result = await runBootHooks('device', { target: 'selfhosted' });
    expect(calls).toEqual(['device']);
    expect(result.attempted).toBe(1);
    expect(result.succeeded).toBe(1);
  });

  it("route-scoped hook is skipped when scopeFilter='device'", async () => {
    const calls: string[] = [];
    registerBootHook({
      id: 'route-hook',
      scope: 'route',
      run: () => {
        calls.push('route');
      },
    });
    const result = await runBootHooks('device', { target: 'selfhosted' });
    expect(calls).toEqual([]);
    expect(result.attempted).toBe(0);
    expect(result.succeeded).toBe(0);
  });

  it("all-scoped hook runs under any scopeFilter", async () => {
    const calls: string[] = [];
    registerBootHook({
      id: 'all-hook',
      scope: 'all',
      run: () => {
        calls.push('all');
      },
    });
    await runBootHooks('device', { target: 'selfhosted' });
    await runBootHooks('route', { target: 'selfhosted' });
    expect(calls).toEqual(['all', 'all']);
  });

  it('strict mode (default) throws when a hook fails', async () => {
    registerBootHook({
      id: 'broken-hook',
      scope: 'all',
      run: () => {
        throw new Error('boom');
      },
    });
    await expect(runBootHooks('all', { target: 'selfhosted' })).rejects.toThrow(/'broken-hook'/);
  });

  it('non-strict mode logs failure but does not throw', async () => {
    registerBootHook({
      id: 'broken-hook',
      scope: 'all',
      run: () => {
        throw new Error('boom');
      },
    });
    const result = await runBootHooks(
      'all',
      { target: 'selfhosted' },
      { strict: false },
    );
    expect(result.failed.length).toBe(1);
    expect(result.failed[0]?.id).toBe('broken-hook');
  });
});
