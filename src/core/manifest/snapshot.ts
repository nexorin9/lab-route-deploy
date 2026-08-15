/**
 * snapshot.ts：把 manifest 冻结成 sha256 hash，用于版本链 + 审计落盘。
 *
 * canonical JSON 序列化策略：
 *   - 键名按字典序排序
 *   - 数值/布尔保持原样
 *   - 字符串保持 UTF-8
 *   - undefined / function / symbol 跳过
 *
 * 该策略保证「同 manifest 不同字段顺序」→ 同 hash。
 */

import { createHash } from 'node:crypto';
import type { DeviceManifest } from './schema.js';

export interface FrozenSnapshot {
  hash: string;
  frozen_at: string; // ISO 8601 UTC
  canonical_size: number;
}

/**
 * canonicalJSON：将任意值序列化为「键名按字典序排序」的紧凑 JSON 字符串。
 * - 对象：键按字典序递归处理
 * - 数组：保持原顺序
 * - null/undefined/symbol/function 跳过
 * - Date：转 ISO 字符串
 */
export function canonicalJSON(value: unknown): string {
  return JSON.stringify(toCanonical(value));
}

function toCanonical(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('canonicalJSON: non-finite number is not allowed');
    }
    return value;
  }
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) {
    return value.map(toCanonical);
  }
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    const keys = Object.keys(obj).sort();
    for (const k of keys) {
      const v = obj[k];
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
      sorted[k] = toCanonical(v);
    }
    return sorted;
  }
  throw new Error(`canonicalJSON: unsupported value type ${typeof value}`);
}

/**
 * sha256Hex：计算字符串/缓冲的 SHA-256，返回 64 字符小写十六进制。
 */
export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input, typeof input === 'string' ? 'utf8' : undefined).digest('hex');
}

/**
 * freezeSnapshot：把 manifest 冻结为 { hash, frozen_at }。
 * 同一 manifest 多次调用应返回相同 hash（前提是 frozen_at 由调用方注入或忽略）。
 */
export function freezeSnapshot(manifest: DeviceManifest, frozenAt?: Date): FrozenSnapshot {
  // 计算 hash 时不包含 frozen_at——它是 hash 的副作用，不参与自指。
  const canonical = canonicalJSON(manifest);
  const hash = sha256Hex(canonical);
  const at = (frozenAt ?? new Date()).toISOString();
  return { hash, frozen_at: at, canonical_size: canonical.length };
}