/**
 * tests/integration/mcp-tools.test.ts：MCP 工具端到端测试（T31）。
 *
 * 覆盖 T31 验收：
 *   - device.draft 端到端：HTTP POST → handler → confirm queue 写入 → 200 + draft
 *   - device.suggest_protocol 候选列表：HTTP POST → handler → ModelGateway（mock）
 *     → 返回 candidates + recommended_protocol + commentary；**不写** confirm queue
 *   - device.summarize_audit 不入 audit：HTTP POST → handler → AuditService.listEvents
 *     → 返回聚合 JSON；**不写** confirm queue / deployment_audit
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
import type {
  ModelGateway,
  ChatCompletionRequest,
  ChatCompletionResult,
  ModelCallAudit,
} from '../../src/core/ai/gateway.js';
import { ModelUnavailableError } from '../../src/core/ai/errors.js';
import { AuditService } from '../../src/core/ledger/audit.js';
import {
  handleDeviceSummarizeAudit,
} from '../../src/mcp/handlers.js';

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

const baseCfg = {
  base_url: 'http://127.0.0.1:9999/v1',
  api_key: '',
  model: 'mock',
  timeout_ms: 1000,
};

describe('MCP tool — device.draft (end-to-end, T31 still supported)', () => {
  it('writes draft to confirm queue and returns 200 + draft JSON', async () => {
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
      gateway: mockGatewayOk('{}', draftParsedJson),
      modelGatewayCfg: baseCfg,
    });
    const res = await app.fetch(
      new Request('http://test/mcp/call/device.draft', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          asset_id: 'EQ-2024-0001',
          description: 'Roche cobas c701 检验仪',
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
      output: { draft: { asset_id: string; model: string }; pending_audit_id: string; source: 'mcp' };
    };
    expect(body.ok).toBe(true);
    expect(body.tool).toBe('device.draft');
    expect(body.output.draft.asset_id).toBe('EQ-2024-0001');
    expect(body.output.draft.model).toBe('Roche cobas c701');
    expect(body.output.source).toBe('mcp');

    // pending_audit 已写入
    const pending = db
      .prepare(`SELECT COUNT(*) as n FROM pending_audit WHERE op_type='target_change'`)
      .get() as { n: number };
    expect(pending.n).toBe(1);
  });
});

describe('MCP tool — device.suggest_protocol (T31 new)', () => {
  it('returns candidates with LLM commentary; does NOT write to confirm queue or audit', async () => {
    if (!db) throw new Error('db not initialized');
    const llmParsedJson = {
      recommended_protocol: 'hl7v2-mllp',
      rationale: '样本含 MSH 头，confidence 高，强烈推荐 HL7 v2 MLLP。',
      candidates: [
        {
          protocol: 'hl7v2-mllp',
          commentary: 'matched MSH|^~\\& header at offset 0; 强信号。',
        },
        {
          protocol: 'astm-e1394',
          commentary: '没有 STX 帧头；样本头部为 ASCII 文本而非 STX。',
        },
      ],
    };
    const { app } = createMcpServer({
      db,
      gateway: mockGatewayOk('{}', llmParsedJson),
      modelGatewayCfg: baseCfg,
    });
    const res = await app.fetch(
      new Request('http://test/mcp/call/device.suggest_protocol', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          asset_id: 'EQ-2024-0007',
          description: 'Roche cobas 检验仪',
          endpoint: { host: '10.0.0.20', port: 6661 },
          candidates: [
            {
              protocol: 'hl7v2-mllp',
              detector: 'hl7v2-mllp-detector',
              priority: 10,
              confidence: 0.98,
              hints: ['matched MSH|^~\\& header at offset 0'],
            },
            {
              protocol: 'astm-e1394',
              detector: 'astm-e1394-detector',
              priority: 20,
              confidence: 0.0,
              hints: ['no ASTM STX frame head and port not in ASTM defaults'],
            },
          ],
        }),
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      tool: string;
      output: {
        candidates: Array<{ protocol: string; commentary: string; confidence: number }>;
        recommended_protocol: string;
        rationale: string;
        source: 'mcp';
        model_audit: { status: string };
      };
    };
    expect(body.ok).toBe(true);
    expect(body.tool).toBe('device.suggest_protocol');
    expect(body.output.recommended_protocol).toBe('hl7v2-mllp');
    expect(body.output.rationale).toMatch(/MSH|confidence/);
    expect(body.output.candidates.length).toBe(2);
    expect(body.output.candidates[0]!.protocol).toBe('hl7v2-mllp');
    expect(body.output.candidates[0]!.commentary).toMatch(/MSH/);
    expect(body.output.candidates[0]!.confidence).toBeCloseTo(0.98);
    expect(body.output.source).toBe('mcp');
    expect(body.output.model_audit.status).toBe('ok');

    // 关键：suggest_protocol 不写入 confirm queue / audit
    const pending = db.prepare(`SELECT COUNT(*) as n FROM pending_audit`).get() as { n: number };
    expect(pending.n).toBe(0);
    const audit = db.prepare(`SELECT COUNT(*) as n FROM deployment_audit`).get() as { n: number };
    expect(audit.n).toBe(0);
  });

  it('returns 503 when model is unavailable (suggest_protocol also fails closed)', async () => {
    if (!db) throw new Error('db not initialized');
    const unavailableGateway: ModelGateway = {
      cfg: { ...baseCfg },
      async chatCompletion(): Promise<ChatCompletionResult> {
        throw new ModelUnavailableError('mock unreachable', {
          audit: {
            ts: '2024-01-01T00:00:00.000Z',
            duration_ms: 0,
            model: 'mock',
            base_url: baseCfg.base_url,
            status: 'error',
            error_kind: 'unreachable',
            error_message: 'mock unreachable',
            prompt_messages_count: 1,
            response_chars: 0,
          },
        });
      },
    };
    const { app } = createMcpServer({
      db,
      gateway: unavailableGateway,
      modelGatewayCfg: baseCfg,
    });
    const res = await app.fetch(
      new Request('http://test/mcp/call/device.suggest_protocol', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          candidates: [],
        }),
      }),
    );
    expect(res.status).toBe(503);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe('model_unavailable');
  });
});

describe('MCP tool — device.summarize_audit (T31 new)', () => {
  it('returns aggregated JSON and does NOT write to deployment_audit', async () => {
    if (!db) throw new Error('db not initialized');
    // 预置 3 条事件：2 deploy ok + 1 error
    const audit = new AuditService({ db });
    audit.writeConfirmedEvent({
      snapshot_hash: 'a'.repeat(64),
      asset_id: 'EQ-2024-0001',
      action: 'deploy',
      status: 'ok',
    });
    audit.writeConfirmedEvent({
      snapshot_hash: 'b'.repeat(64),
      asset_id: 'EQ-2024-0001',
      action: 'deploy',
      status: 'ok',
    });
    audit.writeConfirmedEvent({
      snapshot_hash: 'c'.repeat(64),
      asset_id: 'EQ-2024-0001',
      action: 'sample_ack',
      status: 'error',
    });

    // summarize_audit 不需要 gateway；用 mock 占位（不会被调用）
    const { app } = createMcpServer({
      db,
      gateway: mockGatewayOk('{}', {}),
      modelGatewayCfg: baseCfg,
    });

    const res = await app.fetch(
      new Request('http://test/mcp/call/device.summarize_audit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          asset_id: 'EQ-2024-0001',
          limit: 50,
        }),
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      tool: string;
      output: {
        total_events: number;
        by_status: Record<string, number>;
        by_action: Record<string, number>;
        recent_errors: Array<{ action: string }>;
        summary_text: string;
        source: 'mcp';
        note: string;
      };
    };
    expect(body.ok).toBe(true);
    expect(body.tool).toBe('device.summarize_audit');
    expect(body.output.total_events).toBe(3);
    expect(body.output.by_status.ok).toBe(2);
    expect(body.output.by_status.error).toBe(1);
    expect(body.output.by_action.deploy).toBe(2);
    expect(body.output.by_action.sample_ack).toBe(1);
    expect(body.output.recent_errors.length).toBe(1);
    expect(body.output.recent_errors[0]!.action).toBe('sample_ack');
    expect(body.output.summary_text).toMatch(/3 条|error/);
    expect(body.output.source).toBe('mcp');
    expect(body.output.note).toMatch(/read-only|no state was written/);

    // 关键：summarize_audit 不写 deployment_audit / pending_audit
    // 调用前已有 3 条 deployment_audit；调用后仍是 3 条（不变）
    const auditCount = db.prepare(`SELECT COUNT(*) as n FROM deployment_audit`).get() as { n: number };
    expect(auditCount.n).toBe(3);
    const pendingCount = db.prepare(`SELECT COUNT(*) as n FROM pending_audit`).get() as { n: number };
    expect(pendingCount.n).toBe(0);
  });

  it('unit-level: returns 0 events with a friendly summary on empty ledger', () => {
    if (!db) throw new Error('db not initialized');
    const audit = new AuditService({ db });
    const out = handleDeviceSummarizeAudit(
      { asset_id: 'EQ-2024-9999', limit: 10 },
      { audit },
    );
    expect(out.total_events).toBe(0);
    expect(out.by_status).toEqual({});
    expect(out.by_action).toEqual({});
    expect(out.recent_errors).toEqual([]);
    expect(out.summary_text).toMatch(/暂无|0 条/);
    expect(out.note).toMatch(/read-only/);
  });

  it('returns 400 tool_failed on invalid asset_id', async () => {
    if (!db) throw new Error('db not initialized');
    const { app } = createMcpServer({
      db,
      gateway: mockGatewayOk('{}', {}),
      modelGatewayCfg: baseCfg,
    });
    const res = await app.fetch(
      new Request('http://test/mcp/call/device.summarize_audit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ asset_id: 'INVALID' }),
      }),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe('tool_failed');
    expect(body.message).toMatch(/asset_id/);
  });
});