/**
 * mcp/server.ts：MCP 端点（HTTP）+ 工具注册表装配（T14 + T31）。
 *
 * 端点：
 *   GET  /mcp                    → 工具清单
 *   GET  /mcp/tools              → JSON 格式工具清单（含 schema 摘要）
 *   POST /mcp/call/:toolName     → 调用指定工具
 *   GET  /mcp/drafts             → 列出 pending 队列中的 mcp 草稿（仅 target_change）
 *   GET  /mcp/drafts/:id         → 读单条草稿详情
 *
 * 设计动机：
 *   - 极简自研 MCP 风格 HTTP：业务路由器与 Hono / api/index.ts 解耦，避免 model gateway
 *     与业务核心代码意外耦合；MCP 草稿仅作「人类复核材料」，不进 deployment_audit。
 *   - 工具注册表支持扩展（T31：device.suggest_protocol / device.summarize_audit）；
 *     现在共 3 个工具：device.draft / device.suggest_protocol / device.summarize_audit。
 *   - 端点独立启动（不与 /api 共用 token 鉴权）；生产环境用反向代理限制访问即可。
 *
 * 责任链位置：
 *   - 上游：AI 客户端（OpenAI-compatible / Anthropic-compatible agent 适配器）
 *   - 下游：confirm queue（T26）→ device deploy 端点（T12）
 */

import { Hono } from 'hono';

import type { ModelGatewayConfig } from '../core/ai/gateway.js';
import {
  createModelGateway,
  type ModelGateway,
} from '../core/ai/gateway.js';
import type { DbHandle } from '../core/ledger/db.js';
import { AuditService } from '../core/ledger/audit.js';
import {
  handleDeviceDraft,
  handleDeviceSuggestProtocol,
  handleDeviceSummarizeAudit,
  listMcpDrafts,
  ModelUnavailableError,
  ModelProtocolError,
  ModelSchemaInvalidError,
  type DeviceDraftOutput,
} from './handlers.js';
import { createMcpRegistry, type McpRegistry, type McpTool } from './registry.js';
import type { McpToolDescriptor } from './descriptor.js';

// 重导出注册表相关符号；向后兼容（T14 的 mcp.test.ts 仍可通过 server.ts import）。
export {
  createMcpRegistry,
  McpToolAlreadyRegisteredError,
  McpToolNotFoundError,
} from './registry.js';
export type { McpRegistry, McpTool } from './registry.js';
export type { McpToolDescriptor } from './descriptor.js';

/** MCP server 工厂依赖。 */
export interface McpServerDeps {
  db: DbHandle;
  /** 注入的 ModelGateway；未提供时按 modelGatewayCfg 创建。 */
  gateway?: ModelGateway;
  modelGatewayCfg: ModelGatewayConfig;
  /** T31：summarize_audit 需要 AuditService；若未提供则用 db 自建（listEvents 即可）。 */
  audit?: AuditService;
}

/** MCP server 实例：返回 Hono app + 已注册的 registry。 */
export interface McpServer {
  app: Hono;
  registry: McpRegistry;
}

const DEVICE_DRAFT_DESCRIPTOR: McpToolDescriptor = {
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
};

const DEVICE_SUGGEST_PROTOCOL_DESCRIPTOR: McpToolDescriptor = {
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
};

const DEVICE_SUMMARIZE_AUDIT_DESCRIPTOR: McpToolDescriptor = {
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
};

export function createMcpServer(deps: McpServerDeps): McpServer {
  const gateway =
    deps.gateway ?? createModelGateway(deps.modelGatewayCfg);
  const audit = deps.audit ?? new AuditService({ db: deps.db });
  const registry = createMcpRegistry();

  // ─── 注册 device.draft ──────────────────────────────────────────────
  const deviceDraftTool: McpTool = {
    descriptor: DEVICE_DRAFT_DESCRIPTOR,
    run: (input) => handleDeviceDraft(input, { db: deps.db, gateway }),
  };
  registry.register(deviceDraftTool);

  // ─── 注册 device.suggest_protocol ────────────────────────────────────
  const suggestProtocolTool: McpTool = {
    descriptor: DEVICE_SUGGEST_PROTOCOL_DESCRIPTOR,
    run: (input) => handleDeviceSuggestProtocol(input, { gateway }),
  };
  registry.register(suggestProtocolTool);

  // ─── 注册 device.summarize_audit ─────────────────────────────────────
  const summarizeAuditTool: McpTool = {
    descriptor: DEVICE_SUMMARIZE_AUDIT_DESCRIPTOR,
    run: (input) => handleDeviceSummarizeAudit(input, { audit }),
  };
  registry.register(summarizeAuditTool);

  const app = new Hono();

  // ─── GET /mcp ─────────────────────────────────────────────────────────
  app.get('/mcp', (c) =>
    c.json({
      name: 'lab-route-deploy-mcp',
      version: '0.2.0',
      tools: registry.list().map((t) => t.name),
      note: 'POST /mcp/call/:toolName to invoke a tool',
    }),
  );

  // ─── GET /mcp/tools ───────────────────────────────────────────────────
  app.get('/mcp/tools', (c) => c.json({ tools: registry.list() }));

  // ─── POST /mcp/call/:toolName ─────────────────────────────────────────
  app.post('/mcp/call/:toolName', async (c) => {
    const toolName = c.req.param('toolName');
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    try {
      const output = await registry.call(toolName, body);
      return c.json({ ok: true, tool: toolName, output }, 200);
    } catch (e) {
      if (e instanceof ModelUnavailableError) {
        return c.json(
          {
            ok: false,
            tool: toolName,
            error: 'model_unavailable',
            message: e.message,
            audit: e.audit,
          },
          503,
        );
      }
      if (e instanceof ModelProtocolError) {
        return c.json(
          {
            ok: false,
            tool: toolName,
            error: 'model_protocol_error',
            message: e.message,
            status: e.status,
            audit: e.audit,
          },
          502,
        );
      }
      if (e instanceof ModelSchemaInvalidError) {
        return c.json(
          {
            ok: false,
            tool: toolName,
            error: 'model_schema_invalid',
            message: e.message,
            validation_errors: e.validationErrors,
            audit: e.audit,
          },
          422,
        );
      }
      return c.json(
        {
          ok: false,
          tool: toolName,
          error: 'tool_failed',
          message: e instanceof Error ? e.message : String(e),
        },
        400,
      );
    }
  });

  // ─── GET /mcp/drafts ──────────────────────────────────────────────────
  app.get('/mcp/drafts', (c) => {
    const assetId = c.req.query('asset_id');
    const drafts = listMcpDrafts(deps.db, assetId);
    return c.json({ drafts, total: drafts.length });
  });

  // ─── GET /mcp/drafts/:id ──────────────────────────────────────────────
  app.get('/mcp/drafts/:id', (c) => {
    const id = c.req.param('id');
    const all = listMcpDrafts(deps.db).filter((d) => d.id === id);
    if (all.length === 0) {
      return c.json({ error: `mcp draft not found: ${id}` }, 404);
    }
    return c.json({ draft: all[0] });
  });

  return { app, registry };
}

/** 重新导出 DeviceDraftOutput 类型，便于上层 import 单一文件。 */
export type { DeviceDraftOutput };