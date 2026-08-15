/**
 * api/routes/devices.ts：设备声明 / 编排 / 台账 的 HTTP 端点。
 *
 * 端点：
 *   GET    /api/devices                       → 台账列表（可选 ?asset_id 过滤）
 *   GET    /api/devices/:asset_id             → 单台账详情（asset_master_view + device_state + 最近 deploy）
 *   POST   /api/devices/:asset_id/deploy      → 触发编排（与 CLI device deploy 等价）
 *   POST   /api/devices/:asset_id/rollback    → 入 pending_audit（四眼原则：人工 confirm）
 *
 * 权限：
 *   list/read 用 audit.read / device.read；deploy / rollback 走 requirePermission 注入。
 *
 * 设计动机：
 *   - 把 CLI deploy.ts 的编排逻辑提到共享的 core/runtime/deployer 模块；本路由
 *     仅做 request 解析 + 权限注入 + 响应序列化。
 *   - rollback 故意不入 deployment_audit，先入 pending_audit，等 T29 / T26 接入
 *     confirm 流程后再升级（已存在 RollbackService.enqueueRollback）。
 */

import { Hono } from 'hono';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';

import type { ApiEnv, ApiServices } from '../types.js';
import { requirePermission } from '../require-permission.js';
import { enforceRolePermission } from '../auth.js';
import {
  assertAssetIdInMasterView,
  loadMasterView,
} from '../../core/manifest/asset-id.js';
import { validateManifestOrThrow } from '../../core/manifest/validate.js';
import { buildDefaultRegistry, buildOutboundAdapter } from '../../cli/commands/deploy.js';
import { createBareRuntimeSync } from '../../runtime/factory.js';
import { createEdgeRuntime } from '../../runtime/factory.js';
import {
  devicePipeline,
  PipelineStageError,
} from '../../core/pipeline/orchestrate.js';
import { DeviceStateMachine } from '../../core/ledger/state.js';
import type { CliContext } from '../../cli/context.js';

/** 路由工厂：注入 services + 可选 cli context（用于读 env 拼装 adapter）。 */
export function buildDevicesRoutes(services: ApiServices): Hono<ApiEnv> {
  const app = new Hono<ApiEnv>();

  // ─── GET /api/devices ──────────────────────────────────────────────────
  app.get(
    '/api/devices',
    requirePermission('device.list'),
    async (c) => {
      enforceRolePermission(c.get('authRole'), 'device.list', '/api/devices');
      const assetIdFilter = c.req.query('asset_id');
      // 简单台账：device_state LEFT JOIN 最近一次 deploy 事件
      const rows = services.db
        .prepare(
          `SELECT
              ds.asset_id,
              ds.status,
              ds.last_heartbeat_at,
              ds.last_data_at,
              (SELECT snapshot_hash FROM deployment_audit
                WHERE asset_id = ds.asset_id AND action='deploy'
                ORDER BY ts DESC, id DESC LIMIT 1) AS last_snapshot_hash
            FROM device_state ds
            ${assetIdFilter ? 'WHERE ds.asset_id = ?' : ''}
            ORDER BY ds.asset_id`,
        )
        .all(...(assetIdFilter ? [assetIdFilter] : [])) as Array<{
          asset_id: string;
          status: string;
          last_heartbeat_at: string | null;
          last_data_at: string | null;
          last_snapshot_hash: string | null;
        }>;
      return c.json({ devices: rows, total: rows.length });
    },
  );

  // ─── GET /api/devices/:asset_id ────────────────────────────────────────
  app.get(
    '/api/devices/:asset_id',
    requirePermission('device.read'),
    async (c) => {
      enforceRolePermission(c.get('authRole'), 'device.read', '/api/devices/:asset_id');
      const assetId = c.req.param('asset_id');
      const deviceRow = services.db
        .prepare(
          `SELECT asset_id, status, last_heartbeat_at, last_data_at, updated_at
             FROM device_state WHERE asset_id = ?`,
        )
        .get(assetId) as
        | {
            asset_id: string;
            status: string;
            last_heartbeat_at: string | null;
            last_data_at: string | null;
            updated_at: string;
          }
        | undefined;

      const recent = services.audit.listEvents({
        asset_id: assetId,
        limit: 20,
      });

      return c.json({
        asset_id: assetId,
        state: deviceRow ?? null,
        recent_events: recent,
      });
    },
  );

  // ─── POST /api/devices/:asset_id/deploy ─────────────────────────────────
  app.post(
    '/api/devices/:asset_id/deploy',
    requirePermission('device.deploy'),
    async (c) => {
      enforceRolePermission(c.get('authRole'), 'device.deploy', '/api/devices/:asset_id/deploy');
      const assetId = c.req.param('asset_id');
      const body = (await c.req.json().catch(() => ({}))) as {
        requested_by?: string;
        sample_base64?: string;
        stub_script?: string;
        skip_route?: boolean;
        /** 测试钩子：覆盖 HL7 MLLP 目标端口（用于跨入口 e2e 测试随机端口的 echo server）。 */
        hl7_mllp_port?: number;
      };

      try {
        const result = await runDeployViaApi(assetId, body, services);
        return c.json(
          {
            asset_id: assetId,
            status: result.status,
            snapshot_hash: result.snapshot_hash,
            events_count: result.events.length,
          },
          200,
        );
      } catch (e) {
        // 400 表示「入参 / manifest 问题」；其他 5xx 视为服务端故障
        if (
          e instanceof Error &&
          (e.message.includes('failed to read device manifest') ||
            e.message.includes('manifest validation'))
        ) {
          return c.json({ error: e.message }, 400);
        }
        return c.json(
          {
            error: e instanceof Error ? e.message : String(e),
            stage: e instanceof PipelineStageError ? e.stage : 'unknown',
          },
          500,
        );
      }
    },
  );

  // ─── POST /api/devices/:asset_id/rollback ───────────────────────────────
  app.post(
    '/api/devices/:asset_id/rollback',
    requirePermission('device.rollback'),
    async (c) => {
      enforceRolePermission(c.get('authRole'), 'device.rollback', '/api/devices/:asset_id/rollback');
      const assetId = c.req.param('asset_id');
      const body = (await c.req.json().catch(() => ({}))) as {
        requested_by?: string;
        reason?: string;
      };
      if (!body.requested_by || typeof body.requested_by !== 'string') {
        return c.json({ error: 'requested_by is required' }, 400);
      }

      // 找最近的 snapshot_hash 作为 current
      const last = services.db
        .prepare(
          `SELECT snapshot_hash FROM deployment_audit
            WHERE asset_id=? AND action='deploy' AND status='ok'
            ORDER BY ts DESC, id DESC LIMIT 1`,
        )
        .get(assetId) as { snapshot_hash: string } | undefined;

      if (!last) {
        return c.json(
          { error: `no successful deploy found for asset_id=${assetId}; cannot rollback` },
          404,
        );
      }

      const pending = services.rollback.enqueueRollback({
        asset_id: assetId,
        current_snapshot_hash: last.snapshot_hash,
        requested_by: body.requested_by,
        reason: body.reason,
      });

      return c.json(
        {
          pending_audit_id: pending.id,
          status: pending.status,
          asset_id: assetId,
          requested_by: body.requested_by,
          note: 'rollback is queued; call POST /api/confirm/:id to confirm',
        },
        202,
      );
    },
  );

  return app;
}

/**
 * 通过 API 触发 deploy 的核心逻辑（与 CLI 复用 runDeploy 风格）。
 * 失败时返回 { status:'error' } 而非 throw —— handler 已封装 try/catch。
 */
async function runDeployViaApi(
  assetId: string,
  body: { sample_base64?: string; stub_script?: string; skip_route?: boolean; hl7_mllp_port?: number },
  services: ApiServices,
): Promise<{ snapshot_hash: string; status: 'ok' | 'error'; events: unknown[] }> {
  // 1) 读 manifest YAML
  const manifestPath = resolve(services.devicesDir, `${assetId}.yaml`);
  let rawYaml: string;
  try {
    rawYaml = await readFile(manifestPath, 'utf8');
  } catch (e) {
    throw new Error(`failed to read device manifest at ${manifestPath}: ${(e as Error).message}`);
  }
  const parsed = parseYaml(rawYaml);
  const manifest = validateManifestOrThrow(parsed);

  // 2) 资产主数据校验
  const view = await loadMasterView(services.masterViewPath);
  assertAssetIdInMasterView(manifest.asset_id, view);

  // 3) 拼装 CLI context（仅 env 必需字段，足以让 buildOutboundAdapter 拿到 HL7/FHIR/LIS 默认端点）。
  //    hl7_mllp_port 可由 body 覆盖（用于跨入口 e2e 测试随机端口的 echo server）。
  const hl7MllpPort = body.hl7_mllp_port ?? 6661;
  const fakeCliContext: CliContext = {
    db: services.db,
    format: 'json',
    stdout: { write: () => true } as unknown as NodeJS.WritableStream,
    stderr: { write: () => true } as unknown as NodeJS.WritableStream,
    close: async () => {},
    env: {
      HL7_MLLP_HOST: '127.0.0.1',
      HL7_MLLP_PORT: hl7MllpPort,
      FHIR_BASE_URL: 'http://127.0.0.1:8080/fhir',
      MODBUS_GATEWAY_HOST: '127.0.0.1',
      MODBUS_GATEWAY_PORT: 502,
      MQTT_BROKER_URL: 'mqtt://127.0.0.1:1883',
      MODEL_BASE_URL: '',
      MODEL_API_KEY: '',
      MODEL: 'noop',
      MODEL_TIMEOUT_MS: 15000,
      REDIS_URL: '',
      DEVICE_MASTER_VIEW_PATH: services.masterViewPath,
      DASHBOARD_PORT: 3000,
      API_PORT: 8787,
      API_TOKEN: '',
      API_TOKENS: '',
      HEARTBEAT_INTERVAL_MS: 10000,
      DEGRADED_THRESHOLD_MS: 30000,
      OFFLINE_THRESHOLD_MS: 120000,
      BUFFER_QUEUE_MAX_ATTEMPTS: 5,
      BUFFER_QUEUE_BASE_DELAY_MS: 1000,
      BUFFER_QUEUE_MAX_DELAY_MS: 300000,
      EDGE_RUNTIME_MODE: 'bare',
      NODE_ENV: 'production',
    },
  };

  // 4) 构造 protocol registry + runtime + adapter
  const registry = buildDefaultRegistry();
  const runtime = body.stub_script
    ? createBareRuntimeSync({ asset_id: manifest.asset_id, stubScriptPath: body.stub_script })
    : await createEdgeRuntime({ mode: fakeCliContext.env.EDGE_RUNTIME_MODE, asset_id: manifest.asset_id });

  const adapter = buildOutboundAdapter(manifest, fakeCliContext);

  // 5) 加载样本字节（若有）
  let sampleBytes: Buffer | null = null;
  if (body.sample_base64) {
    sampleBytes = Buffer.from(body.sample_base64, 'base64');
  } else if (manifest.sample_payload.path) {
    const p = resolve(services.devicesDir, '..', manifest.sample_payload.path);
    try {
      sampleBytes = await readFile(p);
    } catch {
      sampleBytes = null;
    }
  } else if (manifest.sample_payload.inline) {
    sampleBytes = Buffer.from(manifest.sample_payload.inline, 'utf8');
  }

  const stateMachine = new DeviceStateMachine({ db: services.db });

  // 6) 编排
  try {
    const result = await devicePipeline.orchestrate(manifest, {
      registry,
      runtime,
      adapter,
      sampleBytes,
    });
    services.audit.writeConfirmedEvent({
      snapshot_hash: result.snapshot_hash,
      asset_id: manifest.asset_id,
      action: 'deploy',
      status: 'ok',
      extra: {
        protocol: result.protocol,
        control_id: result.route_result.control_id,
        latency_ms: result.route_result.latency_ms,
      },
    });
    stateMachine.onHeartbeat(manifest.asset_id);
    stateMachine.onData(manifest.asset_id);
    return { snapshot_hash: result.snapshot_hash, status: 'ok', events: [...result.events] };
  } catch (e) {
    const snapshotHash =
      e instanceof PipelineStageError && e.events.length > 0
        ? (e.events.find((ev) => 'snapshot_hash' in ev) as { snapshot_hash?: string } | undefined)
            ?.snapshot_hash
        : undefined;
    services.audit.writeConfirmedEvent({
      snapshot_hash: snapshotHash ?? '0'.repeat(64),
      asset_id: manifest.asset_id,
      action: 'deploy',
      status: 'error',
      extra: {
        stage: e instanceof PipelineStageError ? e.stage : 'unknown',
        error: e instanceof Error ? e.message : String(e),
      },
    });
    return {
      snapshot_hash: snapshotHash ?? '',
      status: 'error',
      events:
        e instanceof PipelineStageError
          ? [...e.events]
          : [{ type: 'error', message: e instanceof Error ? e.message : String(e) }],
    };
  }
}
