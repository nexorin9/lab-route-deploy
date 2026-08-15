/**
 * mcp/handlers.ts：MCP 工具的 handler 实现（T14 + T31 扩展）。
 *
 * 当前工具：
 *   - device.draft：根据工程师填好的部分 manifest 推断剩余字段；输出写入 confirm queue
 *     （pending_audit，op_type='target_change'，source='mcp'），供人工 confirm。
 *   - device.suggest_protocol（T31）：基于协议探测器候选 + LLM commentary，
 *     输出候选解读（**不写入** confirm queue；只读 + 返回结构化结果）。
 *   - device.summarize_audit（T31）：基于 deployment_audit 事件做确定性聚合
 *     （按 status / action 计数 + 最近 error）；**不写入** confirm queue / audit。
 *
 * 设计动机：
 *   - 模型调用失败时（不可达 / 超时 / schema 校验失败）必须 **降级**，绝不把模型输出
 *     偷偷写进业务状态。
 *   - 模型输出仅作 **草稿**：handler 必须经 confirm queue 才能进入下一步；operation
 *     落地动作（编排 / 上线 / 路由）由 device deploy 接管。
 *
 * 责任链位置：
 *   - 上游：mcp/server.ts 的 POST /mcp 端点 + api/routes/mcp.ts 的 POST /api/mcp/call
 *   - 下游：confirm queue（T26）；最终由 device deploy 触发编排
 */

import { randomUUID } from 'node:crypto';
import { z } from 'zod';

import type { DbHandle } from '../core/ledger/db.js';
import {
  ModelUnavailableError,
  ModelSchemaInvalidError,
  ModelProtocolError,
} from '../core/ai/errors.js';
import type { ModelGateway } from '../core/ai/gateway.js';
import {
  buildProtocolFieldCompleteRequest,
  extractManifestDraft,
  type ProtocolFieldCompleteInput,
} from '../core/ai/prompts/protocol-field-complete.js';
import {
  buildSuggestProtocolRequest,
  extractSuggestProtocol,
  type SuggestProtocolCandidate,
  type SuggestProtocolInput,
} from '../core/ai/prompts/suggest-protocol.js';
import type { SummarizeAuditOutput } from '../core/ai/prompts/summarize-audit.js';
import type { AuditService } from '../core/ledger/audit.js';

// ─── device.draft ────────────────────────────────────────────────────────

/** device.draft 工具的入参 schema（与 ProtocolFieldCompleteInput 对齐）。 */
export const DeviceDraftInputSchema = z.object({
  asset_id: z
    .string()
    .regex(/^EQ-\d{4}-\d{4}$/, 'asset_id must match EQ-YYYY-NNNN'),
  description: z.string().min(1, 'description must not be empty'),
  protocol: z.enum(['hl7v2-mllp', 'astm-e1394', 'dicom-dimse', 'mqtt', 'modbus-tcp']),
  endpoint: z.object({
    host: z.string().min(1),
    port: z.number().int().min(1).max(65535),
    path: z.string().optional(),
    transport: z.enum(['tcp', 'tls', 'http', 'https', 'mqtt', 'mqtts']).optional(),
  }),
  model_hint: z.string().optional(),
  target_system_candidates: z.array(z.string()).optional(),
  /** 申请者（写 confirm queue 时记录 requested_by）。 */
  requested_by: z.string().min(1).optional(),
});
export type DeviceDraftInput = z.infer<typeof DeviceDraftInputSchema>;

/** device.draft 工具的出参（对外 JSON）。 */
export interface DeviceDraftOutput {
  draft: {
    asset_id: string;
    model: string;
    protocol: DeviceDraftInput['protocol'];
    endpoint: DeviceDraftInput['endpoint'];
    target_system: string;
    target_adapter: string;
    version: string;
    sample_payload: { path: string; inline?: string };
    reasoning: string;
  };
  pending_audit_id: string;
  source: 'mcp';
  model_audit: Record<string, unknown>;
  note: string;
}

/** Handler 依赖：db + ModelGateway + now（便于测试）。 */
export interface DeviceDraftHandlerDeps {
  db: DbHandle;
  gateway: ModelGateway;
  now?: () => Date;
}

/**
 * device.draft 工具 handler。
 *
 * 行为契约：
 *   1) 校验输入；
 *   2) 调 ModelGateway 完成结构化推理；
 *   3) 把生成的 draft manifest 写入 pending_audit (op_type='target_change', source='mcp')；
 *   4) 返回 draft + pending_audit_id（供 CLI / API 后续 confirm）。
 *
 * 失败语义：
 *   - 模型不可达 / 超时 / 未配置：抛 ModelUnavailableError；不写 confirm queue。
 *   - 模型响应 schema 校验失败：抛 ModelSchemaInvalidError；不写 confirm queue。
 *   - HTTP 协议错误：抛 ModelProtocolError；不写 confirm queue。
 */
export async function handleDeviceDraft(
  rawInput: unknown,
  deps: DeviceDraftHandlerDeps,
): Promise<DeviceDraftOutput> {
  // 1) 入参校验
  const parsed = DeviceDraftInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`device.draft input validation failed: ${issues}`);
  }
  const input = parsed.data;

  // 2) 构造 prompt + 调 gateway
  const promptInput: ProtocolFieldCompleteInput = {
    asset_id: input.asset_id,
    description: input.description,
    protocol: input.protocol,
    endpoint: input.endpoint,
    model_hint: input.model_hint,
    target_system_candidates: input.target_system_candidates,
  };
  const { messages, response_format } = buildProtocolFieldCompleteRequest(promptInput);

  const result = await deps.gateway.chatCompletion({
    messages,
    response_format,
    temperature: 0.1,
  });

  // 3) 提取草稿字段
  const draft = extractManifestDraft(result.parsed_json);
  if (draft.asset_id !== input.asset_id) {
    // 模型不应该改 asset_id；但若改了直接拒绝（避免误写入）
    throw new ModelSchemaInvalidError([
      `model changed asset_id: input=${input.asset_id} output=${draft.asset_id}`,
    ]);
  }

  // 4) 写 pending_audit
  const now = deps.now ?? (() => new Date());
  const id = randomUUID();
  const requestedAt = now().toISOString();
  const requestedBy = input.requested_by ?? 'mcp:draft';
  const payload = {
    source: 'mcp' as const,
    draft,
    model_audit: { ...result.audit },
  };
  deps.db
    .prepare(
      `INSERT INTO pending_audit
        (id, op_type, asset_id, snapshot_hash, payload_json,
         requested_by, requested_at, status)
       VALUES (?, 'target_change', ?, ?, ?, ?, ?, 'pending')`,
    )
    .run(id, input.asset_id, null, JSON.stringify(payload), requestedBy, requestedAt);

  return {
    draft: {
      asset_id: draft.asset_id,
      model: draft.model,
      protocol: input.protocol,
      endpoint: input.endpoint,
      target_system: draft.target_system,
      target_adapter: draft.target_adapter,
      version: draft.version,
      sample_payload: draft.sample_payload,
      reasoning: draft.reasoning,
    },
    pending_audit_id: id,
    source: 'mcp',
    model_audit: { ...result.audit },
    note:
      'draft written to confirm queue; operator must POST /api/confirm/:id or run `device confirm <id>` to apply',
  };
}

/** 列出 / 读 pending_audit 中的 mcp draft 条目（仅 source='mcp' 且 op_type='target_change'）。 */
export interface McpDraftRow {
  readonly id: string;
  readonly asset_id: string;
  readonly requested_by: string;
  readonly requested_at: string;
  readonly status: 'pending' | 'confirmed' | 'cancelled';
  readonly payload: { source: 'mcp'; draft: Record<string, unknown>; model_audit: Record<string, unknown> };
}

export function listMcpDrafts(
  db: DbHandle,
  asset_id?: string,
): readonly McpDraftRow[] {
  const sql = asset_id
    ? `SELECT id, asset_id, requested_by, requested_at, status, payload_json
       FROM pending_audit
       WHERE op_type='target_change' AND asset_id=?
       ORDER BY requested_at DESC`
    : `SELECT id, asset_id, requested_by, requested_at, status, payload_json
       FROM pending_audit
       WHERE op_type='target_change'
       ORDER BY requested_at DESC`;
  const rows = (asset_id ? db.prepare(sql).all(asset_id) : db.prepare(sql).all()) as Array<{
    id: string;
    asset_id: string;
    requested_by: string;
    requested_at: string;
    status: 'pending' | 'confirmed' | 'cancelled';
    payload_json: string;
  }>;
  return Object.freeze(
    rows.map((r) => ({
      id: r.id,
      asset_id: r.asset_id,
      requested_by: r.requested_by,
      requested_at: r.requested_at,
      status: r.status,
      payload: JSON.parse(r.payload_json) as McpDraftRow['payload'],
    })),
  );
}

// ─── device.suggest_protocol（T31） ──────────────────────────────────────

/** device.suggest_protocol 工具的入参 schema。 */
export const DeviceSuggestProtocolInputSchema = z.object({
  asset_id: z.string().regex(/^EQ-\d{4}-\d{4}$/).optional(),
  description: z.string().optional(),
  endpoint: z
    .object({
      host: z.string().min(1),
      port: z.number().int().min(1).max(65535),
    })
    .optional(),
  /** base64 编码的样本字节流；空时只走 endpoint 端口推断（弱信号）。 */
  sample_base64: z.string().optional(),
  /** 候选列表（由调用方提前跑过 protocol-detector）；空时退化为「仅返回空 candidates」。 */
  candidates: z
    .array(
      z.object({
        protocol: z.enum(['hl7v2-mllp', 'astm-e1394', 'dicom-dimse', 'mqtt', 'modbus-tcp']),
        detector: z.string(),
        priority: z.number().int(),
        confidence: z.number().min(0).max(1),
        hints: z.array(z.string()),
      }),
    )
    .optional(),
});
export type DeviceSuggestProtocolInput = z.infer<typeof DeviceSuggestProtocolInputSchema>;

/** device.suggest_protocol 工具的出参。 */
export interface DeviceSuggestProtocolOutput {
  asset_id?: string;
  /** 候选列表（与 LLM commentary 配对；顺序与输入一致）。 */
  candidates: Array<{
    protocol: SuggestProtocolCandidate['protocol'];
    detector: string;
    priority: number;
    confidence: number;
    hints: readonly string[];
    commentary: string;
  }>;
  /** LLM 推荐的协议；可能为 'unknown'（当候选空时）。 */
  recommended_protocol: string;
  rationale: string;
  /** model 不可达时 audit error_kind；模型调用成功时为 null。 */
  model_audit: Record<string, unknown> | null;
  source: 'mcp';
  note: string;
}

/** Handler 依赖：ModelGateway（required）+ now。 */
export interface DeviceSuggestProtocolHandlerDeps {
  gateway: ModelGateway;
  now?: () => Date;
}

/**
 * device.suggest_protocol handler。
 *
 * 行为契约：
 *   1) 校验输入；
 *   2) 用 base64 解码样本（如提供）；
 *   3) 调 ModelGateway 让 LLM 给候选写 commentary；
 *   4) 返回候选 + commentary（**不写入 confirm queue / audit**）。
 *
 * 失败语义：
 *   - 模型不可达 / 超时：抛 ModelUnavailableError；调用方降级或上层 503。
 *   - 模型 schema 校验失败：抛 ModelSchemaInvalidError。
 *   - 入参缺 candidates 时仍允许调用（返回空 candidates + recommended_protocol='unknown'）。
 */
export async function handleDeviceSuggestProtocol(
  rawInput: unknown,
  deps: DeviceSuggestProtocolHandlerDeps,
): Promise<DeviceSuggestProtocolOutput> {
  const parsed = DeviceSuggestProtocolInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`device.suggest_protocol input validation failed: ${issues}`);
  }
  const input = parsed.data;

  // 候选列表规范化（caller 可能未提供，置空）
  const candidates: SuggestProtocolCandidate[] = (input.candidates ?? []).map((c) => ({
    protocol: c.protocol,
    detector: c.detector,
    priority: c.priority,
    confidence: c.confidence,
    hints: c.hints,
  }));

  // 模型不可达 / 超时：直接抛错（调用方 / API 层捕获后返 503）
  const promptInput: SuggestProtocolInput = {
    candidates,
    description: input.description,
    endpoint: input.endpoint,
    asset_id: input.asset_id,
  };
  const { messages, response_format } = buildSuggestProtocolRequest(promptInput);
  const result = await deps.gateway.chatCompletion({
    messages,
    response_format,
    temperature: 0.1,
  });

  const llmOutput = extractSuggestProtocol(result.parsed_json);

  // 把 LLM commentary 按 protocol 名回填到每个候选
  const candidatesOut = candidates.map((c, idx) => {
    const matchingLlm = llmOutput.candidates.find((o) => o.protocol === c.protocol);
    return {
      protocol: c.protocol,
      detector: c.detector,
      priority: c.priority,
      confidence: c.confidence,
      hints: c.hints,
      commentary: matchingLlm?.commentary ?? llmOutput.candidates[idx]?.commentary ?? '',
    };
  });

  return {
    ...(input.asset_id !== undefined ? { asset_id: input.asset_id } : {}),
    candidates: candidatesOut,
    recommended_protocol: llmOutput.recommended_protocol,
    rationale: llmOutput.rationale,
    model_audit: { ...result.audit },
    source: 'mcp',
    note:
      'suggest_protocol is read-only; the recommended protocol is advisory only and must be confirmed by a human before any deploy',
  };
}

// ─── device.summarize_audit（T31） ────────────────────────────────────────

/** device.summarize_audit 工具的入参 schema。 */
export const DeviceSummarizeAuditInputSchema = z.object({
  asset_id: z.string().regex(/^EQ-\d{4}-\d{4}$/).optional(),
  /** 最近 N 条事件（缺省 50；上限 500）。 */
  limit: z.number().int().min(1).max(500).optional(),
});
export type DeviceSummarizeAuditInput = z.infer<typeof DeviceSummarizeAuditInputSchema>;

/** device.summarize_audit 工具的出参（与 SummarizeAuditOutput 对齐）。 */
export interface DeviceSummarizeAuditOutput extends SummarizeAuditOutput {
  asset_id?: string;
  source: 'mcp';
  note: string;
}

/** Handler 依赖：AuditService（required）+ now。 */
export interface DeviceSummarizeAuditHandlerDeps {
  audit: AuditService;
  now?: () => Date;
}

/**
 * device.summarize_audit handler（规则版；不调 ModelGateway）。
 *
 * 行为契约：
 *   1) 校验输入；
 *   2) 调 AuditService.listEvents({asset_id?, limit}) 拿最近事件；
 *   3) 确定性聚合：by_status / by_action 计数 + 最近 5 条 error；
 *   4) 写 summary_text 一句自然语言；
 *   5) 返回结构化结果（**不写入** confirm queue / deployment_audit）。
 *
 * 为什么走规则而不是 LLM：
 *   - 审计事件本身就是结构化数据；LLM 在此处增量价值有限（仅自然语言解读）。
 *   - 规则版不依赖 ModelGateway，医院无 LLM 凭证也能用；
 *     未来如需 LLM 增强可走 buildSummarizeAuditRequest 调 gateway。
 */
export function handleDeviceSummarizeAudit(
  rawInput: unknown,
  deps: DeviceSummarizeAuditHandlerDeps,
): DeviceSummarizeAuditOutput {
  const parsed = DeviceSummarizeAuditInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`device.summarize_audit input validation failed: ${issues}`);
  }
  const input = parsed.data;
  const limit = input.limit ?? 50;

  const events = deps.audit.listEvents({
    ...(input.asset_id ? { asset_id: input.asset_id } : {}),
    limit,
  });

  const byStatus: Record<string, number> = {};
  const byAction: Record<string, number> = {};
  const recentErrors: Array<{ ts: string; asset_id: string; action: string; snapshot_hash: string }> = [];

  for (const e of events) {
    byStatus[e.status] = (byStatus[e.status] ?? 0) + 1;
    byAction[e.action] = (byAction[e.action] ?? 0) + 1;
    if (e.status === 'error' && recentErrors.length < 5) {
      recentErrors.push({
        ts: e.ts,
        asset_id: e.asset_id,
        action: e.action,
        snapshot_hash: e.snapshot_hash,
      });
    }
  }

  const summaryText = buildSummaryText(events.length, byStatus, recentErrors);

  return {
    ...(input.asset_id !== undefined ? { asset_id: input.asset_id } : {}),
    total_events: events.length,
    by_status: byStatus,
    by_action: byAction,
    recent_errors: recentErrors,
    summary_text: summaryText,
    source: 'mcp',
    note:
      'summarize_audit is read-only; no state was written to deployment_audit or pending_audit',
  };
}

/** 摘要文案：1–2 句话包含「是否有 error + 最近一次事件」。 */
function buildSummaryText(
  total: number,
  byStatus: Record<string, number>,
  recentErrors: ReadonlyArray<{ ts: string; asset_id: string }>,
): string {
  if (total === 0) return '暂无审计事件。';
  const errorCount = byStatus.error ?? 0;
  const okCount = byStatus.ok ?? 0;
  const errorPart =
    errorCount > 0 ? `，其中 ${errorCount} 条 error` : '';
  const latestError =
    recentErrors.length > 0
      ? `；最近一次 error 在 ${recentErrors[0]!.ts}（${recentErrors[0]!.asset_id}）`
      : '';
  return `共 ${total} 条审计事件（ok ${okCount}${errorPart}）${latestError}。`;
}

/** 重导出错误类型便于 handler caller 复用。 */
export {
  ModelUnavailableError,
  ModelSchemaInvalidError,
  ModelProtocolError,
};