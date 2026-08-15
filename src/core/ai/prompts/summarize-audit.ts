/**
 * core/ai/prompts/summarize-audit.ts：审计摘要 prompt + JSON schema。
 *
 * 用途：
 *   - mcp device.summarize_audit 工具的 **可选** LLM 解读：把 deployment_audit
 *     事件列表按规则摘要成结构化结果。
 *   - 当前实现（handleDeviceSummarizeAudit）走**确定性规则**（不调 LLM）；
 *     本文件提供 prompt + schema 是为了让上层在需要「更可读的解读」时能扩出
 *     LLM 模式（默认仍走规则，避免医院在没有 LLM 凭证时不可用）。
 *
 * 设计动机：
 *   - 审计事件本质上是结构化数据（ts / action / status / asset_id / snapshot_hash），
 *     确定性聚合（按 action / status 计数 + 最近 error）已经足够；LLM 增量价值仅
 *     在「自然语言摘要」，属于锦上添花。
 *   - 摘要必须 **不写入** deployment_audit / pending_audit（与 device.suggest_protocol
 *     一致：summarize_audit 也是「只读 + 返回结构化结果」语义）。
 *
 * 责任链位置：
 *   - 上游：mcp/handlers.ts 的 handleDeviceSummarizeAudit
 *   - 下游：设备工程师 / 信息科运维；不写状态
 */

import type { ModelMessage, ResponseFormat } from '../gateway.js';

/** 输入：审计事件行（与 src/core/ledger/audit.ts 的 AuditEventRow 对齐）。 */
export interface SummarizeAuditEvent {
  readonly id: number;
  readonly snapshot_hash: string;
  readonly asset_id: string;
  readonly action: string;
  readonly status: string;
  readonly ts: string;
  readonly extra_json: string | null;
}

/** 输入：待摘要的事件列表 + 上下文。 */
export interface SummarizeAuditInput {
  /** 设备资产号；为空时摘要全部设备。 */
  readonly asset_id?: string;
  /** 最近 N 条事件（已按 ts DESC 排序）。 */
  readonly events: readonly SummarizeAuditEvent[];
}

/** 输出 schema：结构化摘要（与确定性规则共用同一 schema）。 */
export const SUMMARIZE_AUDIT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['total_events', 'by_status', 'by_action', 'recent_errors', 'summary_text'],
  properties: {
    total_events: { type: 'integer', minimum: 0 },
    by_status: {
      type: 'object',
      additionalProperties: { type: 'integer', minimum: 0 },
    },
    by_action: {
      type: 'object',
      additionalProperties: { type: 'integer', minimum: 0 },
    },
    /** 最近 N 条 status='error' 事件（最多 5 条）。 */
    recent_errors: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['ts', 'asset_id', 'action', 'snapshot_hash'],
        properties: {
          ts: { type: 'string' },
          asset_id: { type: 'string' },
          action: { type: 'string' },
          snapshot_hash: { type: 'string' },
        },
      },
    },
    /** 一句话自然语言摘要。 */
    summary_text: { type: 'string' },
  },
} as const;

/** response_format：直接传入 chatCompletion。 */
export const SUMMARIZE_AUDIT_RESPONSE_FORMAT: ResponseFormat = {
  type: 'json_schema',
  json_schema: {
    name: 'summarize_audit',
    schema: SUMMARIZE_AUDIT_SCHEMA,
    strict: true,
  },
};

/** 系统 prompt：解读审计事件，仅返回结构化摘要，不写状态。 */
const SYSTEM_PROMPT = `你是医院设备审计事件的摘要助手。

职责范围：
1. 接收 deployment_audit 最近 N 条事件（按 ts DESC 排序）。
2. 按 status / action 分类计数；列出最近 5 条 status='error' 的事件。
3. 在 summary_text 字段写 1–2 句话自然语言摘要（包含「是否有 error」、「最近一次部署时间」等关键事实）。

禁止：
- 不要输出真实患者标识（姓名 / 身份证 / 手机号 / 住院号 / 检验号）。
- 不要给出临床诊断 / 治疗 / 用药建议。
- 不要把结果写入 deployment_audit / pending_audit；summarize_audit 永远是只读语义。
- 不要伪造不存在的事件或修改事件字段；只对已有事件做聚合。`;

/** 构造 user message。 */
function buildUserPrompt(input: SummarizeAuditInput): string {
  const lines: string[] = [];
  lines.push(input.asset_id ? `asset_id: ${input.asset_id}` : 'asset_id: (all)');
  lines.push(`event_count: ${input.events.length}`);
  lines.push('');
  lines.push('events (newest first):');
  if (input.events.length === 0) {
    lines.push('- (empty)');
  } else {
    for (const e of input.events) {
      lines.push(
        `- [${e.ts}] ${e.asset_id} ${e.action} status=${e.status} ` +
          `snapshot_hash=${e.snapshot_hash.slice(0, 12)}…`,
      );
    }
  }
  lines.push('');
  lines.push('请按 JSON schema 输出 total_events / by_status / by_action / recent_errors / summary_text。');
  return lines.join('\n');
}

/** 构造 chat completion 请求（供未来 LLM 模式调用）。 */
export function buildSummarizeAuditRequest(
  input: SummarizeAuditInput,
): { messages: readonly ModelMessage[]; response_format: ResponseFormat } {
  return {
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: buildUserPrompt(input) },
    ],
    response_format: SUMMARIZE_AUDIT_RESPONSE_FORMAT,
  };
}

/** 从模型 parsed_json 提取摘要（与规则版本共用 schema）。 */
export interface SummarizeAuditOutput {
  total_events: number;
  by_status: Record<string, number>;
  by_action: Record<string, number>;
  recent_errors: Array<{ ts: string; asset_id: string; action: string; snapshot_hash: string }>;
  summary_text: string;
}

export function extractSummarizeAudit(parsed: unknown): SummarizeAuditOutput {
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('model response is not an object');
  }
  const obj = parsed as Record<string, unknown>;
  return {
    total_events: Number(obj.total_events ?? 0),
    by_status: (obj.by_status ?? {}) as Record<string, number>,
    by_action: (obj.by_action ?? {}) as Record<string, number>,
    recent_errors: Array.isArray(obj.recent_errors) ? (obj.recent_errors as SummarizeAuditOutput['recent_errors']) : [],
    summary_text: String(obj.summary_text ?? ''),
  };
}