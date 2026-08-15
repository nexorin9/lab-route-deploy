/**
 * 设备声明（DeviceManifest）的 zod schema 与类型导出。
 *
 * 字段约束对应 task 描述中的关键字段：
 *   asset_id / model / protocol(枚举) / endpoint / target_system(枚举)
 *   / target_adapter(枚举) / version / sample_payload
 */

import { z } from 'zod';

// 协议类型：探测器层枚举，与 src/core/protocols/types.ts 保持一致。
export const PROTOCOL_KINDS = [
  'hl7v2-mllp',
  'astm-e1394',
  'dicom-dimse',
  'mqtt',
  'modbus-tcp',
] as const;
export type ProtocolKind = (typeof PROTOCOL_KINDS)[number];

// 出站适配器：与 src/adapters/outbound/* 对应。
export const TARGET_ADAPTER_KINDS = ['hl7v2-mllp', 'fhir-r5', 'lis-binary'] as const;
export type TargetAdapterKind = (typeof TARGET_ADAPTER_KINDS)[number];

// 目标系统（医院侧真实业务系统边界）。
export const TARGET_SYSTEMS = ['HIS', 'LIS', 'EMR', 'EMR-FHIR', 'PACS', 'EDGE_GATEWAY'] as const;
export type TargetSystem = (typeof TARGET_SYSTEMS)[number];

// Endpoint：协议层差异较大，统一为「host + port + 可选 path/transport」。
export const EndpointSchema = z.object({
  host: z.string().min(1, 'endpoint.host must not be empty'),
  port: z
    .number()
    .int('endpoint.port must be an integer')
    .min(1, 'endpoint.port must be >= 1')
    .max(65535, 'endpoint.port must be <= 65535'),
  path: z.string().optional(),
  transport: z.enum(['tcp', 'tls', 'http', 'https', 'mqtt', 'mqtts']).optional(),
});
export type Endpoint = z.infer<typeof EndpointSchema>;

// SamplePayload：相对路径 + 可选 inline（base64）。
// 真实样本字节流不应直接内联到大 YAML；此处允许 inline 仅供测试。
export const SamplePayloadSchema = z
  .object({
    path: z.string().min(1, 'sample_payload.path must not be empty').optional(),
    inline: z.string().min(1, 'sample_payload.inline must not be empty').optional(),
  })
  .refine((v) => Boolean(v.path) || Boolean(v.inline), {
    message: 'sample_payload must provide either path or inline',
  });
export type SamplePayload = z.infer<typeof SamplePayloadSchema>;

// DeviceManifest 主 schema
export const DeviceManifestSchema = z.object({
  asset_id: z
    .string()
    .regex(/^EQ-\d{4}-\d{4}$/, 'asset_id must match EQ-YYYY-NNNN'),
  model: z.string().min(1, 'model must not be empty'),
  protocol: z.enum(PROTOCOL_KINDS),
  endpoint: EndpointSchema,
  target_system: z.enum(TARGET_SYSTEMS),
  target_adapter: z.enum(TARGET_ADAPTER_KINDS),
  version: z
    .string()
    .regex(/^\d+\.\d+\.\d+$/, 'version must follow semver MAJOR.MINOR.PATCH'),
  sample_payload: SamplePayloadSchema,
});
export type DeviceManifest = z.infer<typeof DeviceManifestSchema>;

// 字段级错误：用于 validateManifest 的结构化返回（不直接抛 zod error）。
export interface ManifestFieldError {
  path: string;
  message: string;
}

// 校验结果类型（discriminated union）。
export type ManifestValidationResult =
  | { ok: true; manifest: DeviceManifest }
  | { ok: false; errors: ManifestFieldError[] };

export class ManifestValidationError extends Error {
  readonly errors: ManifestFieldError[];
  constructor(errors: ManifestFieldError[]) {
    super(`manifest validation failed (${errors.length} field error(s))`);
    this.name = 'ManifestValidationError';
    this.errors = errors;
  }
}