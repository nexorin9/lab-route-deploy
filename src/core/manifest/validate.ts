/**
 * validateManifest：把任意输入（通常来自 YAML.parse 或 MCP 草稿 JSON）
 * 校验成结构化结果，供编排层决定下一步走向。
 */

import {
  DeviceManifestSchema,
  ManifestValidationError,
  type DeviceManifest,
  type ManifestFieldError,
  type ManifestValidationResult,
} from './schema.js';

/**
 * 校验设备声明输入。
 * - 成功：返回 { ok: true, manifest }（zod 已 strip 未知字段并完成类型细化）
 * - 失败：返回 { ok: false, errors }（字段级错误，path 用 "." 分隔）
 */
export function validateManifest(input: unknown): ManifestValidationResult {
  const result = DeviceManifestSchema.safeParse(input);
  if (result.success) {
    return { ok: true, manifest: result.data as DeviceManifest };
  }
  const errors: ManifestFieldError[] = result.error.issues.map((issue) => ({
    path: issue.path.length > 0 ? issue.path.join('.') : '<root>',
    message: issue.message,
  }));
  return { ok: false, errors };
}

/**
 * 便捷封装：校验失败抛 ManifestValidationError；成功返回 manifest。
 * 编排层若希望统一处理错误，可直接使用本函数。
 */
export function validateManifestOrThrow(input: unknown): DeviceManifest {
  const r = validateManifest(input);
  if (!r.ok) {
    throw new ManifestValidationError(r.errors);
  }
  return r.manifest;
}