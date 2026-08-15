/**
 * api/routes/confirm.ts：confirm queue 的 HTTP 入口（T26 升级版）。
 *
 * T26 升级：
 *   - confirm / cancel 改走 ConfirmQueue 服务（带四眼原则校验）
 *   - 错误归一：
 *     * PendingAuditNotFoundError       → 404
 *     * PendingAuditAlreadyFinalised    → 409
 *     * ConflictError(four_eye_violation) → 409 + 业务码
 *     * NoPreviousSnapshotError         → 422
 *
 * 端点：
 *   GET    /api/confirm                      → pending 列表（可选 ?asset_id）
 *   GET    /api/confirm/:id                  → 单条 pending 详情
 *   POST   /api/confirm/:id  { approver }    → 确认（写 deployment_audit）
 *   DELETE /api/confirm/:id  { reason? }     → 取消
 *
 * 权限：list / read 用 confirm.read；mutate（POST/DELETE）用 confirm.write。
 */

import { Hono } from 'hono';

import type { ApiEnv, ApiServices } from '../types.js';
import { requirePermission } from '../require-permission.js';
import { enforceRolePermission } from '../auth.js';
import { ConflictError } from '../../core/ledger/errors.js';
import {
  NoPreviousSnapshotError,
  PendingAuditAlreadyFinalisedError,
  PendingAuditNotFoundError,
} from '../../core/ledger/rollback.js';

export function buildConfirmRoutes(services: ApiServices): Hono<ApiEnv> {
  const app = new Hono<ApiEnv>();

  app.get(
    '/api/confirm',
    requirePermission('confirm.read'),
    async (c) => {
      enforceRolePermission(c.get('authRole'), 'confirm.read', '/api/confirm');
      const assetId = c.req.query('asset_id');
      const items = services.confirmQueue.listPending(assetId);
      return c.json({ items, total: items.length });
    },
  );

  app.get(
    '/api/confirm/:id',
    requirePermission('confirm.read'),
    async (c) => {
      enforceRolePermission(c.get('authRole'), 'confirm.read', '/api/confirm/:id');
      const id = c.req.param('id');
      const row = services.confirmQueue.read(id);
      if (!row) {
        return c.json({ error: `pending audit entry not found: ${id}` }, 404);
      }
      return c.json({ item: row });
    },
  );

  app.post(
    '/api/confirm/:id',
    requirePermission('confirm.write'),
    async (c) => {
      enforceRolePermission(c.get('authRole'), 'confirm.write', '/api/confirm/:id');
      const id = c.req.param('id');
      const body = (await c.req.json().catch(() => ({}))) as {
        approver?: string;
      };
      if (!body.approver || typeof body.approver !== 'string') {
        return c.json(
          { error: 'approver is required', code: 'invalid_request' },
          400,
        );
      }
      try {
        const result = services.confirmQueue.confirm({
          pending_id: id,
          approver: body.approver,
        });
        const response: Record<string, unknown> = {
          id,
          status: 'confirmed',
          approver: body.approver,
          op_type: result.pending.op_type,
          audit_event_id: result.audit_event_id,
          audit_event_ts: result.audit_event_ts,
        };
        if (result.previous_snapshot_hash !== undefined) {
          response['previous_snapshot_hash'] = result.previous_snapshot_hash;
        }
        return c.json(response, 200);
      } catch (e) {
        if (e instanceof PendingAuditNotFoundError) {
          return c.json({ error: e.message, code: 'not_found' }, 404);
        }
        if (e instanceof PendingAuditAlreadyFinalisedError) {
          return c.json(
            { error: e.message, code: 'already_finalised' },
            409,
          );
        }
        if (e instanceof ConflictError && e.code === 'four_eye_violation') {
          return c.json(
            {
              error: e.message,
              code: 'four_eye_violation',
              field: e.field,
              resource_id: e.resourceId,
            },
            409,
          );
        }
        if (e instanceof NoPreviousSnapshotError) {
          return c.json(
            { error: e.message, code: 'no_previous_snapshot' },
            422,
          );
        }
        return c.json(
          {
            error: e instanceof Error ? e.message : String(e),
            code: 'internal_error',
          },
          500,
        );
      }
    },
  );

  app.delete(
    '/api/confirm/:id',
    requirePermission('confirm.write'),
    async (c) => {
      enforceRolePermission(c.get('authRole'), 'confirm.write', '/api/confirm/:id');
      const id = c.req.param('id');
      const body = (await c.req.json().catch(() => ({}))) as {
        reason?: string;
      };
      try {
        const result = services.confirmQueue.cancel({
          pending_id: id,
          reason: body.reason ?? 'cancelled via API',
        });
        return c.json(
          {
            id,
            status: result.status,
            cancelled_at: result.pending.cancelled_at,
            reason: result.reason,
          },
          200,
        );
      } catch (e) {
        if (e instanceof PendingAuditNotFoundError) {
          return c.json({ error: e.message, code: 'not_found' }, 404);
        }
        if (e instanceof PendingAuditAlreadyFinalisedError) {
          return c.json(
            { error: e.message, code: 'already_finalised' },
            409,
          );
        }
        return c.json(
          {
            error: e instanceof Error ? e.message : String(e),
            code: 'internal_error',
          },
          500,
        );
      }
    },
  );

  return app;
}
