/**
 * api/routes/mcp.ts：通过 REST API 暴露 MCP 工具（T31 新增）。
 *
 * 端点：
 *   GET  /api/mcp/tools             → 工具清单（含 schema 摘要）
 *   POST /api/mcp/call/:toolName    → 调用指定工具
 *
 * 设计动机：
 *   - mcp/server.ts 的端点（/mcp/*）默认不与 /api 共用 token 鉴权（独立模块，
 *     反向代理隔离）。本任务把同一份 registry 暴露在 /api/mcp/* 下，复用 api
 *     的鉴权 + 角色权限校验；客户端可以根据部署形态选择入口。
 *   - 复用 src/mcp/registry.ts + src/mcp/handlers.ts；本文件仅做 Hono 路由 + 错误归一。
 *
 * 权限：
 *   - GET /api/mcp/tools        → device.read（只读）
 *   - POST /api/mcp/call/:tool  → device.deploy（可能触发 confirm queue 写入）
 *
 * 责任链位置：
 *   - 上游：AI 客户端 / 集成测试
 *   - 下游：mcp/handlers.ts（device.draft / device.suggest_protocol / device.summarize_audit）
 */

import { Hono } from 'hono';

import type { ApiEnv, ApiServices } from '../types.js';
import { requirePermission } from '../require-permission.js';
import { enforceRolePermission } from '../auth.js';
import {
  handleDeviceDraft,
  handleDeviceSuggestProtocol,
  handleDeviceSummarizeAudit,
  ModelUnavailableError,
  ModelProtocolError,
  ModelSchemaInvalidError,
} from '../../mcp/handlers.js';
import {
  createMcpRegistry,
  McpToolNotFoundError,
  type McpRegistry,
  type McpTool,
} from '../../mcp/registry.js';
import type { McpToolDescriptor } from '../../mcp/descriptor.js';
import { createModelGateway, type ModelGateway } from '../../core/ai/gateway.js';
import type { ModelGatewayConfig } from '../../core/ai/gateway.js';
import { AuditService } from '../../core/ledger/audit.js';

/** MCP API 路由工厂依赖。 */
export interface McpApiDeps {
  /** 注入的 ModelGateway；未提供时按 modelGatewayCfg 创建。 */
  gateway?: ModelGateway;
  modelGatewayCfg: ModelGatewayConfig;
}

/** 把工具调用错误归一为 HTTP 状态码 + JSON 响应。 */
function toolErrorResponse(
  e: unknown,
  toolName: string,
): { status: 400 | 404 | 422 | 500 | 502 | 503; body: Record<string, unknown> } {
  if (e instanceof ModelUnavailableError) {
    return {
      status: 503,
      body: {
        ok: false,
        tool: toolName,
        error: 'model_unavailable',
        message: e.message,
        audit: e.audit,
      },
    };
  }
  if (e instanceof ModelProtocolError) {
    return {
      status: 502,
      body: {
        ok: false,
        tool: toolName,
        error: 'model_protocol_error',
        message: e.message,
        status: e.status,
        audit: e.audit,
      },
    };
  }
  if (e instanceof ModelSchemaInvalidError) {
    return {
      status: 422,
      body: {
        ok: false,
        tool: toolName,
        error: 'model_schema_invalid',
        message: e.message,
        validation_errors: e.validationErrors,
        audit: e.audit,
      },
    };
  }
  if (e instanceof McpToolNotFoundError) {
    return {
      status: 404,
      body: { ok: false, tool: toolName, error: 'tool_not_found', message: e.message },
    };
  }
  return {
    status: 400,
    body: {
      ok: false,
      tool: toolName,
      error: 'tool_failed',
      message: e instanceof Error ? e.message : String(e),
    },
  };
}

/**
 * 工厂：构造 MCP API 路由。
 *
 * 注册两个端点：
 *   - GET  /api/mcp/tools         → 工具清单（device.read 权限）
 *   - POST /api/mcp/call/:toolName → 工具调用（device.deploy 权限）
 */
export function buildMcpRoutes(
  deps: McpApiDeps,
  services: ApiServices,
): Hono<ApiEnv> {
  const app = new Hono<ApiEnv>();

  // 装配共享 registry：descriptor + 三个工具的 run closure
  const gateway = deps.gateway ?? createModelGateway(deps.modelGatewayCfg);
  const audit = services.audit ?? new AuditService({ db: services.db });
  const registry: McpRegistry = createMcpRegistry();

  const deviceDraftTool: McpTool = {
    descriptor: {
      name: 'device.draft',
      description:
        '根据工程师填好的部分 manifest（asset_id + 描述 + 协议 + endpoint）推断剩余字段；输出写入 confirm queue 等待人工复核。',
      input_schema: {
        type: 'object',
        required: ['asset_id', 'description', 'protocol', 'endpoint'],
        properties: {
          asset_id: { type: 'string', description: '设备资产号，格式 EQ-YYYY-NNNN' },
          description: { type: 'string', description: '设备描述（一句话自然语言）' },
          protocol: {
            type: 'string',
            enum: ['hl7v2-mllp', 'astm-e1394', 'dicom-dimse', 'mqtt', 'modbus-tcp'],
          },
          endpoint: {
            type: 'object',
            required: ['host', 'port'],
            properties: {
              host: { type: 'string' },
              port: { type: 'integer', minimum: 1, maximum: 65535 },
              path: { type: 'string' },
              transport: {
                type: 'string',
                enum: ['tcp', 'tls', 'http', 'https', 'mqtt', 'mqtts'],
              },
            },
          },
          model_hint: { type: 'string', description: '可选 model 提示' },
          target_system_candidates: {
            type: 'array',
            items: { type: 'string' },
            description: '可选目标系统候选清单',
          },
          requested_by: { type: 'string', description: '申请者标识（写 confirm queue 用）' },
        },
      },
      category: 'draft',
      writes_state: true,
    },
    run: (input) => handleDeviceDraft(input, { db: services.db, gateway }),
  };
  registry.register(deviceDraftTool);

  const suggestProtocolTool: McpTool = {
    descriptor: {
      name: 'device.suggest_protocol',
      description:
        '基于协议探测器候选 + LLM commentary 输出每个候选的通俗解读；不写入 confirm queue / audit（只读）。',
      input_schema: {
        type: 'object',
        properties: {
          asset_id: { type: 'string', description: '设备资产号（可选）' },
          description: { type: 'string', description: '设备描述（一句话自然语言）' },
          endpoint: {
            type: 'object',
            required: ['host', 'port'],
            properties: {
              host: { type: 'string' },
              port: { type: 'integer', minimum: 1, maximum: 65535 },
            },
          },
          sample_base64: { type: 'string', description: 'base64 编码的样本字节流（可选）' },
          candidates: {
            type: 'array',
            description: '协议探测器候选列表（来自 registry.detectAll）',
            items: {
              type: 'object',
              required: ['protocol', 'detector', 'priority', 'confidence'],
              properties: {
                protocol: { type: 'string' },
                detector: { type: 'string' },
                priority: { type: 'integer' },
                confidence: { type: 'number' },
                hints: { type: 'array', items: { type: 'string' } },
              },
            },
          },
        },
      },
      category: 'suggestion',
      writes_state: false,
    },
    run: (input) => handleDeviceSuggestProtocol(input, { gateway }),
  };
  registry.register(suggestProtocolTool);

  const summarizeAuditTool: McpTool = {
    descriptor: {
      name: 'device.summarize_audit',
      description:
        '对 deployment_audit 事件做确定性聚合（by_status / by_action 计数 + 最近 error）；不写入 confirm queue / audit（只读）。',
      input_schema: {
        type: 'object',
        properties: {
          asset_id: { type: 'string', description: '设备资产号（可选；缺省聚合全部）' },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 500,
            description: '最近 N 条事件（缺省 50）',
          },
        },
      },
      category: 'summary',
      writes_state: false,
    },
    run: (input) => handleDeviceSummarizeAudit(input, { audit }),
  };
  registry.register(summarizeAuditTool);

  // ─── GET /api/mcp/tools ─────────────────────────────────────────────
  app.get(
    '/api/mcp/tools',
    requirePermission('device.read'),
    (c) => {
      enforceRolePermission(c.get('authRole'), 'device.read', '/api/mcp/tools');
      const tools: readonly McpToolDescriptor[] = registry.list();
      return c.json({ tools, total: tools.length }, 200);
    },
  );

  // ─── POST /api/mcp/call/:toolName ───────────────────────────────────
  app.post(
    '/api/mcp/call/:toolName',
    requirePermission('device.deploy'),
    async (c) => {
      enforceRolePermission(c.get('authRole'), 'device.deploy', '/api/mcp/call/:toolName');
      const toolName = c.req.param('toolName');
      const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      try {
        const output = await registry.call(toolName, body);
        return c.json({ ok: true, tool: toolName, output }, 200);
      } catch (e) {
        const { status, body: errBody } = toolErrorResponse(e, toolName);
        return c.json(errBody, status);
      }
    },
  );

  return app;
}