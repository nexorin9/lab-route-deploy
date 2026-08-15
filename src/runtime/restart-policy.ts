/**
 * runtime/restart-policy.ts：边缘运行时重启策略。
 *
 * 设计动机：
 *   - EdgeRuntime（DockerRuntime / BareRuntime）启动后可能因以下原因崩溃：
 *     协议容器进程 OOM、配置错误导致 healthcheck 失败、目标系统短暂拒连等。
 *   - 重启策略是「指数退避 + 上限 N 次」：
 *     attempt=1 → 1s；attempt=2 → 5s；attempt=3 → 30s；attempt>=4 → 标记 degraded
 *     + 写异常事件（不无限重启，避免掩盖真实环境问题）。
 *   - 本模块只负责**纯逻辑**（attempt → ms / shouldRestart），不直接调任何
 *     timer / Runtime；具体调度由 EdgeRuntime.start() / restartWorker 负责。
 *
 * 责任链位置：
 *   - 输入：attempt（1-based）/ 阈值配置
 *   - 输出：delayMs + shouldRestart
 *   - 调用方：DockerRuntime.start() / BareRuntime 进程 exit 钩子
 */

import { EventEmitter } from 'node:events';

/**
 * 重启策略配置。
 */
export interface RestartPolicyOptions {
  /** 第 1 次重启延迟（ms）。默认 1000。 */
  readonly initialDelayMs?: number;
  /** 第 2 次重启延迟（ms）。默认 5000。 */
  readonly secondDelayMs?: number;
  /** 第 3 次重启延迟（ms）。默认 30000。 */
  readonly thirdDelayMs?: number;
  /** 最大重启次数（含第 1 次）。默认 3；超出后标记 degraded。 */
  readonly maxAttempts?: number;
}

/**
 * 重启策略默认配置。
 *
 * 指数退避序列：1s → 5s → 30s；超过 maxAttempts=3 进入 degraded 状态。
 */
export const DEFAULT_RESTART_POLICY: Required<RestartPolicyOptions> = {
  initialDelayMs: 1_000,
  secondDelayMs: 5_000,
  thirdDelayMs: 30_000,
  maxAttempts: 3,
};

/**
 * 重启事件：通过 EventEmitter 推给编排层 / Dashboard / 审计。
 */
export type RestartEvent =
  | {
      readonly type: 'restart_scheduled';
      readonly asset_id: string;
      readonly attempt: number;
      readonly delayMs: number;
      readonly at: string;
    }
  | {
      readonly type: 'restart_attempted';
      readonly asset_id: string;
      readonly attempt: number;
      readonly success: boolean;
      readonly at: string;
    }
  | {
      readonly type: 'restart_exhausted';
      readonly asset_id: string;
      readonly attempts: number;
      readonly at: string;
    };

/**
 * 指数退避延迟（ms）。
 *
 * - attempt=1 → initialDelayMs (1000)
 * - attempt=2 → secondDelayMs (5000)
 * - attempt=3 → thirdDelayMs (30000)
 * - attempt>=4 → thirdDelayMs（与 attempt=3 一致；调用方需先判断 shouldRestart）
 *
 * attempt <= 0 视为非法，返回 0；attempt > 3 也返回 thirdDelayMs（与 attempt=3 一致）。
 */
export function exponentialRestart(
  attempt: number,
  options: RestartPolicyOptions = {},
): number {
  const opts = { ...DEFAULT_RESTART_POLICY, ...options };
  if (attempt <= 0) return 0;
  if (attempt === 1) return opts.initialDelayMs;
  if (attempt === 2) return opts.secondDelayMs;
  return opts.thirdDelayMs;
}

/**
 * 是否应继续重启。
 *
 * 规则：
 *   - attempt <= maxAttempts：true（即将或正在尝试第 N 次重启）
 *   - attempt > maxAttempts：false（标记 degraded，由人工干预）
 *
 * 例：maxAttempts=3，attempt=3 → true（执行第 3 次）；attempt=4 → false。
 */
export function shouldRestart(attempt: number, options: RestartPolicyOptions = {}): boolean {
  const opts = { ...DEFAULT_RESTART_POLICY, ...options };
  return attempt >= 1 && attempt <= opts.maxAttempts;
}

/**
 * 启动下一次重启尝试，返回下一次 attempt 编号。
 *
 * - 当前 attempt < maxAttempts：nextAttempt = current + 1
 * - 当前 attempt >= maxAttempts：nextAttempt = maxAttempts + 1（超限，配合 shouldRestart=false）
 */
export function nextRestartAttempt(
  currentAttempt: number,
  options: RestartPolicyOptions = {},
): number {
  const opts = { ...DEFAULT_RESTART_POLICY, ...options };
  if (currentAttempt < 0) return 1;
  if (currentAttempt >= opts.maxAttempts) return currentAttempt + 1;
  return currentAttempt + 1;
}

/**
 * 重启上下文：维护当前 attempt + 状态机 + 事件广播。
 *
 * 用法：
 *   const ctx = createRestartContext({ asset_id, onEvent?: emitter });
 *   if (shouldRestart(ctx.attempt, opts)) {
 *     const delay = exponentialRestart(ctx.attempt, opts);
 *     ctx.scheduleRestart(delay);
 *     await sleep(delay);
 *     await runtime.start();
 *     ctx.recordAttempt(success);
 *   }
 */
export class RestartContext {
  readonly asset_id: string;
  readonly options: Required<RestartPolicyOptions>;
  readonly emitter: EventEmitter;

  private _attempt = 0;
  private _exhausted = false;

  constructor(opts: {
    readonly asset_id: string;
    readonly options?: RestartPolicyOptions;
    readonly emitter?: EventEmitter;
    readonly now?: () => Date;
  }) {
    this.asset_id = opts.asset_id;
    this.options = { ...DEFAULT_RESTART_POLICY, ...(opts.options ?? {}) };
    this.emitter = opts.emitter ?? new EventEmitter();
    this.now = opts.now ?? (() => new Date());
  }

  readonly now: () => Date;

  /** 当前 attempt 计数（已完成次数）。 */
  attempt(): number {
    return this._attempt;
  }

  /** 是否已耗尽（attempt > maxAttempts）。 */
  isExhausted(): boolean {
    return this._exhausted;
  }

  /**
   * 标记一次重启尝试的结果。
   *
   * @param success 是否成功恢复 online
   * @returns 是否已耗尽（true 表示需要切 degraded）
   */
  recordAttempt(success: boolean): boolean {
    const attempt = this._attempt + 1;
    this._attempt = attempt;
    this.emit({
      type: 'restart_attempted',
      asset_id: this.asset_id,
      attempt,
      success,
      at: this.now().toISOString(),
    });
    if (success) {
      this._exhausted = false;
      return false;
    }
    if (!shouldRestart(attempt, this.options)) {
      this._exhausted = true;
      this.emit({
        type: 'restart_exhausted',
        asset_id: this.asset_id,
        attempts: attempt,
        at: this.now().toISOString(),
      });
      return true;
    }
    return false;
  }

  /**
   * 标记一次计划的重启（仅广播事件，不修改 attempt）。
   */
  scheduleRestart(): number {
    const attempt = this._attempt + 1;
    const delayMs = exponentialRestart(attempt, this.options);
    this.emit({
      type: 'restart_scheduled',
      asset_id: this.asset_id,
      attempt,
      delayMs,
      at: this.now().toISOString(),
    });
    return delayMs;
  }

  /** 监听器便捷方法（与 EventEmitter.on 等价，类型安全）。 */
  on(listener: (event: RestartEvent) => void): () => void {
    this.emitter.on('event', listener);
    return () => this.emitter.off('event', listener);
  }

  private emit(event: RestartEvent): void {
    this.emitter.emit('event', event);
  }
}

/**
 * createRestartContext 工厂。
 */
export function createRestartContext(opts: {
  readonly asset_id: string;
  readonly options?: RestartPolicyOptions;
  readonly emitter?: EventEmitter;
  readonly now?: () => Date;
}): RestartContext {
  return new RestartContext(opts);
}
