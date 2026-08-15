/**
 * api/routes/audit.ts：审计事件查询。
 *
 * 端点：
 *   GET /api/audit         → 多过滤（asset_id / snapshot_hash / action / since / until / limit）
 *   GET /api/audit/:asset_id → 单设备审计
 *
 * 权限：audit.read
 */

import { Hono } from 'hono';

import type { ApiEnv, ApiServices } from '../types.js';
import { requirePermission } from '../require-permission.js';
import { enforceRolePermission } from '../auth.js';
import type { AuditAction, AuditStatus } from '../../core/ledger/audit.js';

const ALLOWED_ACTIONS: ReadonlySet<AuditAction> = new Set<AuditAction>([
  'deploy',
  'rollback',
  'sample_ack',
  'confirm',
  'cancel',
  'error',
  'manifest_freeze',
  'protocol_detected',
  'runtime_started',
  'runtime_stopped',
  'heartbeat_missing',
]);

const ALLOWED_STATUS: ReadonlySet<AuditStatus> = new Set<AuditStatus>([
  'ok',
  'error',
  'pending',
  'confirmed',
  'cancelled',
]);

export function buildAuditRoutes(services: ApiServices): Hono<ApiEnv> {
  const app = new Hono<ApiEnv>();

  app.get(
    '/api/audit',
    requirePermission('audit.read'),
    async (c) => {
      enforceRolePermission(c.get('authRole'), 'audit.read', '/api/audit');
      const q = c.req.query();
      const limit = q.limit ? Math.max(1, Math.min(1000, Number(q.limit))) : 100;
      const action = q.action && ALLOWED_ACTIONS.has(q.action as AuditAction)
        ? (q.action as AuditAction)
        : undefined;
      const status = q.status && ALLOWED_STATUS.has(q.status as AuditStatus)
        ? (q.status as AuditStatus)
        : undefined;

      const events = services.audit.listEvents({
        asset_id: q.asset_id,
        snapshot_hash: q.snapshot_hash,
        action,
        status,
        since: q.since,
        until: q.until,
        limit: Number.isFinite(limit) ? limit : 100,
      });
      return c.json({ events, total: events.length });
    },
  );

  app.get(
    '/api/audit/:asset_id',
    requirePermission('audit.read'),
    async (c) => {
      enforceRolePermission(c.get('authRole'), 'audit.read', '/api/audit/:asset_id');
      const assetId = c.req.param('asset_id');
      const q = c.req.query();
      const limit = q.limit ? Math.max(1, Math.min(1000, Number(q.limit))) : 50;
      const events = services.audit.listEvents({
        asset_id: assetId,
        snapshot_hash: q.snapshot_hash,
        action: undefined,
        status: undefined,
        since: q.since,
        until: q.until,
        limit: Number.isFinite(limit) ? limit : 50,
      });
      return c.json({ asset_id: assetId, events, total: events.length });
    },
  );

  return app;
}
