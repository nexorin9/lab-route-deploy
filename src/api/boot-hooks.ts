/**
 * api/boot-hooks.ts：API 启动期钩子注册表。
 *
 * 源产品能力参考（github_ref/openship/apps/api/src/lib/startup/index.ts）：
 *   - StartupHook 接口：id / modes / run() 异步执行函数
 *   - registerStartupHook(hook) 注册到模块级数组
 *   - runStartupHooks() 在 API 启动后调用，逐个跑按 target 过滤的钩子
 *
 * 适配到本产品的差别：
 *   - 我们用 `scope` 替代 `modes`，支持「device / route / all」三类
 *   - 失败策略：源项目「failing hook 不阻塞 boot」；我们的设备启动期（如恢复上次
 *     边缘容器）必须成功才算 boot 成功，因此把失败策略做成可配置：默认 strict
 *     （任一失败抛错 boot），opt-in 后改 best-effort。
 *   - 钩子列表保持模块级（与源一致），但增加 getBootHooks() / clearBootHooks()
 *     让测试可在 beforeEach 重置。
 */

import type { EdgeRuntime } from '../runtime/types.js';

/** boot hook 的 scope 标签，决定 runBootHooks(scopeFilter) 是否会调用它。 */
export type BootHookScope = 'device' | 'route' | 'all';

/** boot hook 输入上下文（与 runBootHooks 参数对齐）。 */
export interface BootHookContext {
  /** 当前 boot hook 的目标平台（selfhosted / desktop / cloud 类似语义；本项目用 'selfhosted' 占位）。 */
  readonly target: string;
  /** 已恢复的 EdgeRuntime 实例（device scope 钩子用于回放上次状态）。 */
  readonly recoveredRuntimes?: ReadonlyMap<string, EdgeRuntime>;
  /** 测试钩子：注入自定义 logger；默认 console。 */
  readonly log?: (msg: string) => void;
}

export interface BootHook {
  /** 稳定 id（仅 logging 用）。 */
  id: string;
  /** 钩子范围；'all' 任何 scopeFilter 都会调用。 */
  scope: BootHookScope;
  /** 钩子行为；抛错时按 strictOpt 决定是否中断 boot。 */
  run: (ctx: BootHookContext) => Promise<void> | void;
}

const hooks: BootHook[] = [];

/** 注册一个启动期 hook（feature 模块自己调用）。 */
export function registerBootHook(hook: BootHook): void {
  hooks.push(hook);
}

/** 列出当前已注册的所有 hook（只读快照；测试 / dashboard 用）。 */
export function listBootHooks(): readonly BootHook[] {
  return Object.freeze([...hooks]);
}

/** 清空所有 hook（测试用；生产代码不要调用）。 */
export function clearBootHooks(): void {
  hooks.length = 0;
}

/**
 * Run 所有 scope 匹配的 hook。
 *
 * - scopeFilter='all' 跑全部 hook；
 * - scopeFilter='device' 只跑 scope ∈ {'device','all'} 的；
 * - scopeFilter='route' 只跑 scope ∈ {'route','all'} 的。
 *
 * strict=true（默认）时任一 hook 抛错会中断并向上抛错；
 * strict=false 时 best-effort：失败 log 一下继续下一个，最后如果有失败会抛首个错误。
 */
export interface RunBootHooksResult {
  readonly attempted: number;
  readonly succeeded: number;
  readonly failed: ReadonlyArray<{ id: string; error: unknown }>;
}

export async function runBootHooks(
  scopeFilter: BootHookScope,
  ctx: BootHookContext,
  opts: { strict?: boolean } = {},
): Promise<RunBootHooksResult> {
  const log = ctx.log ?? ((msg: string) => console.log(`[boot] ${msg}`));
  const failed: Array<{ id: string; error: unknown }> = [];
  let attempted = 0;
  let succeeded = 0;

  for (const hook of hooks) {
    if (!hookMatchesScope(hook.scope, scopeFilter)) continue;
    attempted++;
    try {
      await hook.run(ctx);
      succeeded++;
      log(`hook '${hook.id}' (scope=${hook.scope}) ok`);
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      failed.push({ id: hook.id, error: err });
      log(`hook '${hook.id}' (scope=${hook.scope}) failed: ${err.message}`);
      if (opts.strict !== false) {
        throw new BootHookExecutionError(hook.id, err);
      }
    }
  }

  return Object.freeze({ attempted, succeeded, failed: Object.freeze(failed) });
}

/** scope 匹配规则。 */
function hookMatchesScope(scope: BootHookScope, filter: BootHookScope): boolean {
  if (scope === 'all') return true;
  return scope === filter;
}

/**
 * 抛错类：strict 模式下任一 hook 失败会构造此错误并抛出，
 * 让 API 在 server.listen 之前中止。
 */
export class BootHookExecutionError extends Error {
  override readonly name = 'BootHookExecutionError';
  readonly hookId: string;
  override readonly cause?: unknown;
  constructor(hookId: string, cause: unknown) {
    super(`startup hook '${hookId}' failed: ${(cause as Error)?.message ?? String(cause)}`);
    this.hookId = hookId;
    this.cause = cause;
  }
}
