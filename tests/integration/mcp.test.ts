/**
 * tests/integration/mcp.test.ts：MCP 端点集成测试。
 *
 * 覆盖 T14 验收：
 *   - MCP 端点可用 curl mock 调用 → 返回 draft JSON
 *   - draft 写入 pending_audit (op_type='target_change', source='mcp')
 *   - 模型不可达时端点返回 503（不偷偷写入 confirm queue）
 *   - GET /mcp/tools 列出 device.draft
 *
 * 测试策略：
 *   - 用 in-memory SQLite 初始化 ledger
 *   - 用 deps.gateway 注入 Mock gateway（绕开真实 ModelGateway fetch）
 *   - 用 app.fetch() 模拟 curl 请求；不启动 HTTP server
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  createMcpServer,
} from '../../src/mcp/server.js';
import {
  openLedgerDb,
  closeLedgerDb,
  truncateAllTables,
  type DbHandle,
} from '../../src/core/ledger/db.js';
import { clearBootHooks } from '../../src/api/boot-hooks.js';
import type { ModelGateway } from '../../src/core/ai/gateway.js';
import type { ChatCompletionRequest, ChatCompletionResult } from '../../src/core/ai/gateway.js';
import type { ModelCallAudit } from '../../src/core/ai/gateway.js';
import {
  ModelUnavailableError,
  ModelSchemaInvalidError,
} from '../../src/core/ai/errors.js';

let db: DbHandle | null = null;

beforeEach(() => {
  db = openLedgerDb({ path: ':memory:' });
});

afterEach(() => {
  if (db) {
    truncateAllTables(db);
    closeLedgerDb(db);
    db = null;
  }
  clearBootHooks();
});

function mockGatewayOk(content: string, parsedJson: unknown): ModelGateway {
  return {
    cfg: {
      base_url: 'http://127.0.0.1:9999/v1',
      api_key: 'sk-test',
      model: 'mock-model',
      timeout_ms: 5000,
    },
    async chatCompletion(_req: ChatCompletionRequest): Promise<ChatCompletionResult> {
      const audit: ModelCallAudit = {
        ts: '2024-01-01T00:00:00.000Z',
        duration_ms: 12,
        model: 'mock-model',
        base_url: 'http://127.0.0.1:9999/v1',
        status: 'ok',
        prompt_messages_count: 2,
        response_chars: content.length,
      };
      return {
        content,
        parsed: true,
        parsed_json: parsedJson,
        audit,
      };
    },
  };
}

function mockGatewayUnavailable(): ModelGateway {
  return {
    cfg: {
      base_url: 'http://127.0.0.1:9999/v1',
      api_key: '',
      model: 'mock-model',
      timeout_ms: 5000,
    },
    async chatCompletion(_req: ChatCompletionRequest): Promise<ChatCompletionResult> {
      throw new ModelUnavailableError('mock unreachable', {
        audit: {
          ts: '2024-01-01T00:00:00.000Z',
          duration_ms: 0,
          model: 'mock-model',
          base_url: 'http://127.0.0.1:9999/v1',
          status: 'error',
          error_kind: 'unreachable',
          error_message: 'mock unreachable',
          prompt_messages_count: 1,
          response_chars: 0,
        },
      });
    },
  };
}

function mockGatewaySchemaInvalid(): ModelGateway {
  return {
    cfg: {
      base_url: 'http://127.0.0.1:9999/v1',
      api_key: '',
      model: 'mock-model',
      timeout_ms: 5000,
    },
    async chatCompletion(_req: ChatCompletionRequest): Promise<ChatCompletionResult> {
      throw new ModelSchemaInvalidError(['missing required field: asset_id'], {
        audit: {
          ts: '2024-01-01T00:00:00.000Z',
          duration_ms: 0,
          model: 'mock-model',
          base_url: 'http://127.0.0.1:9999/v1',
          status: 'error',
          error_kind: 'schema_invalid',
          error_message: 'missing required field: asset_id',
          prompt_messages_count: 1,
          response_chars: 0,
        },
      });
    },
  };
}

describe('MCP endpoint — GET /mcp and /mcp/tools', () => {
  it('GET /mcp returns the server info and tools list', async () => {
    if (!db) throw new Error('db not initialized');
    const { app } = createMcpServer({
      db,
      gateway: mockGatewayOk('{}', {}),
      modelGatewayCfg: {
        base_url: 'http://127.0.0.1:9999/v1',
        api_key: '',
        model: 'mock',
        timeout_ms: 1000,
      },
    });
    const res = await app.fetch(new Request('http://test/mcp'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { name: string; tools: string[] };
    expect(body.name).toBe('lab-route-deploy-mcp');
    expect(body.tools).toContain('device.draft');
  });

  it('GET /mcp/tools lists device.draft with input_schema', async () => {
    if (!db) throw new Error('db not initialized');
    const { app } = createMcpServer({
      db,
      gateway: mockGatewayOk('{}', {}),
      modelGatewayCfg: {
        base_url: 'http://127.0.0.1:9999/v1',
        api_key: '',
        model: 'mock',
        timeout_ms: 1000,
      },
    });
    const res = await app.fetch(new Request('http://test/mcp/tools'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      tools: Array<{ name: string; description: string; input_schema: Record<string, unknown> }>;
    };
    const draft = body.tools.find((t) => t.name === 'device.draft');
    expect(draft).toBeDefined();
    expect(draft!.description).toMatch(/推断|manifest|草稿/);
    expect(draft!.input_schema.required).toEqual(
      expect.arrayContaining(['asset_id', 'description', 'protocol', 'endpoint']),
    );
  });
});

describe('MCP endpoint — POST /mcp/call/device.draft (happy path)', () => {
  it('returns draft JSON and writes pending_audit entry', async () => {
    if (!db) throw new Error('db not initialized');
    const draftParsedJson = {
      asset_id: 'EQ-2024-0001',
      model: 'Roche cobas c701',
      protocol: 'hl7v2-mllp',
      endpoint: { host: '10.0.0.5', port: 6661 },
      target_system: 'LIS',
      target_adapter: 'hl7v2-mllp',
      version: '1.0.0',
      sample_payload: { path: 'data/samples/eq0001.bin' },
      reasoning: 'Roche cobas 系列默认 LIS 直连 MLLP 6661。',
    };
    const { app } = createMcpServer({
      db,
      gateway: mockGatewayOk('{"asset_id":"EQ-2024-0001"}', draftParsedJson),
      modelGatewayCfg: {
        base_url: 'http://127.0.0.1:9999/v1',
        api_key: '',
        model: 'mock',
        timeout_ms: 1000,
      },
    });
    const res = await app.fetch(
      new Request('http://test/mcp/call/device.draft', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          asset_id: 'EQ-2024-0001',
          description: 'Roche cobas c701 检验仪，接入 LIS',
          protocol: 'hl7v2-mllp',
          endpoint: { host: '10.0.0.5', port: 6661, transport: 'tcp' },
          requested_by: 'engineer.lis',
        }),
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      tool: string;
      output: {
        draft: {
          asset_id: string;
          model: string;
          target_system: string;
          version: string;
          reasoning: string;
        };
        pending_audit_id: string;
        source: 'mcp';
      };
    };
    expect(body.ok).toBe(true);
    expect(body.tool).toBe('device.draft');
    expect(body.output.draft.asset_id).toBe('EQ-2024-0001');
    expect(body.output.draft.model).toBe('Roche cobas c701');
    expect(body.output.draft.target_system).toBe('LIS');
    expect(body.output.draft.version).toBe('1.0.0');
    expect(body.output.source).toBe('mcp');
    expect(body.output.pending_audit_id).toMatch(/^[0-9a-f-]{36}$/);

    // 验证 pending_audit 已写入
    const rows = db
      .prepare(`SELECT id, op_type, asset_id, status, payload_json, requested_by
                FROM pending_audit WHERE id = ?`)
      .get(body.output.pending_audit_id) as
      | {
          id: string;
          op_type: string;
          asset_id: string;
          status: string;
          payload_json: string;
          requested_by: string;
        }
      | undefined;
    expect(rows).toBeDefined();
    expect(rows!.op_type).toBe('target_change');
    expect(rows!.asset_id).toBe('EQ-2024-0001');
    expect(rows!.status).toBe('pending');
    expect(rows!.requested_by).toBe('engineer.lis');
    const payload = JSON.parse(rows!.payload_json) as {
      source: string;
      draft: Record<string, unknown>;
    };
    expect(payload.source).toBe('mcp');
    expect(payload.draft.model).toBe('Roche cobas c701');
  });

  it('GET /mcp/drafts lists the draft we just wrote', async () => {
    if (!db) throw new Error('db not initialized');
    const draftParsedJson = {
      asset_id: 'EQ-2024-0002',
      model: 'Mindray BC-6800',
      protocol: 'astm-e1394',
      endpoint: { host: '10.0.0.6', port: 5000 },
      target_system: 'LIS',
      target_adapter: 'lis-binary',
      version: '0.2.1',
      sample_payload: { path: 'data/samples/eq0002.bin' },
      reasoning: 'Mindray 血液分析仪默认 ASTM E1394。',
    };
    const { app } = createMcpServer({
      db,
      gateway: mockGatewayOk('{}', draftParsedJson),
      modelGatewayCfg: {
        base_url: 'http://127.0.0.1:9999/v1',
        api_key: '',
        model: 'mock',
        timeout_ms: 1000,
      },
    });
    const draftRes = await app.fetch(
      new Request('http://test/mcp/call/device.draft', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          asset_id: 'EQ-2024-0002',
          description: 'Mindray 血液分析仪',
          protocol: 'astm-e1394',
          endpoint: { host: '10.0.0.6', port: 5000 },
        }),
      }),
    );
    expect(draftRes.status).toBe(200);
    const draftBody = (await draftRes.json()) as { output: { pending_audit_id: string } };

    const listRes = await app.fetch(new Request('http://test/mcp/drafts'));
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      drafts: Array<{ id: string; asset_id: string; payload: { source: string } }>;
      total: number;
    };
    expect(listBody.total).toBe(1);
    expect(listBody.drafts[0]?.id).toBe(draftBody.output.pending_audit_id);
    expect(listBody.drafts[0]?.asset_id).toBe('EQ-2024-0002');
    expect(listBody.drafts[0]?.payload.source).toBe('mcp');
  });

  it('GET /mcp/drafts/:id returns 404 when id is unknown', async () => {
    if (!db) throw new Error('db not initialized');
    const { app } = createMcpServer({
      db,
      gateway: mockGatewayOk('{}', {}),
      modelGatewayCfg: {
        base_url: 'http://127.0.0.1:9999/v1',
        api_key: '',
        model: 'mock',
        timeout_ms: 1000,
      },
    });
    const res = await app.fetch(new Request('http://test/mcp/drafts/00000000-0000-0000-0000-000000000000'));
    expect(res.status).toBe(404);
  });
});

describe('MCP endpoint — failure semantics (no silent state writes)', () => {
  it('returns 503 model_unavailable and does NOT write to confirm queue', async () => {
    if (!db) throw new Error('db not initialized');
    const { app } = createMcpServer({
      db,
      gateway: mockGatewayUnavailable(),
      modelGatewayCfg: {
        base_url: 'http://127.0.0.1:9999/v1',
        api_key: '',
        model: 'mock',
        timeout_ms: 1000,
      },
    });
    const res = await app.fetch(
      new Request('http://test/mcp/call/device.draft', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          asset_id: 'EQ-2024-0003',
          description: 'some device',
          protocol: 'mqtt',
          endpoint: { host: '10.0.0.7', port: 1883 },
        }),
      }),
    );
    expect(res.status).toBe(503);
    const body = (await res.json()) as { ok: boolean; error: string; audit: { error_kind: string } };
    expect(body.ok).toBe(false);
    expect(body.error).toBe('model_unavailable');
    expect(body.audit.error_kind).toBe('unreachable');

    // 关键：unavailable 时 pending_audit 不该写入
    const pending = db.prepare(`SELECT COUNT(*) as n FROM pending_audit`).get() as { n: number };
    expect(pending.n).toBe(0);
  });

  it('returns 422 model_schema_invalid and does NOT write to confirm queue', async () => {
    if (!db) throw new Error('db not initialized');
    const { app } = createMcpServer({
      db,
      gateway: mockGatewaySchemaInvalid(),
      modelGatewayCfg: {
        base_url: 'http://127.0.0.1:9999/v1',
        api_key: '',
        model: 'mock',
        timeout_ms: 1000,
      },
    });
    const res = await app.fetch(
      new Request('http://test/mcp/call/device.draft', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          asset_id: 'EQ-2024-0004',
          description: 'x',
          protocol: 'mqtt',
          endpoint: { host: '10.0.0.8', port: 1883 },
        }),
      }),
    );
    expect(res.status).toBe(422);
    const pending = db.prepare(`SELECT COUNT(*) as n FROM pending_audit`).get() as { n: number };
    expect(pending.n).toBe(0);
  });

  it('returns 400 tool_failed on input validation failure', async () => {
    if (!db) throw new Error('db not initialized');
    const { app } = createMcpServer({
      db,
      gateway: mockGatewayOk('{}', {}),
      modelGatewayCfg: {
        base_url: 'http://127.0.0.1:9999/v1',
        api_key: '',
        model: 'mock',
        timeout_ms: 1000,
      },
    });
    const res = await app.fetch(
      new Request('http://test/mcp/call/device.draft', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          asset_id: 'INVALID',
          description: '',
          protocol: 'mqtt',
          endpoint: { host: '10.0.0.9', port: 1883 },
        }),
      }),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe('tool_failed');
    expect(body.message).toMatch(/asset_id/);
  });

  it('returns 400 tool_failed on unknown tool name', async () => {
    if (!db) throw new Error('db not initialized');
    const { app } = createMcpServer({
      db,
      gateway: mockGatewayOk('{}', {}),
      modelGatewayCfg: {
        base_url: 'http://127.0.0.1:9999/v1',
        api_key: '',
        model: 'mock',
        timeout_ms: 1000,
      },
    });
    const res = await app.fetch(
      new Request('http://test/mcp/call/nonexistent.tool', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.message).toMatch(/not found/);
  });
});

describe('MCP endpoint — registry duplicate detection', () => {
  it('throws when registering two tools with the same name', async () => {
    if (!db) throw new Error('db not initialized');
    const { createMcpRegistry } = await import('../../src/mcp/server.js');
    const reg = createMcpRegistry();
    reg.register({
      descriptor: {
        name: 'dup.tool',
        description: 'first',
        input_schema: { type: 'object' },
        category: 'analysis',
        writes_state: false,
      },
      run: async () => ({}),
    });
    expect(() =>
      reg.register({
        descriptor: {
          name: 'dup.tool',
          description: 'second',
          input_schema: { type: 'object' },
          category: 'analysis',
          writes_state: false,
        },
        run: async () => ({}),
      }),
    ).toThrow(/already registered/);
  });
});