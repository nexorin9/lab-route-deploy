/**
 * asset-id.ts：设备资产主数据只读视图加载 + 权威性校验。
 *
 * 视图位置：data/devices/asset-master.yaml（脱敏样例；只读视图）。
 * 任何 manifest 的 asset_id 必须出现在视图的 entries[] 中，否则抛 AssetIdNotInMasterViewError。
 *
 * 本模块不写入视图；视图更新由设备科走变更流程（不在本仓库范围内）。
 */

import { readFile } from 'node:fs/promises';
import { parse as parseYaml } from 'yaml';
import type { ProtocolKind } from './schema.js';

export interface AssetMasterEntry {
  asset_id: string;
  model: string;
  protocol: ProtocolKind;
  location?: string;
  vendor?: string;
  installed_at?: string;
}

export interface AssetMasterView {
  version: number;
  entries: AssetMasterEntry[];
}

/** asset_id 不在主数据视图内：用于编排层判断是否阻断 deploy。 */
export class AssetIdNotInMasterViewError extends Error {
  readonly asset_id: string;
  constructor(asset_id: string) {
    super(`asset_id "${asset_id}" is not in master view`);
    this.name = 'AssetIdNotInMasterViewError';
    this.asset_id = asset_id;
  }
}

/** 主数据视图文件本身解析失败（schema 错误 / 文件缺失）。 */
export class AssetMasterViewLoadError extends Error {
  readonly path: string;
  override readonly cause?: unknown;
  constructor(path: string, cause: unknown) {
    super(`failed to load asset master view at ${path}: ${describeError(cause)}`);
    this.name = 'AssetMasterViewLoadError';
    this.path = path;
    this.cause = cause;
  }
}

function describeError(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}

/**
 * 加载并解析主数据视图 YAML。返回 AssetMasterView。
 * 文件不存在 / YAML 解析失败 / schema 不符均抛 AssetMasterViewLoadError。
 */
export async function loadMasterView(path: string): Promise<AssetMasterView> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (e) {
    throw new AssetMasterViewLoadError(path, e);
  }
  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch (e) {
    throw new AssetMasterViewLoadError(path, e);
  }
  return parseMasterView(parsed, path);
}

/**
 * 把已解析对象转成 AssetMasterView。允许测试 inline 注入。
 * schema 最小约束：version: number, entries: [{ asset_id, model, protocol }, ...]
 */
export function parseMasterView(value: unknown, path = '<inline>'): AssetMasterView {
  if (!value || typeof value !== 'object') {
    throw new AssetMasterViewLoadError(path, new Error('master view root must be an object'));
  }
  const v = value as Record<string, unknown>;
  if (typeof v.version !== 'number') {
    throw new AssetMasterViewLoadError(path, new Error('master view missing numeric "version"'));
  }
  if (!Array.isArray(v.entries)) {
    throw new AssetMasterViewLoadError(path, new Error('master view missing array "entries"'));
  }
  const entries: AssetMasterEntry[] = v.entries.map((raw, idx) => {
    if (!raw || typeof raw !== 'object') {
      throw new AssetMasterViewLoadError(path, new Error(`entries[${idx}] must be an object`));
    }
    const e = raw as Record<string, unknown>;
    if (typeof e.asset_id !== 'string' || e.asset_id.length === 0) {
      throw new AssetMasterViewLoadError(path, new Error(`entries[${idx}].asset_id invalid`));
    }
    if (typeof e.model !== 'string' || e.model.length === 0) {
      throw new AssetMasterViewLoadError(path, new Error(`entries[${idx}].model invalid`));
    }
    if (typeof e.protocol !== 'string') {
      throw new AssetMasterViewLoadError(path, new Error(`entries[${idx}].protocol invalid`));
    }
    const out: AssetMasterEntry = {
      asset_id: e.asset_id,
      model: e.model,
      protocol: e.protocol as ProtocolKind,
    };
    if (typeof e.location === 'string') out.location = e.location;
    if (typeof e.vendor === 'string') out.vendor = e.vendor;
    if (typeof e.installed_at === 'string') out.installed_at = e.installed_at;
    return Object.freeze(out);
  });
  // 只读视图：返回前 freeze；外部尝试 push/splice 由 Object.freeze 抛 TypeError
  // 包装为 ReadonlyAssetViewError（domain-level）。
  const view: AssetMasterView = { version: v.version, entries };
  Object.freeze(view.entries);
  Object.freeze(view);
  return view;
}

/**
 * 主数据视图是设备科权威源；本仓库只读加载。
 * 任何尝试 push / splice / 字段修改的代码路径均应捕获并包装为
 * ReadonlyAssetViewError，由审计层记录。
 */
export class ReadonlyAssetViewError extends Error {
  override readonly cause?: unknown;
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'ReadonlyAssetViewError';
    if (cause !== undefined) this.cause = cause;
  }
}

/**
 * 校验 asset_id 是否在视图内；不存在抛 AssetIdNotInMasterViewError。
 * 空字符串 / null / undefined 也算"缺失"，统一抛错。
 */
export function assertAssetIdInMasterView(
  asset_id: string | null | undefined,
  view: AssetMasterView,
): AssetMasterEntry {
  if (!asset_id) {
    throw new AssetIdNotInMasterViewError(String(asset_id));
  }
  const hit = view.entries.find((e) => e.asset_id === asset_id);
  if (!hit) {
    throw new AssetIdNotInMasterViewError(asset_id);
  }
  return hit;
}