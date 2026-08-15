/**
 * api/permissions.ts：路由级 permission 标签 + 启动期扫描。
 *
 * 源产品能力参考（github_ref/openship/apps/api/src/index.ts）：
 *   - `enforceRouteScanAtBoot(app)`：扫描所有注册的路由，缺失 / 错用 secureRouter
 *     的 mutation 路由在启动期拒绝继续运行。
 *   - 我们的对应：每个路由声明 required permission（如 'device.deploy'），启动期扫
 *     描所有路由与中间件绑定，缺失标签或错挂 mutation 路由的立即抛错退出。
 *
 * 设计动机：
 *   - 设备协议路由发布是高风险操作（影响 LIS/HIS/EMR 接收端）。
 *   - 在 API 启动期就发现权限遗漏，避免上线后某个端点「无 permission 标签 → 默认
 *     越权可调用」的安全漏洞。
 *   - 与 boot-hooks 解耦：permissions 关注**静态扫描**（路由结构合法），boot-hooks
 *     关注**运行时副作用**（启动时恢复边缘容器等）。
 *
 * 实现：
 *   - requirePermission(perm) 返回的 middleware 上挂了 Symbol 标记；扫描器直
 *     接读 Symbol，不依赖 runtime dry-run。
 */

import type { Hono } from 'hono';

import type { ApiEnv } from './types.js';
import { PERMISSION_MARKER } from './require-permission.js';

/** 业务层 permission 枚举（统一在 routes 里 require）。 */
export type ApiPermission =
  | 'device.deploy'
  | 'device.rollback'
  | 'device.list'
  | 'device.read'
  | 'audit.read'
  | 'confirm.write'
  | 'confirm.read'
  | 'health.read';

/** Hono 路由的「声明式 metadata」扩展点。 */
declare module 'hono' {
  interface ContextVariableMap {
    /** 当前路由要求的 permission（在 middleware 内被注入，handler 可读）。 */
    requiredPermission?: ApiPermission;
  }
}

/**
 * 启动期扫描结果。
 *
 * - `missingDeclarations`：mutation 路由声明了 HTTP method + path，但 **没有**
 *   任何 requirePermission 中间件（说明可能被遗漏）。
 * - `criticalErrors`：mutation 路由 + 缺 permission 标签 — 启动失败。
 */
export interface PermissionScanResult {
  readonly totalRoutes: number;
  readonly missingDeclarations: Array<{ method: string; path: string }>;
  readonly criticalErrors: Array<{ method: string; path: string; reason: string }>;
}

/**
 * 启动期扫描 API 路由：
 *
 *   1) 遍历 app.routes，统计每条 path + method。
 *   2) 检查每条路由的 middleware chain 是否包含 declare permission 的中间件。
 *   3) 对「需要 mutation 但无 permission」的路由抛 PermissionBootError 让 API
 *      启动失败。
 */
export class PermissionBootError extends Error {
  override readonly name = 'PermissionBootError';
  readonly criticalErrors: PermissionScanResult['criticalErrors'];
  constructor(message: string, criticalErrors: PermissionScanResult['criticalErrors']) {
    super(message);
    this.criticalErrors = criticalErrors;
  }
}

/** 豁免路由（无需 permission 标签）。通常只放 health probe / docs。 */
export const DEFAULT_PERMISSION_EXEMPT_PATHS: ReadonlySet<string> = Object.freeze(
  new Set<string>(['/api/health', '/api/version']),
);

/** HTTP 方法 → 是否为「写操作」。 */
const MUTATION_METHODS: ReadonlySet<string> = new Set([
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
]);

/**
 * 启动期调用入口（参考 enforceRouteScanAtBoot 命名风格）。
 *
 * 默认行为：发现任何 mutation 路由缺 permission 标签，立即抛 PermissionBootError。
 * 调用方应在 import 后 server.listen 之前调用：
 *
 *     enforcePermissionScanAtBoot(app)
 *     serve({ fetch: app.fetch, port })
 */
export function enforcePermissionScanAtBoot(
  app: Hono<ApiEnv>,
  opts: { scanFailOpen?: boolean; exemptPaths?: ReadonlySet<string> } = {},
): PermissionScanResult {
  const exempt = opts.exemptPaths ?? DEFAULT_PERMISSION_EXEMPT_PATHS;
  // Hono 内部 routes 是 private；但因为我们用 `as unknown as ...` 也可读。
  const routes = (app as unknown as {
    routes: Array<{ method: string; path: string; handler: unknown }>;
  }).routes;
  const missing: Array<{ method: string; path: string }> = [];
  const critical: Array<{ method: string; path: string; reason: string }> = [];

  // Hono v4 把每条路由的 middleware / handler 链每一层都登记成独立 route entry，
  // 所以同一个 (method, path) 可能出现多次。聚合为「一条逻辑路由」检查至少一层
  // declare 了 permission。
  const aggregates = new Map<string, { method: string; path: string; permission?: ApiPermission }>();
  for (const route of routes) {
    const method = route.method.toUpperCase();
    const path = route.path;
    if (exempt.has(path)) continue;

    const key = `${method}|${path}`;
    const declared = readDeclaredPermission(route);
    if (!aggregates.has(key)) {
      aggregates.set(key, { method, path });
    }
    const entry = aggregates.get(key)!;
    if (declared && !entry.permission) entry.permission = declared;
  }

  for (const { method, path, permission } of aggregates.values()) {
    const isMutation = MUTATION_METHODS.has(method);

    if (!permission) {
      if (isMutation) {
        critical.push({
          method,
          path,
          reason: 'mutation route is missing required permission tag',
        });
      } else {
        missing.push({ method, path });
      }
    }
  }

  const result: PermissionScanResult = {
    totalRoutes: routes.length,
    missingDeclarations: missing,
    criticalErrors: critical,
  };

  if (critical.length && !opts.scanFailOpen) {
    throw new PermissionBootError(
      `permission scan failed: ${critical.length} critical route(s) ` +
        `missing permission tags; refusing to start API`,
      critical,
    );
  }

  return result;
}

/**
 * 从 route 的 middleware 链读取 declared permission。
 *
 * Hono 把每个路由的 handler 存为数组（middleware chain）；我们用 Symbol 标记
 * requirePermission 返回的中间件，扫描时直接读 Symbol。
 */
function readDeclaredPermission(route: {
  method: string;
  path: string;
  handler: unknown;
}): ApiPermission | undefined {
  const chain = Array.isArray(route.handler) ? route.handler : [route.handler];
  for (const step of chain) {
    if (!step || typeof step !== 'function') continue;
    const tagged = (step as Record<symbol, unknown>)[PERMISSION_MARKER];
    if (typeof tagged === 'string') return tagged as ApiPermission;
  }
  return undefined;
}
