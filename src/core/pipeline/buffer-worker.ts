/**
 * buffer-worker.ts：周期拉取 route_queue 中的到期条目并 processOne。
 *
 * 设计动机：
 *   - 出站缓冲队列（buffer-queue.ts）只在调用 processOne 时推进状态；
 *     编排层跑完后通常不会再回来主动调用。需要一个独立的 worker 按 tick
 *     持续扫描 route_queue，处理「目标系统刚恢复」「重试间隔已到」等场景。
 *   - 与 buffer-queue 解耦：worker 只持有「句柄 + 间隔」，可以独立启停。
 *
 * 责任链：
 *   - 上游：API/CLI 启动时 createBufferWorker 并 start()；graceful shutdown 时 stop()
 *   - 下游：调用 buffer-queue 的 processOne() 处理每一条到期条目
 *
 * 验收故事（T21）：
 *   设备工程师上线一台边缘设备，编排层 route 阶段网络抖动 → 入 route_queue；
 *   buffer-worker 每 1s tick → 拉到期条目 → 调 adapter.push()；
 *   若成功 → mark completed；若失败次数 < maxAttempts → 写回 pending（带退避）；
 *   若失败次数 ≥ maxAttempts → 入 route_dlq。worker 进程 kill -9 后重启，
 *   下次 start() 时 loadPending() 把残留 inflight 回退为 pending 继续处理。
 */

import type { BufferQueue } from './buffer-queue.js';

export interface BufferWorkerOptions {
  /** 由 createBufferQueue 返回的队列句柄 */
  queue: BufferQueue;
  /** 扫描间隔毫秒（默认 1000） */
  intervalMs?: number;
  /** 单次 tick 最多处理的条目数（默认 50，避免长事务锁住 SQLite） */
  maxPerTick?: number;
  /** setTimeout 注入（测试用） */
  setTimeoutFn?: (cb: () => void, ms: number) => unknown;
  /** clearTimeout 注入（测试用） */
  clearTimeoutFn?: (handle: unknown) => void;
}

/** 暴露类型别名（避免循环依赖） */
type QueueHandle = ReturnType<typeof import('./buffer-queue.js').createBufferQueue>;

export function createBufferWorker(opts: { queue: QueueHandle } & Omit<BufferWorkerOptions, 'queue'>) {
  const queue = opts.queue;
  const intervalMs = opts.intervalMs ?? 1000;
  const maxPerTick = opts.maxPerTick ?? 50;
  const setTimeoutFn = opts.setTimeoutFn ?? ((cb, ms) => setTimeout(cb, ms));
  const clearTimeoutFn = opts.clearTimeoutFn ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));

  let timer: unknown = null;
  let running = false;
  let tickPromise: Promise<void> | null = null;

  /** 单次 tick：拉到期条目 + processOne；遇错记录到 console 不抛出（worker 不应崩溃） */
  async function tick(): Promise<void> {
    if (!running) return;
    try {
      // 启动时一次性 loadPending（恢复 inflight → pending）
      queue.loadPending();
      let processed = 0;
      while (running && processed < maxPerTick) {
        const out = await queue.processOne();
        if (!out.processed) break;
        processed += 1;
      }
    } catch (err) {
      // worker 不应让未捕获异常杀死循环；记录即可
      // eslint-disable-next-line no-console
      console.error('[buffer-worker] tick error:', err);
    }
  }

  function schedule(): void {
    if (!running) return;
    timer = setTimeoutFn(() => {
      tickPromise = tick().finally(() => {
        if (running) schedule();
      });
    }, intervalMs);
  }

  /** 启动 worker（幂等） */
  function start(): void {
    if (running) return;
    running = true;
    schedule();
  }

  /** 停止 worker（幂等）；等待当前 tick 结束 */
  async function stop(): Promise<void> {
    running = false;
    if (timer !== null) {
      clearTimeoutFn(timer);
      timer = null;
    }
    if (tickPromise) {
      await tickPromise.catch(() => undefined);
    }
  }

  /** 当前是否运行中（测试用） */
  function isRunning(): boolean {
    return running;
  }

  /** 手动触发一次 tick（测试用） */
  async function runOnce(): Promise<void> {
    await tick();
  }

  return {
    start,
    stop,
    isRunning,
    runOnce,
  };
}
