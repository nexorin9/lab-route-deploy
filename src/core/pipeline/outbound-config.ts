/**
 * 出站配置 zod schema。
 *
 * 设备声明 (DeviceManifest) 选定了 target_adapter；
 * 实际推数据时还需要更细的「出站配置」——哪个 host / port / timeout / 凭证占位。
 * 本模块为 HL7 v2 MLLP / FHIR R5 / LIS 二进制 三种出站适配器各定义一份配置 schema，
 * 供编排层在 route 阶段前按需校验。
 *
 * 责任链位置：
 *   - 上游：编排层（T09 orchestrate）+ 设备声明 YAML（T03 manifest）
 *   - 下游：src/adapters/outbound/* 各 adapter 构造时复用本 schema
 *   - 调用方：T11 CLI / T12 API / T15 golden e2e
 *
 * 与 DeviceManifest 的关系：
 *   - DeviceManifest.target_adapter 决定走哪份本配置 schema（discriminated union）
 *   - DeviceManifest.endpoint 是「设备端点」，本配置是「目标系统端点」——两者独立
 */

import { z } from 'zod';
import { TARGET_ADAPTER_KINDS, TARGET_SYSTEMS } from '../manifest/schema.js';

/** 通用超时配置（毫秒）。 */
export const OutboundTimeoutSchema = z
  .object({
    connectTimeoutMs: z.number().int().min(100).max(60_000).default(5000),
    ackTimeoutMs: z.number().int().min(100).max(120_000).default(10_000),
  })
  .strict();

/** HL7 v2 MLLP 出站配置（明文 MLLP，连接院内 LIS/HIS）。 */
export const HL7V2MllpOutboundConfigSchema = z
  .object({
    kind: z.literal('hl7v2-mllp'),
    host: z.string().min(1, 'host must not be empty'),
    port: z.number().int().min(1).max(65535),
    target_system: z.enum(TARGET_SYSTEMS),
    timeout: OutboundTimeoutSchema.default({
      connectTimeoutMs: 5000,
      ackTimeoutMs: 10_000,
    }),
    /** MLLP 帧是否自动包 <VT>...<FS><CR>（默认 true）。 */
    autoWrapMsh: z.boolean().default(true),
  })
  .strict();

/** FHIR R5 出站配置（HTTP POST /Bundle）。 */
export const FhirR5OutboundConfigSchema = z
  .object({
    kind: z.literal('fhir-r5'),
    base_url: z
      .string()
      .url('base_url must be a valid URL')
      .startsWith('http', 'base_url must use http/https'),
    target_system: z.enum(TARGET_SYSTEMS),
    timeoutMs: z.number().int().min(100).max(120_000).default(15_000),
    /** 可选 API key 引用（不会写进审计；只作 identifier）。 */
    apiKeyRef: z.string().optional(),
  })
  .strict();

/** LIS 二进制（厂商私有）出站配置 —— 占位，标 realConnection=false。 */
export const LisBinaryOutboundConfigSchema = z
  .object({
    kind: z.literal('lis-binary'),
    vendor: z.string().min(1, 'vendor must not be empty'),
    target_system: z.enum(TARGET_SYSTEMS),
    /** 是否真实对接（默认 false；true 时需由 T38 之外的厂商适配工作覆盖）。 */
    realConnection: z.boolean().default(false),
    host: z.string().optional(),
    port: z.number().int().min(1).max(65535).optional(),
  })
  .strict();

export type HL7V2MllpOutboundConfig = z.infer<typeof HL7V2MllpOutboundConfigSchema>;
export type FhirR5OutboundConfig = z.infer<typeof FhirR5OutboundConfigSchema>;
export type LisBinaryOutboundConfig = z.infer<typeof LisBinaryOutboundConfigSchema>;

/** 出站配置 discriminated union（按 kind 字段）。 */
export const OutboundConfigSchema = z.discriminatedUnion('kind', [
  HL7V2MllpOutboundConfigSchema,
  FhirR5OutboundConfigSchema,
  LisBinaryOutboundConfigSchema,
]);

export type OutboundConfig = z.infer<typeof OutboundConfigSchema>;

/** 字段级错误（与 manifest validate 同结构）。 */
export interface OutboundConfigFieldError {
  path: string;
  message: string;
}

export type OutboundConfigValidationResult =
  | { ok: true; config: OutboundConfig }
  | { ok: false; errors: OutboundConfigFieldError[] };

/** 校验失败聚合异常。 */
export class OutboundConfigValidationError extends Error {
  override readonly name = 'OutboundConfigValidationError';
  readonly errors: OutboundConfigFieldError[];
  constructor(errors: OutboundConfigFieldError[]) {
    super(`outbound config validation failed (${errors.length} field error(s))`);
    this.errors = errors;
  }
}

/** 把 zod 错误转字段级 errors（与 manifest validate 行为一致）。 */
function flattenZodError(err: z.ZodError): OutboundConfigFieldError[] {
  return err.issues.map((issue) => ({
    path: issue.path.join('.') || '<root>',
    message: issue.message,
  }));
}

/** 校验一份出站配置；返回结构化结果。 */
export function validateOutboundConfig(input: unknown): OutboundConfigValidationResult {
  const parsed = OutboundConfigSchema.safeParse(input);
  if (parsed.success) return { ok: true, config: parsed.data };
  return { ok: false, errors: flattenZodError(parsed.error) };
}

/** 校验一份出站配置；失败抛 OutboundConfigValidationError。 */
export function validateOutboundConfigOrThrow(input: unknown): OutboundConfig {
  const result = validateOutboundConfig(input);
  if (!result.ok) throw new OutboundConfigValidationError(result.errors);
  return result.config;
}

/** 按 target_adapter 字段返回对应 schema（一站式）。 */
export const OutboundConfigSchemaByKind = {
  'hl7v2-mllp': HL7V2MllpOutboundConfigSchema,
  'fhir-r5': FhirR5OutboundConfigSchema,
  'lis-binary': LisBinaryOutboundConfigSchema,
} as const;

export type OutboundAdapterKind = (typeof TARGET_ADAPTER_KINDS)[number];
