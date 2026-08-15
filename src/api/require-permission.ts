/**
 * api/require-permission.ts：声明式 permission middleware。
 *
 * 用途：在路由 handler 前一行用 `app.post('/api/devices/:id/deploy', requirePermission('device.deploy'), handler)`
 *     把 required permission 注入到 c.var.requiredPermission。
 *
 * 实现：
 *   - 用 Symbol 标记 middleware（避免「dry-run middleware 跑 stub context」的不可靠问题）
 *   - middleware 内部仍然 `c.set('requiredPermission', permission)` 让运行期可读
 *   - api/permissions.ts 启动期扫描时通过 Symbol 直接读 declared permission
 *
 * 当前仅做声明注入；T29 引入 api/auth.ts 时再加 401/403 鉴权。
 */

import type { MiddlewareHandler } from 'hono';

import type { ApiEnv } from './types.js';
import type { ApiPermission } from './permissions.js';

/** 标记 middleware 的 declared permission；扫描器直接读它。 */
export const PERMISSION_MARKER: unique symbol = Symbol('lab-route-deploy.permission');

export interface PermissionTaggedMiddleware extends MiddlewareHandler<ApiEnv> {
  [PERMISSION_MARKER]: ApiPermission;
}

export function requirePermission(permission: ApiPermission): PermissionTaggedMiddleware {
  const handler = (async (c, next) => {
    c.set('requiredPermission', permission);
    await next();
  }) as PermissionTaggedMiddleware;
  handler[PERMISSION_MARKER] = permission;
  return handler;
}
