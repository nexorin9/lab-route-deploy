/**
 * tests/integration/cross-entrypoint-helpers.ts：T33 cross-entrypoint 公共工具。
 *
 * 把以下 4 件事打包成「同一份 in-process 设施」：
 *   1) in-memory ledger SQLite（共享 1 个 DbHandle 给 CLI / API / MCP / Dashboard）
 *   2) in-process Hono app（createTestableApi），用 app.fetch(req) 调端点，无需启端口
 *   3) CLI 上下文（createCliContext）：用同一 DB，让 CLI 与 API 真正看到对方写入
 *   4) Dashboard 入口（createDashboardHandler）：用注入 fetch 把 /dashboard/api/* 反代到 Hono
 *
 * 调用方：cross-entrypoint.e2e.test.ts
 */

import { resolve } from 'node:path';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';

import {
  openLedgerDb,
  closeLedgerDb,
  truncateAllTables,
  type DbHandle,
} from '../../src/core/ledger/db.js';
import { AuditService } from '../../src/core/ledger/audit.js';
import { RollbackService } from '../../src/core/ledger/rollback.js';
import { ConfirmQueue } from '../../src/core/ledger/confirm-queue.js';
import { createTestableApi } from '../../src/api/index.js';
import type { ApiServices } from '../../src/api/types.js';
import { createCliContext, type CliContext } from '../../src/cli/context.js';
import { createDashboardHandler } from '../../src/dashboard/server.js';

/** dashboard handler 的函数签名（直接复用 createDashboardHandler 的返回类型）。 */
export type DashboardHandler = ReturnType<typeof createDashboardHandler>;

/** 仅脱敏 HL7→HIS 设备资产主数据（保证 test 自包含）。 */
export const DEFAULT_MASTER_VIEW_YAML = `version: 1
entries:
  - asset_id: EQ-2024-0001
    model: 临床生化分析仪-A
    protocol: hl7v2-mllp
    location: 检验科-生化室-01
    vendor: 体外诊断-A
    installed_at: 2024-01-15
  - asset_id: EQ-2024-0002
    model: 血球分析仪-B
    protocol: hl7v2-mllp
    location: 检验科-临检室-02
    vendor: 体外诊断-B
    installed_at: 2024-02-20
`;

export const DEFAULT_DEVICE_YAML_0001 = `# 脱敏：HL7 v2 MLLP → HIS
asset_id: EQ-2024-0001
model: 临床生化分析仪-A
protocol: hl7v2-mllp
endpoint:
  host: 10.0.1.21
  port: 6661
target_system: HIS
target_adapter: hl7v2-mllp
version: 1.0.0
sample_payload:
  inline: "MSH|^~\\\\&|IMMUNO|VAL|EMR|HIS|20240115110500||ORU^R01|MSG0000003|P|2.5\\rPID|||PATID0003\\r"
`;

export const DEFAULT_DEVICE_YAML_0002 = `# 脱敏：HL7 v2 MLLP → LIS
asset_id: EQ-2024-0002
model: 血球分析仪-B
protocol: hl7v2-mllp
endpoint:
  host: 10.0.1.22
  port: 6661
target_system: LIS
target_adapter: hl7v2-mllp
version: 1.0.0
sample_payload:
  inline: MSH|^~\\\\&|LIS|FAC|HIS|FAC|20260815120101||ORM^O01|CTRL0002|P|2.5
`;

export interface CrossEntrypointEnv {
  /** 共享 ledger DB。CLI / API / Dashboard 都用它。 */
  db: DbHandle;
  /** 临时工作目录（含 devices/ + asset-master.yaml）。 */
  workspaceDir: string;
  /** 临时工作目录下的 devices/ 子目录。 */
  devicesDir: string;
  /** asset-master.yaml 绝对路径。 */
  masterViewPath: string;
  /** API services 容器（Audit / Rollback / ConfirmQueue 全套）。 */
  services: ApiServices;
  /** Hono app（用 app.fetch(req) 调用，无网络端口）。 */
  app: ReturnType<typeof createTestableApi>;
  /** Dashboard handler（含 i18n / 静态 / 反代）。 */
  dashboard: DashboardHandler;
  /** 构造一个 CliContext（共享 db）。测试用完记得调 close()。 */
  makeCliContext: (format?: 'table' | 'json' | 'quiet') => CliContext;
  /** 关闭所有资源（DB handle + 清理 tmp 目录）。 */
  close: () => Promise<void>;
}

/**
 * 构造一个 cross-entrypoint 测试环境。
 *
 * - db 用 :memory:（每个 beforeEach 独立）
 * - workspaceDir 走 /tmp/lab-cross-entrypoint-<rand>/
 * - dashboard 反代目标用一个内部端口常量 'http://test.invalid/api' + 注入 fetch
 *   把 req.method / URL / body 直接转发给 app.fetch，避免启真实 HTTP server
 */
export async function makeCrossEntrypointEnv(): Promise<CrossEntrypointEnv> {
  const db = openLedgerDb({ path: ':memory:' });
  const workspaceDir = `${tmpdir()}/lab-cross-entrypoint-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const devicesDir = resolve(workspaceDir, 'devices');
  await mkdir(devicesDir, { recursive: true });
  const masterViewPath = resolve(workspaceDir, 'asset-master.yaml');
  await writeFile(masterViewPath, DEFAULT_MASTER_VIEW_YAML, 'utf8');
  await writeFile(resolve(devicesDir, 'EQ-2024-0001.yaml'), DEFAULT_DEVICE_YAML_0001, 'utf8');
  await writeFile(resolve(devicesDir, 'EQ-2024-0002.yaml'), DEFAULT_DEVICE_YAML_0002, 'utf8');

  const audit = new AuditService({ db });
  const rollback = new RollbackService({ db, audit });
  const confirmQueue = new ConfirmQueue({ db, audit, rollback });
  const services: ApiServices = {
    db,
    audit,
    rollback,
    confirmQueue,
    devicesDir,
    masterViewPath,
    close: async () => {
      // no-op（DB 由 close() 统一关）
    },
  };

  const app = createTestableApi(services);

  // Dashboard 反代：用一个内部占位 apiBase + 自定义 fetch 把请求转给 app.fetch(req)。
  // 这样 dashboard handler 不需要真实启 HTTP server，所有验证走 in-process。
  const apiBase = 'http://cross-entrypoint.test';
  const fetchImpl: typeof fetch = async (input, init) => {
    let urlStr: string;
    let body: Uint8Array | undefined;
    let method = 'GET';
    if (typeof input === 'string') {
      urlStr = input;
    } else if (input instanceof URL) {
      urlStr = input.toString();
    } else {
      urlStr = (input as Request).url;
      method = (input as Request).method;
      // 把传入的 Request 当成 GET-only 容器时，不需要 body
    }
    if (init?.method) method = init.method;
    if (init?.body != null) {
      // init.body 可能是 string | Buffer | Uint8Array | ReadableStream
      // 我们只处理 string 与 Buffer；其他类型忽略（dashboard endpoint 仅 body-less / JSON 字符串）
      if (typeof init.body === 'string') {
        body = new TextEncoder().encode(init.body);
      } else if (init.body instanceof Uint8Array) {
        body = init.body;
      } else if (init.body instanceof Buffer) {
        body = new Uint8Array(init.body.buffer, init.body.byteOffset, init.body.byteLength);
      }
    }
    // 把 query 保留
    const reqUrl = urlStr.startsWith(apiBase) ? urlStr : urlStr;
    const reqHeaders = new Headers(init?.headers);
    const req = new Request(reqUrl, {
      method,
      headers: reqHeaders,
      ...(body ? { body } : {}),
    });
    return app.fetch(req);
  };
  const dashboard: DashboardHandler = createDashboardHandler({ apiBase, fetchImpl });

  const close = async (): Promise<void> => {
    try {
      truncateAllTables(db);
    } catch {
      /* ignore */
    }
    closeLedgerDb(db);
    try {
      await rm(workspaceDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  };

  return {
    db,
    workspaceDir,
    devicesDir,
    masterViewPath,
    services,
    app,
    dashboard,
    makeCliContext: (format?: 'table' | 'json' | 'quiet') =>
      createCliContext({
        db,
        skipLoadEnv: true,
        format: format ?? 'json',
      }),
    close,
  };
}

/**
 * 用 Dashboard handler 走一次端到端 GET。
 *
 * - 直接调 dashboard.handle(req)，无需启端口
 * - 返回的 Promise<Response> 含 status / body / headers（按 dashboard 内部实现）
 */
export async function dashboardGet(
  dashboard: DashboardHandler,
  pathname: string,
): Promise<Response> {
  return dashboard(new Request(`http://test${pathname}`));
}

/**
 * 类型补丁：createDashboardHandler 的返回类型对外只暴露 handle 闭包。
 * 这里已通过 ReturnType<typeof createDashboardHandler> 导出 DashboardHandler。
 */
