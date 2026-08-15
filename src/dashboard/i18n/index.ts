/**
 * dashboard/i18n/index.ts：i18n 命名空间注册表（参考 apps/dashboard/src/i18n/index.ts）。
 *
 * 设计动机：
 *   - 源产品的核心做法是「BASE locale 静态导入 + 其他 locale 懒加载」，本项目继承这一模式。
 *   - 我们 BASE locale 选 **zh-CN**（医院目标用户），namespace 拆为 devices / deployments / audit 三块。
 *   - 任何非 zh-CN locale 通过 `loadDictionary(locale)` 懒加载；缺失的 namespace 走 deepMerge 回退到 zh-CN。
 *   - 后续如要加 en-US：仅需 (1) 加 locales 数组一项；(2) locales/<code>/<ns>.json 写一份；(3) 调用 loadDictionary 时切语言。
 *
 * 与源产品差异：
 *   - 源项目 22 个 namespace + 多语言；本项目 3 namespace + 默认仅 zh-CN（占位 en-US 入口预留）。
 *   - 字典结构只保留 Dashboard 渲染所需字段；类型从 BASE 字典推导，新增字段时 TS 强约束。
 *
 * 实现说明：
 *   - BASE locale（zh-CN）通过 fs.readFile 在模块加载时同步读取（受 tsconfig Bundler 解析
 *     对 JSON import attribute 的兼容性限制）。
 *   - 类型声明在 src/dashboard/i18n/types.ts 显式写，避免依赖编译器对 JSON 的类型推导。
 *   - 其它 locale 同样走 readFile 懒加载；缺失时回退到 BASE。
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';

import type { DevicesDict, DeploymentsDict, AuditDict } from './types.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const LOCALES_DIR = resolvePath(__dirname, '..', 'locales');

/** 同步读取 JSON 文件（仅在模块加载时调用一次）。 */
function readJsonSync<T>(locale: string, ns: string): T {
  const path = resolvePath(LOCALES_DIR, locale, `${ns}.json`);
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

/** BASE locale 字典——静态导入，类型来源 + 渲染回退。 */
export const baseDictionary = {
  devices: readJsonSync<DevicesDict>('zh-CN', 'devices'),
  deployments: readJsonSync<DeploymentsDict>('zh-CN', 'deployments'),
  audit: readJsonSync<AuditDict>('zh-CN', 'audit'),
} as const;
export type Dictionary = typeof baseDictionary;

/** 当前已声明的 locale；en-US 占位但暂不提供文件。 */
export const locales = ['zh-CN', 'en-US'] as const;
export type Locale = (typeof locales)[number];
export const defaultLocale: Locale = 'zh-CN';

/** 全局字典命名空间。Dashboard 路由可按 ns 拉取。 */
export type NamespaceName = keyof Dictionary;

/** 仅 BASE locale 拥有的命名空间清单；懒加载器照此镜像。 */
const NAMESPACES: ReadonlyArray<NamespaceName> = ['devices', 'deployments', 'audit'];

/** 简单 deep-merge：`src` 缺键时回退 `base`；对象递归合并。 */
function deepMerge<T>(base: T, src: unknown): T {
  if (src == null || typeof src !== 'object' || Array.isArray(src)) {
    return (src ?? base) as T;
  }
  if (typeof base !== 'object' || base == null || Array.isArray(base)) {
    return (src as T) ?? base;
  }
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(src as Record<string, unknown>)) {
    out[k] = deepMerge((base as Record<string, unknown>)[k], v);
  }
  return out as T;
}

/** 注册表视图（list / load / loadAll）。 */
export interface I18nRegistry {
  readonly defaultLocale: Locale;
  readonly locales: ReadonlyArray<Locale>;
  list(): ReadonlyArray<NamespaceName>;
  loadBase(): Dictionary;
  loadNamespace(ns: NamespaceName): unknown;
  loadDictionary(locale: Locale): Promise<Dictionary>;
}

export function createI18nRegistry(): I18nRegistry {
  return {
    defaultLocale,
    locales,
    list: () => [...NAMESPACES],
    loadBase: () => baseDictionary,
    loadNamespace: (ns) => baseDictionary[ns],
    loadDictionary: async (locale) => {
      if (locale === defaultLocale) return baseDictionary;
      // 非 BASE locale 走懒加载：逐 namespace 读文件，缺失就回退 BASE
      const parts = await Promise.all(
        NAMESPACES.map(async (ns) => {
          try {
            const path = resolvePath(LOCALES_DIR, locale, `${ns}.json`);
            const text = await (await import('node:fs/promises')).readFile(path, 'utf8');
            return [ns, JSON.parse(text)] as const;
          } catch {
            return [ns, undefined] as const;
          }
        }),
      );
      const loaded = Object.fromEntries(parts.filter(([, v]) => v !== undefined));
      return deepMerge(baseDictionary, loaded);
    },
  };
}

/** 单例：Dashboard 路由用同一份注册表。 */
export const i18n: I18nRegistry = createI18nRegistry();
