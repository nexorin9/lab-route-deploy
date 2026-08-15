/**
 * core/ai/prompts/protocol-field-complete.ts：协议字段补全 prompt + JSON schema。
 *
 * 用途：
 *   - mcp device.draft 工具：根据工程师填好的部分 manifest（asset_id + 协议族 + endpoint），
 *     推断剩余字段（model / target_system / target_adapter / version / sample_payload）。
 *   - 输出仅作 **草稿**：调用方必须把生成的 JSON 放进 confirm queue（不直接进编排流水线）。
 *
 * 设计动机：
 *   - 协议字段补全需要「理解自然语言描述 + 结构化推理」，是 LLM 相对确定性规则的必要增量价值；
 *     协议解析与路由仍走确定性路径（不在本模块）。
 *   - 输出 schema 限定最外层字段；deep validation 由调用方对 result.parsed_json 做进一步校验。
 *   - 全部 prompt 文本来自单一 export，便于测试断言（"prompt 文本不能漂移"）和审计。
 *
 * 责任链位置：
 *   - 上游：mcp/handlers.ts 的 device.draft
 *   - 下游：写入 confirm queue；operator confirm 后由 device deploy 接管
 */

import type { ModelMessage, ResponseFormat } from '../gateway.js';

/** 输入：工程师在 MCP 工具调用时填好的部分 manifest。 */
export interface ProtocolFieldCompleteInput {
  /** 必填；设备资产号（已通过主数据校验或待校验）。 */
  asset_id: string;
  /** 设备描述（一句话自然语言）；用于推断 model / target_system / target_adapter。 */
  description: string;
  /** 已选协议（与 src/core/manifest/schema.ts 的 PROTOCOL_KINDS 一致）。 */
  protocol: 'hl7v2-mllp' | 'astm-e1394' | 'dicom-dimse' | 'mqtt' | 'modbus-tcp';
  /** 已选 endpoint；调用方负责校验 host:port 形态。 */
  endpoint: { host: string; port: number; path?: string; transport?: string };
  /** 可选：工程师指定的 model；未指定时让模型推断。 */
  model_hint?: string;
  /** 可选：目标系统候选清单（如 ['HIS','LIS','EMR']）；限定输出空间。 */
  target_system_candidates?: readonly string[];
}

/** 输出 schema：补全后的 manifest 草稿字段。 */
export const PROTOCOL_FIELD_COMPLETE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['asset_id', 'model', 'protocol', 'endpoint', 'target_system', 'target_adapter', 'version'],
  properties: {
    asset_id: { type: 'string', description: '设备资产号，格式 EQ-YYYY-NNNN' },
    model: { type: 'string', description: '设备型号（厂商 + 型号字符串）' },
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
        transport: { type: 'string', enum: ['tcp', 'tls', 'http', 'https', 'mqtt', 'mqtts'] },
      },
    },
    target_system: {
      type: 'string',
      enum: ['HIS', 'LIS', 'EMR', 'EMR-FHIR', 'PACS', 'EDGE_GATEWAY'],
    },
    target_adapter: {
      type: 'string',
      enum: ['hl7v2-mllp', 'fhir-r5', 'lis-binary'],
    },
    version: { type: 'string', description: 'semver MAJOR.MINOR.PATCH' },
    sample_payload: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'data/samples/<asset_id>-sample.bin 占位路径' },
        inline: { type: 'string' },
      },
    },
    /** 模型给出的解释（不写入 manifest 草稿；只用于 operator 复核时读）。 */
    reasoning: { type: 'string' },
  },
} as const;

/** 模型 response_format：直接传入 chatCompletion。 */
export const PROTOCOL_FIELD_COMPLETE_RESPONSE_FORMAT: ResponseFormat = {
  type: 'json_schema',
  json_schema: {
    name: 'protocol_field_complete',
    schema: PROTOCOL_FIELD_COMPLETE_SCHEMA,
    strict: true,
  },
};

/** 系统 prompt：限定行为边界（不诊断 / 不签 / 草稿仅作 review）。 */
const SYSTEM_PROMPT = `你是医院设备协议路由系统的协议字段补全助手。

职责范围：
1. 仅根据工程师提供的 (asset_id, 描述, protocol, endpoint) 推断 manifest 草稿字段（model / target_system / target_adapter / version / sample_payload.path）。
2. 输出严格遵循 response_format 声明的 JSON schema，不要输出多余字段。
3. 在 'reasoning' 字段用 1–3 句话说明推断依据，供操作员复核。

禁止：
- 不要给出临床诊断 / 治疗 / 用药建议。
- 不要输出真实患者标识（姓名 / 身份证 / 手机号 / 住院号 / 检验号）。
- 不要直接 "提交" 或 "上线"；你的输出只是草稿，必须由设备工程师在 confirm queue 里复核。

hospital context:
- HIS（Hospital Information System）：挂号 / 收费 / 入出转。
- LIS（Lab Information System）：检验仪器 → 检验结果回传。
- EMR（Electronic Medical Record）：电子病历。
- FHIR R5：医院侧 HL7 FHIR 接口。
- 设备科工程师对接厂商协议；检验科 LIS 接口工程师对接 HIS / EMR。
- 常见协议端口：HL7 v2 MLLP=6661/2575；ASTM E1394=5000；DICOM=11112；MQTT=1883/8883；Modbus TCP=502。`;

/** 构造 user message。 */
function buildUserPrompt(input: ProtocolFieldCompleteInput): string {
  const candidates = input.target_system_candidates?.length
    ? input.target_system_candidates.join(' / ')
    : '任意（HIS / LIS / EMR / EMR-FHIR / PACS / EDGE_GATEWAY）';
  return [
    `asset_id: ${input.asset_id}`,
    `描述: ${input.description}`,
    `protocol: ${input.protocol}`,
    `endpoint: ${input.endpoint.host}:${input.endpoint.port}` +
      (input.endpoint.path ? `${input.endpoint.path}` : '') +
      (input.endpoint.transport ? ` (${input.endpoint.transport})` : ''),
    input.model_hint ? `model 提示: ${input.model_hint}` : '',
    `目标系统候选: ${candidates}`,
    '',
    '请输出协议字段补全 JSON；仅输出 reasoning 一段说明。',
  ]
    .filter(Boolean)
    .join('\n');
}

/** 构造完整的 chat completion 请求（messages + response_format）。 */
export function buildProtocolFieldCompleteRequest(
  input: ProtocolFieldCompleteInput,
): { messages: readonly ModelMessage[]; response_format: ResponseFormat } {
  return {
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: buildUserPrompt(input) },
    ],
    response_format: PROTOCOL_FIELD_COMPLETE_RESPONSE_FORMAT,
  };
}

/** 从模型输出（parsed_json）中提取 manifest 草稿字段（剥离 reasoning）。 */
export interface ManifestDraftFields {
  asset_id: string;
  model: string;
  protocol: ProtocolFieldCompleteInput['protocol'];
  endpoint: ProtocolFieldCompleteInput['endpoint'];
  target_system: string;
  target_adapter: string;
  version: string;
  sample_payload: { path: string; inline?: string };
  /** 模型自述推断依据。 */
  reasoning: string;
}

export function extractManifestDraft(parsed: unknown): ManifestDraftFields {
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('model response is not an object');
  }
  const obj = parsed as Record<string, unknown>;
  // 必填字段已由 schema 校验；此处只做最小运行时类型收口。
  return {
    asset_id: String(obj.asset_id ?? ''),
    model: String(obj.model ?? ''),
    protocol: obj.protocol as ProtocolFieldCompleteInput['protocol'],
    endpoint: obj.endpoint as ProtocolFieldCompleteInput['endpoint'],
    target_system: String(obj.target_system ?? ''),
    target_adapter: String(obj.target_adapter ?? ''),
    version: String(obj.version ?? ''),
    sample_payload: (obj.sample_payload as { path: string; inline?: string }) ?? { path: '' },
    reasoning: String(obj.reasoning ?? ''),
  };
}