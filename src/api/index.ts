/**
 * api/index.ts：lab-route-deploy HTTP API（Hono）入口。
 *
 * 端点（基线）：
 *   GET    /api/health                       → 健康检查（豁免 permission）
 *   GET    /api/version                      → 版本号（豁免 permission）
 *   GET    /api/devices                      → 台账列表
 *   GET    /api/devices/:asset_id            → 单台账详情
 *   POST   /api/devices/:asset_id/deploy     → 触发编排
 *   POST   /api/devices/:asset_id/rollback   → 入 pending_audit
 *   GET    /api/audit                        → 多过滤审计查询
 *   GET    /api/audit/:asset_id              → 单设备审计
 *   GET    /api/confirm                      → pending 列表
 *   GET    /api/confirm/:id                  → pending 详情
 *   POST   /api/confirm/:id                  → confirm
 *   DELETE /api/confirm/:id                  → cancel
 *
 * 启动期：
 *   1) enforcePermissionScanAtBoot(app)：mutation 路由缺 permission 启动失败
 *   2) runBootHooks('all', ctx)：恢复 ledger 中历史的边缘容器与审计
 *
 * 源产品能力参考（github_ref/openship/apps/api/src/index.ts）：
 *   - serve({ fetch: app.fetch, port, hostname }, callback)
 *   - enforceRouteScanAtBoot(app) 启动期扫描
 *   - 优雅关停（SIGTERM / SIGINT）：先停 HTTP server，再关 DB
 */

import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { logger as honoLogger } from 'hono/logger';

import type { ApiEnv, ApiServices } from './types.js';
import { enforcePermissionScanAtBoot } from './permissions.js';
import { runBootHooks, type BootHookScope } from './boot-hooks.js';
import { buildDevicesRoutes } from './routes/devices.js';
import { buildAuditRoutes } from './routes/audit.js';
import { buildConfirmRoutes } from './routes/confirm.js';
import { buildMcpRoutes } from './routes/mcp.js';
import type { ModelGatewayConfig } from '../core/ai/gateway.js';
import {
  AuthRequiredError,
  PermissionDeniedError,
  buildAuthOptionsFromEnv,
  tokenAuthMiddleware,
  type AuthMiddlewareOptions,
} from './auth.js';

/** API 启动配置。 */
export interface CreateApiOptions {
  services: ApiServices;
  /** 启动期 hook 行为；'all' 时同时跑 device / route 两 scope。默认 'all'。 */
  bootHookScope?: BootHookScope;
  /** 测试钩子：跳过启动期 permission 扫描（仅注入路由时使用）。 */
  skipPermissionScan?: boolean;
  /** 测试钩子：跳过启动期 hook 执行。 */
  skipBootHooks?: boolean;
  /** 测试钩子：自定义 auth 配置（默认从 env 读取 API_TOKEN / API_TOKENS）。 */
  authOptions?: AuthMiddlewareOptions;
  /** 测试钩子：注入 env 给 buildAuthOptionsFromEnv（默认 process.env）。 */
  authEnv?: { API_TOKEN?: string; API_TOKENS?: string };
  /**
   * T31：MCP API 路由配置（默认从 env 读 MODEL_*）。传 undefined 时不挂载 /api/mcp/*。
   */
  mcpDeps?: { modelGatewayCfg: ModelGatewayConfig };
}

/** 工厂：构造 Hono app + 装路由 + 启动期扫描。 */
export function createApi(opts: CreateApiOptions): Hono<ApiEnv> {
  const app = new Hono<ApiEnv>();
  app.use('*', honoLogger());
  app.use(
    '*',
    cors({
      origin: '*',
      allowMethods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
      allowHeaders: ['Content-Type', 'Authorization', 'X-Token'],
    }),
  );

  // 鉴权中间件：401 / 403 错误归一
  const authOpts = opts.authOptions ?? buildAuthOptionsFromEnv(opts.authEnv ?? process.env);
  app.use('*', tokenAuthMiddleware(authOpts));
  app.onError((err, c) => {
    if (err instanceof AuthRequiredError) {
      return c.json(
        { error: err.message, code: err.code },
        401,
      );
    }
    if (err instanceof PermissionDeniedError) {
      return c.json(
        {
          error: err.message,
          code: err.code,
          required_permission: err.requiredPermission,
          actor_role: err.actorRole,
        },
        403,
      );
    }
    return c.json(
      { error: err instanceof Error ? err.message : String(err), code: 'internal_error' },
      500,
    );
  });

  // 基础路由（豁免 permission）
  app.get('/api/health', (c) =>
    c.json({ status: 'ok', ts: new Date().toISOString() }, 200),
  );
  app.get('/api/version', (c) =>
    c.json({ name: 'lab-route-deploy', version: '0.1.0' }, 200),
  );

  // 业务路由
  app.route('/', buildDevicesRoutes(opts.services));
  app.route('/', buildAuditRoutes(opts.services));
  app.route('/', buildConfirmRoutes(opts.services));

  // T31：MCP API 路由（/api/mcp/tools + /api/mcp/call/:toolName）
  if (opts.mcpDeps) {
    app.route('/', buildMcpRoutes(opts.mcpDeps, opts.services));
  }

  // 启动期扫描：mutation 路由必须 declare permission tag
  if (!opts.skipPermissionScan) {
    enforcePermissionScanAtBoot(app);
  }

  // 启动期 hooks（恢复历史边缘容器等）；scope 由调用方决定
  if (!opts.skipBootHooks) {
    void runBootHooks(opts.bootHookScope ?? 'all', {
      target: 'selfhosted',
      log: (msg) => console.log(`[api-boot] ${msg}`),
    });
  }

  return app;
}

/** 启动 HTTP server（默认 port 8787）；返回 close() 句柄。 */
export interface StartApiOptions extends CreateApiOptions {
  port?: number;
  hostname?: string;
  onListen?: (info: { port: number; hostname: string }) => void;
}

export async function startApi(opts: StartApiOptions): Promise<{
  app: Hono<ApiEnv>;
  close: () => Promise<void>;
}> {
  const app = createApi(opts);
  const port = opts.port ?? Number(process.env.API_PORT ?? 8787);
  const hostname = opts.hostname;

  let resolveListen: () => void = () => {};
  const listenPromise = new Promise<void>((resolve) => {
    resolveListen = resolve;
  });

  const server = serve(
    {
      fetch: app.fetch,
      port,
      ...(hostname ? { hostname } : {}),
    },
    (info) => {
      console.log(`lab-route-deploy API listening on http://${hostname ?? 'localhost'}:${info.port}`);
      opts.onListen?.({ port: info.port, hostname: hostname ?? 'localhost' });
      resolveListen();
    },
  );

  await listenPromise;

  const close = async (): Promise<void> => {
    await new Promise<void>((resolve) => {
      server.close((err) => {
        if (err) console.warn('[api] server.close error:', err);
        resolve();
      });
    });
    await opts.services.close();
  };

  // 信号优雅关停
  let shuttingDown = false;
  const handleSignal = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n${signal} received — shutting down API...`);
    void close().then(() => process.exit(0));
  };
  process.once('SIGTERM', handleSignal);
  process.once('SIGINT', handleSignal);

  return { app, close };
}

/**
 * 测试 / 外部调用入口：仅构造 app，不启动 server。
 * 让 vitest 可以用 app.fetch(request) 直接打端点。
 *
 * 默认 authOptions 关闭（与 T12 兼容：API_TOKEN 空 → 不鉴权）。
 * 测试需要鉴权场景时通过 opts.authOptions / authEnv 显式注入。
 */
export function createTestableApi(
  services: ApiServices,
  opts: { authOptions?: AuthMiddlewareOptions; authEnv?: { API_TOKEN?: string; API_TOKENS?: string } } = {},
): Hono<ApiEnv> {
  return createApi({
    services,
    skipBootHooks: true,
    ...(opts.authOptions ? { authOptions: opts.authOptions } : {}),
    ...(opts.authEnv ? { authEnv: opts.authEnv } : {}),
  });
}
