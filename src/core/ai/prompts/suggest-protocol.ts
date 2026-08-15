/**
 * core/ai/prompts/suggest-protocol.ts：协议候选推荐 prompt + JSON schema。
 *
 * 用途：
 *   - mcp device.suggest_protocol 工具：基于已注册协议探测器返回的候选
 *     （protocol / confidence / hints），让 LLM 给出每个候选的简短解读，
 *     帮助设备工程师判断「这台设备最可能是哪一类协议」。
 *   - 注意：工具**不会**直接 select 一个协议——LLM 输出仅作 commentary，
 *     最终协议选择仍由设备工程师在 confirm queue 之后人工确认。
 *
 * 设计动机：
 *   - 协议候选有「探测器 → 候选列表」的确定性结果，LLM 不应替代确定性的合并
 *     规则；此处 LLM 的必要增量价值是 **自然语言解读**（探测器 hints 是关键词
 *     列表，工程师未必能直接看懂），让用户在控制台里看到一句人话说明。
 *   - 不调 LLM 时直接退化为「候选列表 + hints 原样返回」，由 device.suggest_protocol
 *     handler 兜底（protocol-detector 仍然可用，规则全）。
 *
 * 责任链位置：
 *   - 上游：mcp/handlers.ts 的 handleDeviceSuggestProtocol
 *   - 下游：设备工程师 / confirm queue
 */

import type { ModelMessage, ResponseFormat } from '../gateway.js';

/** 候选协议条目（来自 protocol-detector registry）。 */
export interface SuggestProtocolCandidate {
  /** 协议枚举（与 src/core/manifest/schema.ts 的 PROTOCOL_KINDS 一致）。 */
  readonly protocol: 'hl7v2-mllp' | 'astm-e1394' | 'dicom-dimse' | 'mqtt' | 'modbus-tcp';
  /** 探测器名称（hl7v2-mllp-detector 等）。 */
  readonly detector: string;
  /** 探测器优先级（数字越小越优先）。 */
  readonly priority: number;
  /** 命中置信度 0..1。 */
  readonly confidence: number;
  /** 探测器自带的命中证据（如 "matched MSH|^~\\& header at offset 0"）。 */
  readonly hints: readonly string[];
}

/** 输入：候选列表 + 可选上下文（endpoint / 设备描述）。 */
export interface SuggestProtocolInput {
  /** 协议探测器 registry 的候选列表（已按 priority + confidence 排序）。 */
  readonly candidates: readonly SuggestProtocolCandidate[];
  /** 可选：设备描述（一句话自然语言）。 */
  readonly description?: string;
  /** 可选：endpoint 信息（host:port）。 */
  readonly endpoint?: { host: string; port: number };
  /** 可选：设备资产号。 */
  readonly asset_id?: string;
}

/** 输出 schema：候选 + commentary 列表。 */
export const SUGGEST_PROTOCOL_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['recommended_protocol', 'rationale', 'candidates'],
  properties: {
    /** LLM 推荐的协议（仍是字符串，调用方不做硬选）。 */
    recommended_protocol: {
      type: 'string',
      enum: ['hl7v2-mllp', 'astm-e1394', 'dicom-dimse', 'mqtt', 'modbus-tcp', 'unknown'],
    },
    /** 1–2 句自然语言解读。 */
    rationale: { type: 'string' },
    /** 对每个候选的逐条解读（按 caller 提供的候选顺序回填）。 */
    candidates: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['protocol', 'commentary'],
        properties: {
          protocol: { type: 'string' },
          commentary: { type: 'string' },
        },
      },
    },
  },
} as const;

/** response_format：直接传入 chatCompletion。 */
export const SUGGEST_PROTOCOL_RESPONSE_FORMAT: ResponseFormat = {
  type: 'json_schema',
  json_schema: {
    name: 'suggest_protocol',
    schema: SUGGEST_PROTOCOL_SCHEMA,
    strict: true,
  },
};

/** 系统 prompt：仅做 commentary，不替代人工选择。 */
const SYSTEM_PROMPT = `你是医院设备协议识别结果的解读助手。

职责范围：
1. 接收「协议探测器」给出的候选列表（protocol + confidence + hints）。
2. 对每个候选写 1 句通俗解读（commentary），让设备工程师能立刻看懂探测器为什么命中。
3. 在 recommended_protocol 字段给出你建议工程师优先考虑的协议（字符串，可为 'unknown'）。
4. rationale 字段写 1–2 句话说明你的判断依据。

禁止：
- 不要给出临床诊断 / 治疗 / 用药建议。
- 不要直接 select 一个协议并写入 confirm queue；最终选择由设备工程师在 confirm queue 复核。
- 不要编造探测器没给出的命中证据；只能在已有 hints 基础上解读。
- 不要输出真实患者标识（姓名 / 身份证 / 手机号 / 住院号 / 检验号）。

hospital context:
- HIS（Hospital Information System）：挂号 / 收费 / 入出转。
- LIS（Lab Information System）：检验仪器 → 检验结果回传。
- EMR（Electronic Medical Record）：电子病历。
- PACS：影像归档。
- 常见协议端口：HL7 v2 MLLP=6661/2575；ASTM E1394=5000；DICOM=11112/104；MQTT=1883/8883；Modbus TCP=502。`;

/** 构造 user message：把 candidates + 上下文拼成自然语言。 */
function buildUserPrompt(input: SuggestProtocolInput): string {
  const lines: string[] = [];
  if (input.asset_id) lines.push(`asset_id: ${input.asset_id}`);
  if (input.description) lines.push(`描述: ${input.description}`);
  if (input.endpoint) lines.push(`endpoint: ${input.endpoint.host}:${input.endpoint.port}`);
  lines.push('');
  lines.push('协议探测器候选：');
  if (input.candidates.length === 0) {
    lines.push('- （空，探测器全部未命中；建议人工重新跑协议识别）');
  } else {
    for (const c of input.candidates) {
      lines.push(
        `- ${c.protocol}（detector=${c.detector}, priority=${c.priority}, ` +
          `confidence=${c.confidence.toFixed(2)}）`,
      );
      for (const h of c.hints) lines.push(`    hint: ${h}`);
    }
  }
  lines.push('');
  lines.push('请按 JSON schema 输出 recommended_protocol / rationale / candidates commentary。');
  return lines.join('\n');
}

/** 构造 chat completion 请求。 */
export function buildSuggestProtocolRequest(
  input: SuggestProtocolInput,
): { messages: readonly ModelMessage[]; response_format: ResponseFormat } {
  return {
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: buildUserPrompt(input) },
    ],
    response_format: SUGGEST_PROTOCOL_RESPONSE_FORMAT,
  };
}

/** 从模型 parsed_json 中提取解读结果。 */
export interface SuggestProtocolOutput {
  recommended_protocol: string;
  rationale: string;
  candidates: Array<{ protocol: string; commentary: string }>;
}

export function extractSuggestProtocol(parsed: unknown): SuggestProtocolOutput {
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('model response is not an object');
  }
  const obj = parsed as Record<string, unknown>;
  const candidates = Array.isArray(obj.candidates) ? obj.candidates : [];
  return {
    recommended_protocol: String(obj.recommended_protocol ?? 'unknown'),
    rationale: String(obj.rationale ?? ''),
    candidates: candidates.map((c) => {
      const o = (c ?? {}) as Record<string, unknown>;
      return {
        protocol: String(o.protocol ?? ''),
        commentary: String(o.commentary ?? ''),
      };
    }),
  };
}