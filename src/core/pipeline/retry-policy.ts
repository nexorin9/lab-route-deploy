/**
 * retry-policy.ts：出站缓冲队列的重试策略。
 *
 * 设计动机：
 *   - 指数退避（exponential backoff）是出站缓冲队列的工业惯例，可避免「目标系统
 *     刚重启完成、连接方批量重试造成雪崩」。
 *   - 增加 ±jitter 随机扰动，避免多个队列在同一时刻集中重试（thundering herd）。
 *   - 上限 `maxDelayMs` 防止重试间隔无限增长（用户已长时间等待后仍能看到失败）。
 *
 * 责任链位置：
 *   - 上游：buffer-queue.ts (T21) 用它计算 next_retry_at
 *   - 下游：buffer-worker.ts (T21) 按 next_retry_at 调度 processOne
 */

export interface BackoffOptions {
  /** 当前已尝试次数（含首次失败的那次）。attempt=1 表示首次失败 → 下一次间隔 = baseDelayMs */
  attempt: number;
  /** 首次退避毫秒（默认 1000） */
  baseDelayMs?: number;
  /** 单次退避上限毫秒（默认 5 * 60 * 1000） */
  maxDelayMs?: number;
  /** 抖动比例 0..1（默认 0.2，即 ±20%） */
  jitterRatio?: number;
  /** 伪随机源（测试钩子；返回 0..1 之间） */
  random?: () => number;
}

/**
 * 计算下一次重试距今的毫秒数。
 *
 * 公式：
 *   raw = min(maxDelayMs, baseDelayMs * 2^(attempt-1))
 *   jitter = raw * jitterRatio * (2 * random() - 1)  // ±jitterRatio
 *   delay = max(0, round(raw + jitter))
 *
 * 边界：
 *   - attempt <= 0 → delay = 0（无重试，立即执行）
 *   - jitterRatio=0 → 严格指数，无扰动
 *   - random 注入固定 0 → delay = raw * (1 - jitterRatio)
 *   - random 注入固定 1 → delay = raw * (1 + jitterRatio)
 */
export function exponentialBackoff(opts: BackoffOptions): number {
  const baseDelayMs = opts.baseDelayMs ?? 1000;
  const maxDelayMs = opts.maxDelayMs ?? 5 * 60 * 1000;
  const jitterRatio = opts.jitterRatio ?? 0.2;
  const random = opts.random ?? Math.random;

  const attempt = Math.max(0, Math.floor(opts.attempt));
  if (attempt <= 0) return 0;

  const raw = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt - 1));
  const jitter = raw * jitterRatio * (2 * random() - 1);
  return Math.max(0, Math.round(raw + jitter));
}
