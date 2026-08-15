/**
 * src/dashboard/refresh-loop.ts：Dashboard 自动刷新循环 + 连接状态跟踪。
 *
 * 设计动机（与 app.js 中的 setInterval 刷新保持一致）：
 *   - 把"定时拉数据 + 失败转 disconnected 状态"的逻辑提到独立模块，
 *     既能被 app.js 内联复用，也能被 vitest 直接单测（用 vi.useFakeTimers）。
 *   - 不依赖 DOM / window；调用方负责把结果反映到 UI。
 *
 * 设计约束：
 *   - 纯 setInterval 包装；不引入额外的事件循环依赖。
 *   - 连接状态：连续 fetch 成功保持 connected，任一失败转 disconnected。
 *   - 测试钩子：setIntervalFn / clearIntervalFn 注入，便于 fake timer。
 */

export type ConnectionState = 'connected' | 'disconnected';

export interface RefreshLoopOptions {
  /** 刷新周期（毫秒）。 */
  intervalMs: number;
  /** 每次 tick 时调用的拉数据函数（用于探测连通性 + 拉真实数据）。 */
  fetch: () => Promise<unknown>;
  /** 拉数据成功后的回调（更新 UI）。 */
  onTick?: () => void | Promise<void>;
  /** 拉数据失败后的回调（展示 banner）。 */
  onError?: (err: Error) => void;
  /** 测试钩子：替换 setInterval。 */
  setIntervalFn?: (cb: () => void, ms: number) => NodeJS.Timeout | number;
  /** 测试钩子：替换 clearInterval。 */
  clearIntervalFn?: (handle: NodeJS.Timeout | number) => void;
}

export interface RefreshLoop {
  start(): void;
  stop(): void;
  /** 主动跑一次 tick（不论是否在 running）。 */
  tickOnce(): Promise<void>;
  isRunning(): boolean;
  getConnectionState(): ConnectionState;
  getTickCount(): number;
  getErrorCount(): number;
}

/**
 * 创建自动刷新循环。
 * 不传 onError 时，错误被吞掉（仅状态变化）。
 */
export function createRefreshLoop(opts: RefreshLoopOptions): RefreshLoop {
  const setIntervalFn = opts.setIntervalFn ?? setInterval;
  const clearIntervalFn = opts.clearIntervalFn ?? clearInterval;

  let handle: NodeJS.Timeout | number | null = null;
  let running = false;
  let connectionState: ConnectionState = 'connected';
  let tickCount = 0;
  let errorCount = 0;

  async function tick(): Promise<void> {
    tickCount += 1;
    try {
      await opts.fetch();
      connectionState = 'connected';
      if (opts.onTick) {
        await opts.onTick();
      }
    } catch (e) {
      connectionState = 'disconnected';
      errorCount += 1;
      if (opts.onError) {
        const err = e instanceof Error ? e : new Error(String(e));
        try {
          opts.onError(err);
        } catch {
          // swallow callback errors to keep refresh loop alive
        }
      }
    }
  }

  return {
    start() {
      if (running) return;
      running = true;
      handle = setIntervalFn(() => {
        void tick();
      }, opts.intervalMs);
    },
    stop() {
      if (!running) return;
      running = false;
      if (handle !== null) {
        clearIntervalFn(handle);
        handle = null;
      }
    },
    async tickOnce() {
      await tick();
    },
    isRunning() {
      return running;
    },
    getConnectionState() {
      return connectionState;
    },
    getTickCount() {
      return tickCount;
    },
    getErrorCount() {
      return errorCount;
    },
  };
}