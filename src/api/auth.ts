/**
 * api/auth.ts：本地 Token 鉴权 + 角色权限校验中间件。
 *
 * 源产品能力参考（github_ref/openship/apps/api/src/lib/auth/index.ts）：
 *   - Auth 中间件把"已认证身份"挂到 c.var；
 *   - 与 router-level permission scanner 配合：auth 负责"你是谁"，
 *     permission 负责"你能做什么"，二者在 startup 阶段都要校验。
 *
 * 设计动机（T29）：
 *   - 设备协议路由发布是高风险操作（影响 HIS/LIS/EMR 接收端）。
 *   - 院内典型部署是「单实例 + 反向代理 + 局域网」，本任务提供本地 Token 占位
 *     鉴权：env 配置 token + 角色，请求头 X-Token 校验。
 *   - 与 src/api/permissions.ts 的 requirePermission 协同：
 *       auth.ts → 401（无身份）/ 403（角色权限不足）
 *       requirePermission → middleware 链上的 permission 声明
 *     401 必须早于 403（无身份先于无权限）。
 *
 * 配置：
 *   - API_TOKEN='' (默认) → 鉴权关闭，开放所有端点（保留现有 T12 测试兼容）
 *   - API_TOKEN='s3cret'  → 单一 token，单一角色（默认 equipment-engineer）
 *   - API_TOKENS='eng:eng-token,ops:ops-token,lab:lab-token' → 多 token → 角色映射
 *       优先级：API_TOKENS 优先于 API_TOKEN
 */

import type { Context, MiddlewareHandler, Next } from 'hono';

import type { ApiEnv } from './types.js';
import type { ApiPermission } from './permissions.js';
import { roleHasPermission, type ApiRole } from './roles.js';

declare module 'hono' {
  interface ContextVariableMap {
    /** 当前请求的认证角色（auth 中间件注入）。 */
    authRole?: ApiRole;
  }
}

/** 401 错误：未提供 Token / Token 错误。 */
export class AuthRequiredError extends Error {
  override readonly name = 'AuthRequiredError';
  readonly code: 'missing_token' | 'invalid_token';
  constructor(code: 'missing_token' | 'invalid_token', message: string) {
    super(message);
    this.code = code;
  }
}

/** 403 错误：Token 合法但角色不具备所需 permission。 */
export class PermissionDeniedError extends Error {
  override readonly name = 'PermissionDeniedError';
  readonly code = 'permission_denied';
  readonly requiredPermission: ApiPermission;
  readonly actorRole: ApiRole;
  constructor(requiredPermission: ApiPermission, actorRole: ApiRole, message: string) {
    super(message);
    this.requiredPermission = requiredPermission;
    this.actorRole = actorRole;
  }
}

/** Auth 中间件配置。 */
export interface AuthMiddlewareOptions {
  /** 期望匹配的 token 集合（role:token 解析后）。 */
  readonly tokenToRole: ReadonlyMap<string, ApiRole>;
  /** 是否启用鉴权；false 时直接放行。 */
  readonly enabled: boolean;
  /** 豁免鉴权的路径集合（默认包含 /api/health 和 /api/version）。 */
  readonly exemptPaths?: ReadonlySet<string>;
}

/** 默认豁免鉴权的路径（与 DEFAULT_PERMISSION_EXEMPT_PATHS 保持一致）。 */
export const DEFAULT_AUTH_EXEMPT_PATHS: ReadonlySet<string> = Object.freeze(
  new Set<string>(['/api/health', '/api/version']),
);

/**
 * 解析 token 字符串 → token → 角色 映射。
 *
 * 解析规则：
 *   - 空串 / 未设置 → 空 Map（鉴权关闭）
 *   - 'role:token' 多组用逗号分隔
 *   - 重复 token 取首次出现的角色
 *   - 角色非法则跳过该组（避免静默通过）
 */
export function parseTokenMapping(rawValue: string | undefined): ReadonlyMap<string, ApiRole> {
  const map = new Map<string, ApiRole>();
  if (!rawValue) return map;
  for (const pair of rawValue.split(',')) {
    const trimmed = pair.trim();
    if (!trimmed) continue;
    const idx = trimmed.indexOf(':');
    if (idx <= 0 || idx === trimmed.length - 1) continue;
    const role = trimmed.slice(0, idx).trim() as ApiRole;
    const token = trimmed.slice(idx + 1).trim();
    if (!isApiRole(role)) continue;
    if (!token) continue;
    if (!map.has(token)) map.set(token, role);
  }
  return map;
}

const API_ROLES_SET: ReadonlySet<string> = new Set<string>([
  'equipment-engineer',
  'it-ops',
  'lab-tech',
]);

function isApiRole(value: string): value is ApiRole {
  return API_ROLES_SET.has(value);
}

/**
 * 从 env 中组装 AuthMiddlewareOptions。
 *
 *   - API_TOKENS 优先（多 token 多角色）
 *   - API_TOKEN 单独设置 → 单一 token，角色 = equipment-engineer
 *   - 两者皆空 → enabled=false（鉴权关闭，向后兼容）
 */
export function buildAuthOptionsFromEnv(env: { API_TOKEN?: string; API_TOKENS?: string } | undefined): AuthMiddlewareOptions {
  const apiTokens = env?.API_TOKENS ?? '';
  const apiToken = env?.API_TOKEN ?? '';
  if (apiTokens.trim()) {
    const map = parseTokenMapping(apiTokens);
    return { tokenToRole: map, enabled: map.size > 0 };
  }
  if (apiToken.trim()) {
    const map = new Map<string, ApiRole>([[apiToken.trim(), 'equipment-engineer']]);
    return { tokenToRole: map, enabled: true };
  }
  return { tokenToRole: new Map(), enabled: false };
}

/**
 * Auth 中间件本体。
 *
 * 行为：
 *   1) 未启用 → 立即 next()（鉴权关闭，开放所有端点）
 *   2) 启用 + 无 X-Token 头 → throw AuthRequiredError('missing_token')
 *   3) 启用 + X-Token 不匹配 → throw AuthRequiredError('invalid_token')
 *   4) 启用 + 匹配 → c.set('authRole', role) + next()
 *
 * 注意：本中间件**不**做 permission 校验（permission 由 requirePermission 完成）。
 * 但本任务同时提供 enforceRolePermission() 工具函数，供调用方在 requirePermission
 * 之外做"额外角色级"细粒度检查。
 */
export function tokenAuthMiddleware(opts: AuthMiddlewareOptions): MiddlewareHandler<ApiEnv> {
  const exempt = opts.exemptPaths ?? DEFAULT_AUTH_EXEMPT_PATHS;
  return async (c: Context<ApiEnv>, next: Next) => {
    if (!opts.enabled) {
      await next();
      return;
    }
    if (exempt.has(c.req.path)) {
      await next();
      return;
    }
    const header = c.req.header('X-Token') ?? c.req.header('x-token') ?? '';
    if (!header) {
      throw new AuthRequiredError('missing_token', 'X-Token header is required');
    }
    const role = opts.tokenToRole.get(header);
    if (!role) {
      throw new AuthRequiredError('invalid_token', 'X-Token does not match any known credential');
    }
    c.set('authRole', role);
    await next();
  };
}

/**
 * 角色级 permission 校验工具。
 *
 * 调用方模式：
 *
 *   app.get('/api/devices', tokenAuthMiddleware(authOpts), async (c) => {
 *     const role = c.get('authRole');
 *     if (role) enforceRolePermission(role, 'device.list', '/api/devices');
 *     ...
 *   });
 *
 * 设计动机：当 authOpts.enabled=false 时 c.get('authRole')=undefined，本函数不抛错。
 *            当 enabled=true 时所有路由都应走到这里，role 必有值。
 */
export function enforceRolePermission(
  role: ApiRole | undefined,
  required: ApiPermission,
  contextPath: string,
): asserts role is ApiRole {
  if (!role) {
    // 鉴权关闭：跳过（保留 T12 测试兼容）
    return;
  }
  if (!roleHasPermission(role, required)) {
    throw new PermissionDeniedError(
      required,
      role,
      `role '${role}' lacks required permission '${required}' for ${contextPath}`,
    );
  }
}
