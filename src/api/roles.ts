/**
 * api/roles.ts：医院角色 → permission 集合的映射。
 *
 * 三种角色（与院内实际岗位对应）：
 *   - 设备科工程师 (equipment-engineer) ：日常设备接入、协议样本验证
 *   - 信息科运维  (it-ops)               ：全栈权限 + 四眼原则下的 confirm/rollback
 *   - 检验科      (lab-tech)              ：只读台账 + 审计查询（不做变更）
 *
 * 设计动机：
 *   - T29 给 REST API 加本地 Token 鉴权 + 角色权限映射；
 *   - 三个角色覆盖 T11 CLI 的全部 6 个子命令的现场使用面：
 *       设备科：device deploy / list / logs / doctor / confirm-queue read
 *       信息科：上述全部 + rollback / confirm-queue confirm / cancel
 *       检验科：list / logs / audit read（不可触发任何变更）
 *   - 角色权限是 T12 启动期 requirePermission('xxx') 的**上层过滤**：
 *     requirePermission 声明「这个端点要哪类 permission」，
 *     角色表声明「这个角色拥有哪类 permission」，二者必须都满足才放行。
 */

import type { ApiPermission } from './permissions.js';

/** 院内三类岗位（与 audit 日志 actor 字段语义一致）。 */
export type ApiRole = 'equipment-engineer' | 'it-ops' | 'lab-tech';

/** 角色 → 拥有的 permission 集合。 */
const ROLE_PERMISSIONS: Readonly<Record<ApiRole, ReadonlyArray<ApiPermission>>> = Object.freeze({
  // 设备科工程师：日常设备接入、样本验证、查看台账；不做 rollback / confirm。
  'equipment-engineer': Object.freeze<ApiPermission[]>([
    'device.deploy',
    'device.list',
    'device.read',
    'audit.read',
    'health.read',
  ]),
  // 信息科运维：全栈权限，包含 rollback / confirm（受四眼原则约束）。
  'it-ops': Object.freeze<ApiPermission[]>([
    'device.deploy',
    'device.rollback',
    'device.list',
    'device.read',
    'audit.read',
    'confirm.write',
    'confirm.read',
    'health.read',
  ]),
  // 检验科：只读，不触发任何变更。
  'lab-tech': Object.freeze<ApiPermission[]>(['device.list', 'device.read', 'audit.read', 'health.read']),
});

/** 角色 → 拥有的 permission 集合（不可变副本）。 */
export function roleToPermissions(role: ApiRole): ReadonlyArray<ApiPermission> {
  return ROLE_PERMISSIONS[role];
}

/** 给定 permission 是否属于该角色。 */
export function roleHasPermission(role: ApiRole, permission: ApiPermission): boolean {
  return ROLE_PERMISSIONS[role].includes(permission);
}

/** 全部已定义角色（调试 / 文档用）。 */
export const ALL_ROLES: ReadonlyArray<ApiRole> = Object.freeze([
  'equipment-engineer',
  'it-ops',
  'lab-tech',
]);
