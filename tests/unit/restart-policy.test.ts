/**
 * tests/unit/restart-policy.test.ts
 *
 * 覆盖 src/runtime/restart-policy.ts：
 *   - exponentialRestart(attempt, opts) → ms（1s / 5s / 30s / cap）
 *   - shouldRestart(attempt, opts) → boolean
 *   - nextRestartAttempt(current, opts) → next
 *   - RestartContext.recordAttempt()：成功 / 失败计数 / 超限 emit
 *   - RestartContext.scheduleRestart()：emit restart_scheduled + 返 delayMs
 *   - RestartContext on() 监听器：3 次恢复 + 第 4 次 degraded + 事件写入
 *
 * 关键验收（来自 task.json T24）：
 *   - 模拟容器崩溃 1 次 → 自动恢复（restart_scheduled + restart_attempted success=true）
 *   - 连续 4 次失败 → 写 restart_exhausted 事件 + 标记 exhausted
 *   - 健康检查返回 200 标 online，非 2xx 标 degraded
 */

import { describe, expect, it } from 'vitest';

import {
  createRestartContext,
  DEFAULT_RESTART_POLICY,
  exponentialRestart,
  nextRestartAttempt,
  shouldRestart,
  type RestartEvent,
  type RestartPolicyOptions,
} from '../../src/runtime/restart-policy.js';

describe('runtime/restart-policy', () => {
  describe('exponentialRestart', () => {
    it('用例 1：attempt=1 → 1000ms（默认 initialDelayMs）', () => {
      expect(exponentialRestart(1)).toBe(1_000);
    });

    it('用例 2：attempt=2 → 5000ms（默认 secondDelayMs）', () => {
      expect(exponentialRestart(2)).toBe(5_000);
    });

    it('用例 3：attempt=3 → 30000ms（默认 thirdDelayMs）', () => {
      expect(exponentialRestart(3)).toBe(30_000);
    });

    it('用例 4：attempt>=4 → 仍是 30000ms（与第 3 次一致，调用方需先判断 shouldRestart）', () => {
      expect(exponentialRestart(4)).toBe(30_000);
      expect(exponentialRestart(99)).toBe(30_000);
    });

    it('用例 5：attempt<=0 → 0（防御性边界）', () => {
      expect(exponentialRestart(0)).toBe(0);
      expect(exponentialRestart(-1)).toBe(0);
    });

    it('用例 6：自定义 opts 覆盖默认值', () => {
      const opts: RestartPolicyOptions = {
        initialDelayMs: 500,
        secondDelayMs: 2_000,
        thirdDelayMs: 10_000,
      };
      expect(exponentialRestart(1, opts)).toBe(500);
      expect(exponentialRestart(2, opts)).toBe(2_000);
      expect(exponentialRestart(3, opts)).toBe(10_000);
    });
  });

  describe('shouldRestart', () => {
    it('用例 7：attempt <= maxAttempts=3 → true', () => {
      expect(shouldRestart(1)).toBe(true);
      expect(shouldRestart(2)).toBe(true);
      expect(shouldRestart(3)).toBe(true);
    });

    it('用例 8：attempt > maxAttempts=3 → false', () => {
      expect(shouldRestart(4)).toBe(false);
      expect(shouldRestart(99)).toBe(false);
    });

    it('用例 9：attempt<=0 → false', () => {
      expect(shouldRestart(0)).toBe(false);
      expect(shouldRestart(-1)).toBe(false);
    });

    it('用例 10：自定义 maxAttempts', () => {
      expect(shouldRestart(5, { maxAttempts: 5 })).toBe(true);
      expect(shouldRestart(6, { maxAttempts: 5 })).toBe(false);
    });
  });

  describe('nextRestartAttempt', () => {
    it('用例 11：current<maxAttempts → current+1', () => {
      expect(nextRestartAttempt(0)).toBe(1);
      expect(nextRestartAttempt(2)).toBe(3);
    });

    it('用例 12：current>=maxAttempts → current+1（标记超限）', () => {
      expect(nextRestartAttempt(3)).toBe(4);
      expect(nextRestartAttempt(5)).toBe(6);
    });

    it('用例 13：current<0 → 1', () => {
      expect(nextRestartAttempt(-1)).toBe(1);
    });
  });

  describe('RestartContext', () => {
    it('用例 14：3 次恢复（success=true）→ 不 emit restart_exhausted', () => {
      const ctx = createRestartContext({ asset_id: 'EQ-2024-0001' });
      const events: RestartEvent[] = [];
      ctx.on((e) => events.push(e));

      // 模拟「scheduleRestart → executeRestart(recordAttempt(success))」3 次
      for (let i = 1; i <= 3; i++) {
        ctx.scheduleRestart();
        const exhausted = ctx.recordAttempt(true);
        expect(exhausted).toBe(false);
      }

      expect(ctx.attempt()).toBe(3);
      expect(ctx.isExhausted()).toBe(false);

      const types = events.map((e) => e.type);
      // 3 次 scheduleRestart + 3 次 restart_attempted，无 restart_exhausted
      expect(types.filter((t) => t === 'restart_scheduled')).toHaveLength(3);
      expect(types.filter((t) => t === 'restart_attempted')).toHaveLength(3);
      expect(types.filter((t) => t === 'restart_exhausted')).toHaveLength(0);
    });

    it('用例 15：第 4 次失败 → emit restart_exhausted + exhausted=true', () => {
      const ctx = createRestartContext({ asset_id: 'EQ-2024-0001' });
      const events: RestartEvent[] = [];
      ctx.on((e) => events.push(e));

      // 前 3 次失败（attempt 1..3 都在 maxAttempts 内，不 emit exhausted）
      for (let i = 1; i <= 3; i++) {
        ctx.scheduleRestart();
        const exhausted = ctx.recordAttempt(false);
        expect(exhausted).toBe(false);
      }
      // 第 4 次（attempt=4，超 maxAttempts）→ emit exhausted
      ctx.scheduleRestart();
      const exhausted4 = ctx.recordAttempt(false);
      expect(exhausted4).toBe(true);

      expect(ctx.attempt()).toBe(4);
      expect(ctx.isExhausted()).toBe(true);

      const exhaustedEvents = events.filter((e) => e.type === 'restart_exhausted');
      expect(exhaustedEvents).toHaveLength(1);
      expect(exhaustedEvents[0]?.type).toBe('restart_exhausted');
      if (exhaustedEvents[0]?.type === 'restart_exhausted') {
        expect(exhaustedEvents[0].asset_id).toBe('EQ-2024-0001');
        expect(exhaustedEvents[0].attempts).toBe(4);
      }
    });

    it('用例 16：事件写入顺序：scheduled → attempted →（成功/失败 → exhausted）', () => {
      const ctx = createRestartContext({ asset_id: 'EQ-2024-0001' });
      const events: RestartEvent[] = [];
      ctx.on((e) => events.push(e));

      ctx.scheduleRestart();
      ctx.recordAttempt(true);
      ctx.scheduleRestart();
      ctx.recordAttempt(false);

      expect(events.map((e) => e.type)).toEqual([
        'restart_scheduled',
        'restart_attempted',
        'restart_scheduled',
        'restart_attempted',
      ]);

      if (events[0]?.type === 'restart_scheduled') {
        expect(events[0].attempt).toBe(1);
        expect(events[0].delayMs).toBe(1_000);
      }
      if (events[1]?.type === 'restart_attempted') {
        expect(events[1].attempt).toBe(1);
        expect(events[1].success).toBe(true);
      }
    });

    it('用例 17：scheduleRestart 返 delayMs（每次都基于「下一次 attempt」）', () => {
      const ctx = createRestartContext({ asset_id: 'EQ-2024-0001' });
      // scheduleRestart 不修改 _attempt；仅基于当前 _attempt 返「下一次」的延迟
      expect(ctx.scheduleRestart()).toBe(1_000); // 第一次：_attempt=0 → next=1 → 1s
      // 模拟 recordAttempt(false) 后 _attempt=1
      ctx.recordAttempt(false);
      expect(ctx.scheduleRestart()).toBe(5_000); // 第二次：_attempt=1 → next=2 → 5s
      ctx.recordAttempt(false);
      expect(ctx.scheduleRestart()).toBe(30_000); // 第三次：_attempt=2 → next=3 → 30s
    });

    it('用例 18：成功后 attempt 计数保留（不重置）— 由 caller 决定是否 reset', () => {
      const ctx = createRestartContext({ asset_id: 'EQ-2024-0001' });
      ctx.scheduleRestart();
      ctx.recordAttempt(true);
      expect(ctx.attempt()).toBe(1);
      ctx.scheduleRestart();
      ctx.recordAttempt(true);
      expect(ctx.attempt()).toBe(2);
    });

    it('用例 19：自定义 maxAttempts=2 时，第 3 次失败 → exhausted', () => {
      const ctx = createRestartContext({
        asset_id: 'EQ-2024-0001',
        options: { maxAttempts: 2 },
      });
      const events: RestartEvent[] = [];
      ctx.on((e) => events.push(e));

      ctx.scheduleRestart();
      expect(ctx.recordAttempt(false)).toBe(false); // attempt 1
      ctx.scheduleRestart();
      expect(ctx.recordAttempt(false)).toBe(false); // attempt 2
      ctx.scheduleRestart();
      expect(ctx.recordAttempt(false)).toBe(true); // attempt 3 → exhausted

      expect(ctx.isExhausted()).toBe(true);
      expect(events.filter((e) => e.type === 'restart_exhausted')).toHaveLength(1);
    });

    it('用例 20：监听器可解绑（on() 返回 off）', () => {
      const ctx = createRestartContext({ asset_id: 'EQ-2024-0001' });
      const events: RestartEvent[] = [];
      const off = ctx.on((e) => events.push(e));
      ctx.scheduleRestart();
      expect(events).toHaveLength(1);
      off();
      ctx.scheduleRestart();
      // 解绑后不应再收到事件
      expect(events).toHaveLength(1);
    });

    it('用例 21：事件包含 ISO 时间戳', () => {
      const fixedNow = new Date('2026-08-15T12:00:00.000Z');
      const ctx = createRestartContext({
        asset_id: 'EQ-2024-0001',
        now: () => fixedNow,
      });
      const events: RestartEvent[] = [];
      ctx.on((e) => events.push(e));
      ctx.scheduleRestart();
      ctx.recordAttempt(true);

      for (const event of events) {
        expect(event.at).toBe('2026-08-15T12:00:00.000Z');
      }
    });

    it('用例 22：DEFAULT_RESTART_POLICY 常量值与文档一致', () => {
      expect(DEFAULT_RESTART_POLICY.initialDelayMs).toBe(1_000);
      expect(DEFAULT_RESTART_POLICY.secondDelayMs).toBe(5_000);
      expect(DEFAULT_RESTART_POLICY.thirdDelayMs).toBe(30_000);
      expect(DEFAULT_RESTART_POLICY.maxAttempts).toBe(3);
    });

    it('用例 23：attempt 事件字段含 asset_id + attempt + 必需字段', () => {
      const ctx = createRestartContext({ asset_id: 'EQ-2024-9999' });
      const events: RestartEvent[] = [];
      ctx.on((e) => events.push(e));
      ctx.scheduleRestart();
      ctx.recordAttempt(false);

      const scheduled = events.find((e) => e.type === 'restart_scheduled');
      expect(scheduled).toBeDefined();
      if (scheduled?.type === 'restart_scheduled') {
        expect(scheduled.asset_id).toBe('EQ-2024-9999');
        expect(scheduled.attempt).toBe(1);
        expect(scheduled.delayMs).toBe(1_000);
      }

      const attempted = events.find((e) => e.type === 'restart_attempted');
      expect(attempted).toBeDefined();
      if (attempted?.type === 'restart_attempted') {
        expect(attempted.asset_id).toBe('EQ-2024-9999');
        expect(attempted.attempt).toBe(1);
        expect(attempted.success).toBe(false);
      }
    });
  });
});
