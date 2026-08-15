/**
 * tests/integration/api-auth.test.ts：T29 REST API 鉴权 + 角色权限扫描集成测试。
 *
 * 覆盖 T29 验收：
 *   1) 无 Token → 401（missing_token）
 *   2) 错 Token → 401（invalid_token）
 *   3) 权限标签缺失启动失败（mutation 路由未挂 requirePermission → PermissionBootError）
 *   4) 越权 → 403（PermissionDeniedError 错误码 + required_permission + actor_role）
 *
 * 测试策略：
 *   - 用 in-memory SQLite + 临时 devices 目录
 *   - 用 createTestableApi 注入 authOptions 直接控制鉴权
 *   - 三种角色：equipment-engineer / it-ops / lab-tech
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';

import { createTestableApi, createApi } from '../../src/api/index.js';
import { enforcePermissionScanAtBoot, PermissionBootError } from '../../src/api/permissions.js';
import {
  buildAuthOptionsFromEnv,
  parseTokenMapping,
  tokenAuthMiddleware,
  AuthRequiredError,
  PermissionDeniedError,
  enforceRolePermission,
  type AuthMiddlewareOptions,
} from '../../src/api/auth.js';
import { roleToPermissions, roleHasPermission, ALL_ROLES } from '../../src/api/roles.js';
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

/** 三角色多 token 鉴权配置（标准 T29 验收 fixture）。 */
const multiRoleAuthOptions: AuthMiddlewareOptions = {
  enabled: true,
  tokenToRole: new Map<string, 'equipment-engineer' | 'it-ops' | 'lab-tech'>([
    ['eng-token-2024', 'equipment-engineer'],
    ['ops-token-2024', 'it-ops'],
    ['lab-token-2024', 'lab-tech'],
  ]),
};

beforeEach(async () => {
  db = openLedgerDb({ path: ':memory:' });
  workspaceDir = `${tmpdir()}/lab-route-auth-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await mkdir(workspaceDir, { recursive: true });
  const devicesDir = resolve(workspaceDir, 'devices');
  await mkdir(devicesDir, { recursive: true });
  masterViewPath = resolve(workspaceDir, 'asset-master.yaml');
  await writeFile(
    masterViewPath,
    `version: 1\nentries:\n  - asset_id: EQ-2024-0001\n    model: TestAnalyzer\n    protocol: hl7v2-mllp\n`,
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
// 1) 无 Token → 401
// ──────────────────────────────────────────────────────────────────────
describe('Auth — missing token', () => {
  it('returns 401 missing_token when X-Token header is absent (auth enabled)', async () => {
    const app = createTestableApi(makeServices(), { authOptions: multiRoleAuthOptions });
    const res = await app.fetch(new Request('http://test/api/devices'));
    expect(res.status).toBe(401);
    const body = (await res.json()) as { code: string; error: string };
    expect(body.code).toBe('missing_token');
    expect(body.error).toMatch(/X-Token/i);
  });

  it('returns 401 on every protected endpoint when token is missing', async () => {
    const app = createTestableApi(makeServices(), { authOptions: multiRoleAuthOptions });
    const endpoints: Array<{ method: string; path: string; body?: object }> = [
      { method: 'GET', path: '/api/devices' },
      { method: 'GET', path: '/api/devices/EQ-2024-0001' },
      { method: 'POST', path: '/api/devices/EQ-2024-0001/deploy', body: {} },
      { method: 'POST', path: '/api/devices/EQ-2024-0001/rollback', body: { requested_by: 'tester' } },
      { method: 'GET', path: '/api/audit' },
      { method: 'GET', path: '/api/confirm' },
      { method: 'POST', path: '/api/confirm/some-id', body: { approver: 'tester' } },
    ];
    for (const ep of endpoints) {
      const res = await app.fetch(
        new Request(`http://test${ep.path}`, {
          method: ep.method,
          headers: { 'content-type': 'application/json' },
          body: ep.body ? JSON.stringify(ep.body) : undefined,
        }),
      );
      expect(res.status, `${ep.method} ${ep.path} should require token`).toBe(401);
    }
  });

  it('exempts /api/health and /api/version from auth (200 without token)', async () => {
    const app = createTestableApi(makeServices(), { authOptions: multiRoleAuthOptions });
    const health = await app.fetch(new Request('http://test/api/health'));
    expect(health.status).toBe(200);
    const version = await app.fetch(new Request('http://test/api/version'));
    expect(version.status).toBe(200);
  });
});

// ──────────────────────────────────────────────────────────────────────
// 2) 错 Token → 401
// ──────────────────────────────────────────────────────────────────────
describe('Auth — wrong token', () => {
  it('returns 401 invalid_token when X-Token does not match any credential', async () => {
    const app = createTestableApi(makeServices(), { authOptions: multiRoleAuthOptions });
    const res = await app.fetch(
      new Request('http://test/api/devices', {
        headers: { 'X-Token': 'wrong-token-9999' },
      }),
    );
    expect(res.status).toBe(401);
    const body = (await res.json()) as { code: string; error: string };
    expect(body.code).toBe('invalid_token');
    expect(body.error).toMatch(/does not match/i);
  });

  it('treats case-sensitive X-Token (lowercase header also accepted)', async () => {
    const app = createTestableApi(makeServices(), { authOptions: multiRoleAuthOptions });
    // hono 是大小写不敏感的 header lookup；x-token 也应被接受
    const res = await app.fetch(
      new Request('http://test/api/devices', {
        headers: { 'x-token': 'eng-token-2024' },
      }),
    );
    expect(res.status).toBe(200);
  });
});

// ──────────────────────────────────────────────────────────────────────
// 3) 权限标签缺失启动失败
// ──────────────────────────────────────────────────────────────────────
describe('Permission scanner — startup integrity (T29)', () => {
  it('throws PermissionBootError when an app has mutation routes without permission tags', async () => {
    const { Hono } = await import('hono');
    const app = new Hono();
    app.post('/api/test/no-perm', (c) => c.json({ ok: true }));
    expect(() =>
      enforcePermissionScanAtBoot(
        app as unknown as Parameters<typeof enforcePermissionScanAtBoot>[0],
      ),
    ).toThrow(PermissionBootError);
  });

  it('createApi() does not throw when all mutation routes have permission tags (integration)', () => {
    const app = createApi({
      services: makeServices(),
      skipBootHooks: true,
      // 关闭 auth 让现有 routes 不被 401 阻塞
      authOptions: { enabled: false, tokenToRole: new Map() },
    });
    expect(app).toBeTruthy();
    const routes = (app as unknown as { routes: Array<{ method: string; path: string }> }).routes;
    const mutations = routes.filter((r) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(r.method));
    // 至少 4 个 mutation 路由：deploy / rollback / confirm POST / confirm DELETE
    expect(mutations.length).toBeGreaterThanOrEqual(4);
  });
});

// ──────────────────────────────────────────────────────────────────────
// 4) 越权 → 403
// ──────────────────────────────────────────────────────────────────────
describe('Role-based permission denial (over-permission → 403)', () => {
  it('lab-tech cannot rollback (no device.rollback) → 403', async () => {
    const app = createTestableApi(makeServices(), { authOptions: multiRoleAuthOptions });
    const res = await app.fetch(
      new Request('http://test/api/devices/EQ-2024-0001/rollback', {
        method: 'POST',
        headers: { 'X-Token': 'lab-token-2024', 'content-type': 'application/json' },
        body: JSON.stringify({ requested_by: 'lab-tester' }),
      }),
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as {
      code: string;
      required_permission: string;
      actor_role: string;
    };
    expect(body.code).toBe('permission_denied');
    expect(body.required_permission).toBe('device.rollback');
    expect(body.actor_role).toBe('lab-tech');
  });

  it('lab-tech cannot confirm → 403', async () => {
    const app = createTestableApi(makeServices(), { authOptions: multiRoleAuthOptions });
    const res = await app.fetch(
      new Request('http://test/api/confirm/some-id', {
        method: 'POST',
        headers: { 'X-Token': 'lab-token-2024', 'content-type': 'application/json' },
        body: JSON.stringify({ approver: 'lab-tester' }),
      }),
    );
    expect(res.status).toBe(403);
  });

  it('equipment-engineer cannot confirm (only it-ops has confirm.write) → 403', async () => {
    const app = createTestableApi(makeServices(), { authOptions: multiRoleAuthOptions });
    const res = await app.fetch(
      new Request('http://test/api/confirm/some-id', {
        method: 'POST',
        headers: { 'X-Token': 'eng-token-2024', 'content-type': 'application/json' },
        body: JSON.stringify({ approver: 'ops-tester' }),
      }),
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as { required_permission: string; actor_role: string };
    expect(body.required_permission).toBe('confirm.write');
    expect(body.actor_role).toBe('equipment-engineer');
  });

  it('equipment-engineer CAN deploy (has device.deploy) → 200 or 4xx (not 403)', async () => {
    const app = createTestableApi(makeServices(), { authOptions: multiRoleAuthOptions });
    const res = await app.fetch(
      new Request('http://test/api/devices/EQ-2024-0001/deploy', {
        method: 'POST',
        headers: { 'X-Token': 'eng-token-2024', 'content-type': 'application/json' },
        body: JSON.stringify({ requested_by: 'eng-tester' }),
      }),
    );
    // 不应是 403；可能是 200（mock 走通）或 4xx（缺 manifest），但权限已通过
    expect(res.status).not.toBe(403);
  });

  it('it-ops CAN rollback (has device.rollback + confirm.write) → 200 or 4xx (not 403)', async () => {
    const app = createTestableApi(makeServices(), { authOptions: multiRoleAuthOptions });
    const res = await app.fetch(
      new Request('http://test/api/devices/EQ-2024-0001/rollback', {
        method: 'POST',
        headers: { 'X-Token': 'ops-token-2024', 'content-type': 'application/json' },
        body: JSON.stringify({ requested_by: 'ops-tester' }),
      }),
    );
    expect(res.status).not.toBe(403);
  });

  it('lab-tech CAN read audit (has audit.read) → 200', async () => {
    const app = createTestableApi(makeServices(), { authOptions: multiRoleAuthOptions });
    const res = await app.fetch(
      new Request('http://test/api/audit', {
        headers: { 'X-Token': 'lab-token-2024' },
      }),
    );
    expect(res.status).toBe(200);
  });
});

// ──────────────────────────────────────────────────────────────────────
// 5) Auth 配置 + 角色映射单元测试
// ──────────────────────────────────────────────────────────────────────
describe('Auth configuration helpers', () => {
  it('parseTokenMapping: parses role:token comma-separated list', () => {
    const map = parseTokenMapping(
      'equipment-engineer:eng-1,it-ops:ops-1,lab-tech:lab-1',
    );
    expect(map.size).toBe(3);
    expect(map.get('eng-1')).toBe('equipment-engineer');
    expect(map.get('ops-1')).toBe('it-ops');
    expect(map.get('lab-1')).toBe('lab-tech');
  });

  it('parseTokenMapping: skips invalid role names', () => {
    const map = parseTokenMapping(
      'equipment-engineer:eng-1,unknown-role:bad-token,it-ops:ops-1',
    );
    expect(map.size).toBe(2);
    expect(map.has('bad-token')).toBe(false);
  });

  it('parseTokenMapping: empty / undefined → empty map', () => {
    expect(parseTokenMapping(undefined).size).toBe(0);
    expect(parseTokenMapping('').size).toBe(0);
    expect(parseTokenMapping('  ').size).toBe(0);
  });

  it('buildAuthOptionsFromEnv: API_TOKENS multi-mode takes precedence', () => {
    const opts = buildAuthOptionsFromEnv({
      API_TOKEN: 'single-token',
      API_TOKENS: 'equipment-engineer:eng-1,it-ops:ops-1',
    });
    expect(opts.enabled).toBe(true);
    expect(opts.tokenToRole.size).toBe(2);
    expect(opts.tokenToRole.get('eng-1')).toBe('equipment-engineer');
  });

  it('buildAuthOptionsFromEnv: API_TOKEN alone → single token, equipment-engineer role', () => {
    const opts = buildAuthOptionsFromEnv({ API_TOKEN: 'just-one' });
    expect(opts.enabled).toBe(true);
    expect(opts.tokenToRole.size).toBe(1);
    expect(opts.tokenToRole.get('just-one')).toBe('equipment-engineer');
  });

  it('buildAuthOptionsFromEnv: both empty → auth disabled (T12 backward compat)', () => {
    const opts = buildAuthOptionsFromEnv({ API_TOKEN: '', API_TOKENS: '' });
    expect(opts.enabled).toBe(false);
    expect(opts.tokenToRole.size).toBe(0);
  });
});

// ──────────────────────────────────────────────────────────────────────
// 6) 角色 ↔ permission 映射表
// ──────────────────────────────────────────────────────────────────────
describe('Role → permissions mapping', () => {
  it('equipment-engineer can deploy/list/read/audit but NOT rollback/confirm.write', () => {
    const perms = roleToPermissions('equipment-engineer');
    expect(perms).toContain('device.deploy');
    expect(perms).toContain('device.list');
    expect(perms).toContain('device.read');
    expect(perms).toContain('audit.read');
    expect(perms).not.toContain('device.rollback');
    expect(perms).not.toContain('confirm.write');
  });

  it('it-ops has all 8 permissions including rollback + confirm', () => {
    const perms = roleToPermissions('it-ops');
    expect(perms).toContain('device.deploy');
    expect(perms).toContain('device.rollback');
    expect(perms).toContain('confirm.write');
    expect(perms).toContain('confirm.read');
  });

  it('lab-tech is read-only: no deploy / rollback / confirm.write', () => {
    const perms = roleToPermissions('lab-tech');
    expect(perms).toContain('device.list');
    expect(perms).toContain('device.read');
    expect(perms).toContain('audit.read');
    expect(perms).not.toContain('device.deploy');
    expect(perms).not.toContain('device.rollback');
    expect(perms).not.toContain('confirm.write');
  });

  it('roleHasPermission returns true only for granted permissions', () => {
    expect(roleHasPermission('equipment-engineer', 'device.deploy')).toBe(true);
    expect(roleHasPermission('equipment-engineer', 'device.rollback')).toBe(false);
    expect(roleHasPermission('lab-tech', 'device.deploy')).toBe(false);
    expect(roleHasPermission('it-ops', 'confirm.write')).toBe(true);
  });

  it('ALL_ROLES lists all three defined roles', () => {
    expect(ALL_ROLES).toEqual(['equipment-engineer', 'it-ops', 'lab-tech']);
    expect(ALL_ROLES.length).toBe(3);
  });
});

// ──────────────────────────────────────────────────────────────────────
// 7) Auth 中间件 / 工具函数单测
// ──────────────────────────────────────────────────────────────────────
describe('Auth middleware and helpers', () => {
  it('tokenAuthMiddleware: enabled=false → next() without checks', async () => {
    const { Hono } = await import('hono');
    const app = new Hono();
    let nextCalled = false;
    app.use('*', tokenAuthMiddleware({ enabled: false, tokenToRole: new Map() }));
    app.get('/test', (c) => {
      nextCalled = true;
      return c.json({ ok: true });
    });
    const res = await app.fetch(new Request('http://test/test'));
    expect(res.status).toBe(200);
    expect(nextCalled).toBe(true);
  });

  it('tokenAuthMiddleware: enabled=true, no token → 401 (via onError mapping)', async () => {
    // 走 createApi() 路径，createApi 已挂 onError 把 AuthRequiredError → 401
    const app = createTestableApi(makeServices(), {
      authOptions: {
        enabled: true,
        tokenToRole: new Map([['good-token', 'it-ops']]),
      },
    });
    // 路径落到 /api/devices 而不是 /api/health 才需要 token
    const res = await app.fetch(new Request('http://test/api/devices'));
    expect(res.status).toBe(401);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe('missing_token');
  });

  it('tokenAuthMiddleware: wrong token → 401 invalid_token', async () => {
    const app = createTestableApi(makeServices(), {
      authOptions: {
        enabled: true,
        tokenToRole: new Map([['good-token', 'it-ops']]),
      },
    });
    const res = await app.fetch(
      new Request('http://test/api/devices', { headers: { 'X-Token': 'bad-token' } }),
    );
    expect(res.status).toBe(401);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe('invalid_token');
  });

  it('enforceRolePermission: undefined role + enabled=false → no throw (T12 compat)', () => {
    expect(() => enforceRolePermission(undefined, 'device.deploy', '/api/test')).not.toThrow();
  });

  it('enforceRolePermission: defined role without permission → PermissionDeniedError', () => {
    expect(() => enforceRolePermission('lab-tech', 'device.deploy', '/api/test')).toThrow(
      PermissionDeniedError,
    );
  });

  it('enforceRolePermission: defined role with permission → no throw', () => {
    expect(() => enforceRolePermission('it-ops', 'device.deploy', '/api/test')).not.toThrow();
  });
});
