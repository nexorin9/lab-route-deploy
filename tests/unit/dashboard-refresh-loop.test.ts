/**
 * tests/unit/dashboard-refresh-loop.test.ts：Dashboard 刷新循环 + 连接状态单测。
 *
 * 覆盖：
 *   - createRefreshLoop 启动 / 停止 / 重复启停幂等
 *   - tickOnce 调用 fetch + onTick，错误走 onError
 *   - fetch 失败累计 → connectionState='disconnected'
 *   - fetch 成功恢复 → connectionState='connected'
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createRefreshLoop } from '../../src/dashboard/refresh-loop.js';

describe('createRefreshLoop', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('start 后 isRunning=true，stop 后 false', () => {
    const loop = createRefreshLoop({
      intervalMs: 1000,
      fetch: async () => undefined,
    });
    expect(loop.isRunning()).toBe(false);
    loop.start();
    expect(loop.isRunning()).toBe(true);
    loop.stop();
    expect(loop.isRunning()).toBe(false);
  });

  it('重复 start 幂等（只注册一次 setInterval）', () => {
    const setIntervalFn = vi.fn(
      () => 0 as unknown as NodeJS.Timeout,
    );
    const loop = createRefreshLoop({
      intervalMs: 1000,
      fetch: async () => undefined,
      setIntervalFn,
    });
    loop.start();
    loop.start();
    expect(setIntervalFn).toHaveBeenCalledTimes(1);
  });

  it('重复 stop 幂等（只调用一次 clearInterval）', () => {
    let handle: NodeJS.Timeout | number = 0;
    const setIntervalFn = vi.fn(() => {
      handle = 1;
      return handle;
    });
    const clearIntervalFn = vi.fn();
    const loop = createRefreshLoop({
      intervalMs: 1000,
      fetch: async () => undefined,
      setIntervalFn,
      clearIntervalFn,
    });
    loop.start();
    loop.stop();
    loop.stop();
    expect(clearIntervalFn).toHaveBeenCalledTimes(1);
  });

  it('tickOnce 调用 fetch 并触发 onTick', async () => {
    const fetchFn = vi.fn(async () => ({ ok: true }));
    const onTick = vi.fn();
    const loop = createRefreshLoop({ intervalMs: 1000, fetch: fetchFn, onTick });
    await loop.tickOnce();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(onTick).toHaveBeenCalledTimes(1);
    expect(loop.getTickCount()).toBe(1);
    expect(loop.getErrorCount()).toBe(0);
    expect(loop.getConnectionState()).toBe('connected');
  });

  it('tickOnce 时 fetch 抛错 → 触发 onError + state 转 disconnected + errorCount++', async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    const onError = vi.fn();
    const loop = createRefreshLoop({
      intervalMs: 1000,
      fetch: fetchFn,
      onError,
    });
    await loop.tickOnce();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]?.message).toBe('ECONNREFUSED');
    expect(loop.getConnectionState()).toBe('disconnected');
    expect(loop.getErrorCount()).toBe(1);
  });

  it('失败 → 成功 → state 从 disconnected 回到 connected，errorCount 不重置（仅在 start/stop 重置）', async () => {
    let calls = 0;
    const fetchFn = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error('boom');
      return null;
    });
    const loop = createRefreshLoop({ intervalMs: 1000, fetch: fetchFn });
    await loop.tickOnce();
    expect(loop.getConnectionState()).toBe('disconnected');
    await loop.tickOnce();
    expect(loop.getConnectionState()).toBe('connected');
    expect(loop.getErrorCount()).toBe(1);
  });

  it('定时器在 intervalMs 后触发 tick', async () => {
    const fetchFn = vi.fn(async () => null);
    const loop = createRefreshLoop({ intervalMs: 1000, fetch: fetchFn });
    loop.start();
    expect(fetchFn).toHaveBeenCalledTimes(0);
    vi.advanceTimersByTime(1000);
    // 让 microtasks（fetch promise）跑完
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchFn).toHaveBeenCalledTimes(2);
    loop.stop();
  });

  it('onError 自身抛错不杀循环（错误吞噬）', async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error('boom');
    });
    const onError = vi.fn(() => {
      throw new Error('callback-failure');
    });
    const loop = createRefreshLoop({
      intervalMs: 1000,
      fetch: fetchFn,
      onError,
    });
    // tickOnce 多次调用，循环不能因为 onError 抛错而崩
    await loop.tickOnce();
    await loop.tickOnce();
    expect(loop.getTickCount()).toBe(2);
    expect(loop.getErrorCount()).toBe(2);
    expect(loop.getConnectionState()).toBe('disconnected');
  });

  it('未传 onError 时错误被吞掉，仅 state 变化', async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error('silent');
    });
    const loop = createRefreshLoop({ intervalMs: 1000, fetch: fetchFn });
    await loop.tickOnce();
    expect(loop.getConnectionState()).toBe('disconnected');
    expect(loop.getErrorCount()).toBe(1);
  });
});