/**
 * api/types.ts：API 模块共享的类型定义。
 *
 * 设计动机：
 *   - Hono 路由需要 Hono<ApiEnv> 形式声明 Env，Env 包含 Bindings / Variables。
 *   - 在 api/permissions.ts 已经声明了 'requiredPermission' 这一 Variable，
 *     这里集中导出 Bindings / Variables 的类型让路由 handler 共享。
 */

import type { AuditService } from '../core/ledger/audit.js';
import type { ConfirmQueue } from '../core/ledger/confirm-queue.js';
import type { DbHandle } from '../core/ledger/db.js';
import type { RollbackService } from '../core/ledger/rollback.js';

/** 路由 handler 内通过 c.get / c.set 共享的变量类型。 */
export interface ApiVariables {
  /** 当前路由要求的 permission（由 api/permissions.ts 的声明者注入）。 */
  requiredPermission?: import('./permissions.js').ApiPermission;
}

/** API 启动期通过 c.env 读取的环境配置（Hono 的 Bindings）。 */
export interface ApiBindings {
  HL7_MLLP_HOST: string;
  HL7_MLLP_PORT: string;
  FHIR_BASE_URL: string;
  MODBUS_GATEWAY_HOST: string;
  MODBUS_GATEWAY_PORT: string;
  MQTT_BROKER_URL: string;
  DEVICE_MASTER_VIEW_PATH: string;
  DASHBOARD_PORT?: string;
  API_PORT: string;
}

/** Hono env 聚合。 */
export interface ApiEnv {
  Variables: ApiVariables;
  Bindings: ApiBindings;
}

/** API services 容器（通过 createApi 工厂组装，注入到所有路由）。 */
export interface ApiServices {
  readonly db: DbHandle;
  readonly audit: AuditService;
  readonly rollback: RollbackService;
  /** T26：统一 confirm queue 服务（带四眼原则校验）。 */
  readonly confirmQueue: ConfirmQueue;
  /** 启动期使用的 devices 目录（deploy 端点读取 manifest 用）。 */
  readonly devicesDir: string;
  /** 启动期使用的资产主数据视图路径。 */
  readonly masterViewPath: string;
  /** API 关闭时的清理回调（close Ledger DB 等）。 */
  readonly close: () => Promise<void>;
}
