/**
 * buffer-queue 单元测试（T21）
 *
 * 覆盖：
 *   1. 成功 → 写 route_queue (status='completed')
 *   2. 失败 → 按指数退避重试（next_retry_at 推进）
 *   3. 幂等键去重（同 key 在 pending/inflight/completed/dlq 都不重复入队）
 *   4. N 次失败入 route_dlq
 *   5. 进程 kill 后可恢复（loadPending 把 inflight 回退为 pending）
 *   6. 退避 jitter ±20%
 *   7. loadPending 恢复未完成条目
 *   8. retry-policy 边界：attempt=0 / 负数
 *   9. 缺少 db / adapter 抛错
 *  10. 大量条目顺序保留（FIFO by next_retry_at）
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Buffer } from 'node:buffer';
import { openLedgerDb, closeLedgerDb, type DbHandle } from '../../src/core/ledger/db.js';
import {
  createBufferQueue,
  BufferQueueOptionsError,
  CtxSerializationError,
} from '../../src/core/pipeline/buffer-queue.js';
import { exponentialBackoff } from '../../src/core/pipeline/retry-policy.js';
import {
  RouteError,
  type RoutingAdapter,
  type RouteResult,
  type RoutingContext,
} from '../../src/core/pipeline/route.js';
import { makeLisPlaceholderResult } from '../../src/adapters/outbound/lis-binary.js';

let db: DbHandle;

function baseContext(overrides: Partial<RoutingContext> = {}): RoutingContext {
  return {
    idempotency_key: 'idem-t21-001',
    asset_id: 'EQ-2024-0001',
    target_system: 'HIS',
    target_adapter: 'hl7v2-mllp',
    snapshot_hash: 'a'.repeat(64),
    timeoutMs: 5000,
    ...overrides,
  };
}

function buildStubAdapter(result: RouteResult, failTimes = 0): RoutingAdapter {
  let calls = 0;
  return {
    kind: result.idempotency_key === 'lis' ? 'lis-binary' : 'hl7v2-mllp',
    async push(_payload, _ctx) {
      calls += 1;
      if (calls <= failTimes) {
        throw new RouteError({
          reason: 'connection_refused',
          message: `simulated failure ${calls}`,
          idempotency_key: _ctx.idempotency_key,
          target_system: _ctx.target_system,
          target_adapter: _ctx.target_adapter,
        });
      }
      return { ...result, attempts: calls - 1 };
    },
    async healthcheck() {
      return { ok: true, latencyMs: 0 };
    },
  };
}

beforeEach(() => {
  db = openLedgerDb({ path: ':memory:' });
});

afterEach(() => {
  closeLedgerDb(db);
});

describe('createBufferQueue — option validation', () => {
  it('throws when db is missing', () => {
    expect(() =>
      createBufferQueue({
        db: undefined as unknown as DbHandle,
        adapter: buildStubAdapter(makeLisPlaceholderResult('idem-x')),
      }),
    ).toThrow(BufferQueueOptionsError);
  });

  it('throws when adapter is missing', () => {
    expect(() =>
      createBufferQueue({
        db,
        adapter: undefined as unknown as RoutingAdapter,
      }),
    ).toThrow(BufferQueueOptionsError);
  });
});

describe('createBufferQueue — happy path', () => {
  it('writes entry to route_queue with status=pending', () => {
    const q = createBufferQueue({
      db,
      adapter: buildStubAdapter(makeLisPlaceholderResult('idem-t21-001')),
      baseDelayMs: 1,
      jitterRatio: 0,
    });
    const ctx = baseContext();
    const r = q.enqueue(Buffer.from('payload-bytes'), ctx);
    expect(r.enqueued).toBe(true);
    expect(r.entry.status).toBe('pending');
    expect(r.entry.attempts).toBe(0);
    expect(r.entry.idempotency_key).toBe(ctx.idempotency_key);
    expect(r.entry.asset_id).toBe(ctx.asset_id);
    expect(r.entry.target_system).toBe('HIS');
    expect(r.entry.target_adapter).toBe('hl7v2-mllp');
    expect(q.pendingSize()).toBe(1);
    expect(q.completedSize()).toBe(0);
    expect(q.dlqSize()).toBe(0);
  });

  it('processOne moves entry to completed (status=completed, completed_at set)', async () => {
    const q = createBufferQueue({
      db,
      adapter: buildStubAdapter(makeLisPlaceholderResult('idem-t21-001')),
      baseDelayMs: 1,
      jitterRatio: 0,
    });
    q.enqueue(Buffer.from('payload'), baseContext());
    const out = await q.processOne();
    expect(out.processed).toBe(true);
    expect(out.result).toBeDefined();
    expect(out.dlq).toBeUndefined();
    const entry = q.getEntry('idem-t21-001');
    expect(entry?.status).toBe('completed');
    expect(entry?.completed_at).toBeTruthy();
    expect(q.pendingSize()).toBe(0);
    expect(q.completedSize()).toBe(1);
  });
});

describe('createBufferQueue — retry & backoff', () => {
  it('retries with exponential backoff and succeeds after N failures', async () => {
    let nowMs = 1_700_000_000_000;
    const q = createBufferQueue({
      db,
      adapter: buildStubAdapter(makeLisPlaceholderResult('idem-t21-001'), 2),
      baseDelayMs: 100,
      maxDelayMs: 1000,
      jitterRatio: 0,
      maxAttempts: 5,
      now: () => new Date(nowMs),
    });
    q.enqueue(Buffer.from('p'), baseContext());

    // 1st attempt → fail, schedule next_retry_at = now+100
    let out = await q.processOne();
    expect(out.processed).toBe(true);
    expect(out.retried).toBe(true);
    let entry = q.getEntry('idem-t21-001');
    expect(entry?.attempts).toBe(1);
    expect(entry?.status).toBe('pending');
    expect(entry?.last_error).toContain('connection_refused');

    // 推进时间，2nd attempt → fail
    nowMs += 200;
    out = await q.processOne();
    expect(out.retried).toBe(true);
    entry = q.getEntry('idem-t21-001');
    expect(entry?.attempts).toBe(2);

    // 推进时间，3rd attempt → 成功
    nowMs += 500;
    out = await q.processOne();
    expect(out.processed).toBe(true);
    expect(out.dlq).toBeUndefined();
    expect(q.completedSize()).toBe(1);
  });

  it('moves entry to dlq after exceeding maxAttempts', async () => {
    let nowMs = 1_700_000_000_000;
    const q = createBufferQueue({
      db,
      adapter: buildStubAdapter(makeLisPlaceholderResult('idem-t21-001'), 100),
      baseDelayMs: 1,
      maxDelayMs: 1,
      jitterRatio: 0,
      maxAttempts: 3,
      now: () => new Date(nowMs),
    });
    q.enqueue(Buffer.from('p'), baseContext());

    for (let i = 0; i < 3; i++) {
      const out = await q.processOne();
      expect(out.processed).toBe(true);
      nowMs += 100;
    }

    expect(q.dlqSize()).toBe(1);
    expect(q.pendingSize()).toBe(0);
    expect(q.completedSize()).toBe(0);
    expect(q._hasDlqKey('idem-t21-001')).toBe(true);
    expect(q._hasPendingKey('idem-t21-001')).toBe(false);
    const entry = q.getEntry('idem-t21-001');
    expect(entry?.status).toBe('dlq');
    expect(entry?.attempts).toBe(3);
    expect(entry?.last_error).toContain('connection_refused');
  });

  it('respects maxDelayMs cap on backoff growth', () => {
    const q = createBufferQueue({
      db,
      adapter: buildStubAdapter(makeLisPlaceholderResult('x')),
      baseDelayMs: 100,
      maxDelayMs: 500,
      jitterRatio: 0,
    });
    const cap = (q as unknown as { _computeBackoff: (n: number) => number })._computeBackoff(20);
    expect(cap).toBe(500);
  });

  it('jitter stays within ±20% of base', () => {
    const samples = 200;
    let sum = 0;
    let min = Infinity;
    let max = -Infinity;
    for (let i = 0; i < samples; i++) {
      const v = exponentialBackoff({
        attempt: 3, // raw = base * 4
        baseDelayMs: 100,
        maxDelayMs: 10000,
        jitterRatio: 0.2,
      });
      sum += v;
      min = Math.min(min, v);
      max = Math.max(max, v);
    }
    const mean = sum / samples;
    // raw = 400，±20% → [320, 480]
    expect(min).toBeGreaterThanOrEqual(320);
    expect(max).toBeLessThanOrEqual(480);
    // 均值应接近 400
    expect(Math.abs(mean - 400)).toBeLessThan(20);
  });
});

describe('createBufferQueue — idempotency dedup', () => {
  it('returns enqueued=false for already-pending key', () => {
    const q = createBufferQueue({
      db,
      adapter: buildStubAdapter(makeLisPlaceholderResult('idem-t21-001')),
      baseDelayMs: 1,
      jitterRatio: 0,
    });
    const ctx = baseContext();
    const r1 = q.enqueue(Buffer.from('p'), ctx);
    expect(r1.enqueued).toBe(true);
    const r2 = q.enqueue(Buffer.from('p'), ctx);
    expect(r2.enqueued).toBe(false);
    expect(r2.entry.idempotency_key).toBe(ctx.idempotency_key);
    expect(q.pendingSize()).toBe(1);
  });

  it('returns enqueued=false for already-completed key', async () => {
    const q = createBufferQueue({
      db,
      adapter: buildStubAdapter(makeLisPlaceholderResult('idem-t21-001')),
      baseDelayMs: 1,
      jitterRatio: 0,
    });
    q.enqueue(Buffer.from('p'), baseContext());
    await q.processOne();
    const r2 = q.enqueue(Buffer.from('p'), baseContext());
    expect(r2.enqueued).toBe(false);
    expect(r2.entry.status).toBe('completed');
  });

  it('returns enqueued=false for already-dlq key', async () => {
    let nowMs = 1_700_000_000_000;
    const q = createBufferQueue({
      db,
      adapter: buildStubAdapter(makeLisPlaceholderResult('idem-t21-001'), 100),
      baseDelayMs: 1,
      maxDelayMs: 1,
      jitterRatio: 0,
      maxAttempts: 2,
      now: () => new Date(nowMs),
    });
    q.enqueue(Buffer.from('p'), baseContext());
    await q.processOne(); // attempt 1 fail
    nowMs += 100;
    await q.processOne(); // attempt 2 fail → dlq
    expect(q.dlqSize()).toBe(1);

    const r2 = q.enqueue(Buffer.from('p'), baseContext());
    expect(r2.enqueued).toBe(false);
    expect(r2.entry.status).toBe('dlq');
  });

  it('throws RouteError for empty idempotency_key', () => {
    const q = createBufferQueue({
      db,
      adapter: buildStubAdapter(makeLisPlaceholderResult('x')),
      baseDelayMs: 1,
      jitterRatio: 0,
    });
    expect(() =>
      q.enqueue(Buffer.from('p'), { ...baseContext(), idempotency_key: '' }),
    ).toThrow(RouteError);
  });
});

describe('createBufferQueue — restart recovery', () => {
  it('loadPending rolls back inflight → pending on restart', () => {
    // 直接 INSERT 一条 status='inflight' 模拟「上次进程崩了没完成」
    db.prepare(
      `INSERT INTO route_queue
        (idempotency_key, asset_id, target_system, target_adapter,
         snapshot_hash, trace_id, payload, ctx_json,
         attempts, status, next_retry_at, last_error, enqueued_at, completed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'inflight', ?, NULL, ?, NULL)`,
    ).run(
      'idem-restart',                                                                 // 1: idempotency_key
      'EQ-2024-0099',                                                                 // 2: asset_id
      'HIS',                                                                          // 3: target_system
      'hl7v2-mllp',                                                                   // 4: target_adapter
      null,                                                                           // 5: snapshot_hash
      null,                                                                           // 6: trace_id
      Buffer.from('orphan-payload'),                                                  // 7: payload
      JSON.stringify({ idempotency_key: 'idem-restart', asset_id: 'EQ-2024-0099' }),  // 8: ctx_json
      1,                                                                              // 9: attempts
      new Date(Date.now() - 60_000).toISOString(),                                    // 10: next_retry_at
      new Date(Date.now() - 120_000).toISOString(),                                   // 11: enqueued_at
    );

    const q = createBufferQueue({
      db,
      adapter: buildStubAdapter(makeLisPlaceholderResult('idem-restart')),
      baseDelayMs: 1,
      jitterRatio: 0,
    });
    // 启动前 inflight 仍是 inflight
    const before = db
      .prepare(`SELECT status FROM route_queue WHERE idempotency_key = ?`)
      .get('idem-restart') as { status: string };
    expect(before.status).toBe('inflight');

    const recovered = q.loadPending();
    expect(recovered).toBe(1);

    // loadPending 后回退为 pending
    const after = db
      .prepare(`SELECT status FROM route_queue WHERE idempotency_key = ?`)
      .get('idem-restart') as { status: string };
    expect(after.status).toBe('pending');
  });

  it('persists entries across queue instances on the same DB (simulated restart)', async () => {
    // 1st instance: 入队 + 第一次失败
    let nowMs = 1_700_000_000_000;
    const q1 = createBufferQueue({
      db,
      adapter: buildStubAdapter(makeLisPlaceholderResult('idem-restart'), 100),
      baseDelayMs: 100,
      maxDelayMs: 1000,
      jitterRatio: 0,
      maxAttempts: 5,
      now: () => new Date(nowMs),
    });
    q1.enqueue(Buffer.from('p'), baseContext({ idempotency_key: 'idem-restart' }));
    let out = await q1.processOne(); // fail (attempt 1)
    expect(out.retried).toBe(true);
    expect((q1.getEntry('idem-restart')?.attempts ?? 0)).toBe(1);

    // 模拟「进程重启」：再开一个 queue 实例，DB 同一份
    const q2 = createBufferQueue({
      db,
      adapter: buildStubAdapter(makeLisPlaceholderResult('idem-restart'), 0),
      baseDelayMs: 100,
      maxDelayMs: 1000,
      jitterRatio: 0,
      maxAttempts: 5,
      now: () => new Date(nowMs + 1000),
    });
    expect(q2.pendingSize()).toBe(1);
    q2.loadPending();
    out = await q2.processOne(); // 这次 adapter 已不再 fail → 成功
    expect(out.processed).toBe(true);
    expect(out.dlq).toBeUndefined();
    expect(q2.completedSize()).toBe(1);
  });
});

describe('createBufferQueue — drain & multi-entry', () => {
  it('drain processes all currently-due entries', async () => {
    const adapter: RoutingAdapter = {
      kind: 'hl7v2-mllp',
      async push(_payload, ctx) {
        return makeLisPlaceholderResult(ctx.idempotency_key);
      },
      async healthcheck() {
        return { ok: true, latencyMs: 0 };
      },
    };
    const q = createBufferQueue({ db, adapter, baseDelayMs: 1, jitterRatio: 0 });
    for (let i = 0; i < 10; i++) {
      q.enqueue(Buffer.from(`p${i}`), baseContext({ idempotency_key: `idem-batch-${i}` }));
    }
    const outcomes = await q.drain();
    expect(outcomes.length).toBe(10);
    expect(q.completedSize()).toBe(10);
    expect(q.pendingSize()).toBe(0);
  });

  it('processes entries in FIFO order by next_retry_at', async () => {
    let nowMs = 1_700_000_000_000;
    const seenOrder: string[] = [];
    const adapter: RoutingAdapter = {
      kind: 'hl7v2-mllp',
      async push(_payload, ctx) {
        seenOrder.push(ctx.idempotency_key);
        return makeLisPlaceholderResult(ctx.idempotency_key);
      },
      async healthcheck() {
        return { ok: true, latencyMs: 0 };
      },
    };
    const q = createBufferQueue({
      db,
      adapter,
      baseDelayMs: 1,
      jitterRatio: 0,
      now: () => new Date(nowMs),
    });
    // 入队 3 条同 key 不同顺序
    q.enqueue(Buffer.from('a'), baseContext({ idempotency_key: 'idem-fifo-a' }));
    q.enqueue(Buffer.from('b'), baseContext({ idempotency_key: 'idem-fifo-b' }));
    q.enqueue(Buffer.from('c'), baseContext({ idempotency_key: 'idem-fifo-c' }));
    await q.drain();
    expect(seenOrder).toEqual(['idem-fifo-a', 'idem-fifo-b', 'idem-fifo-c']);
  });
});

describe('createBufferQueue — payload & ctx roundtrip', () => {
  it('preserves Buffer payload bytes through queue + adapter', async () => {
    const original = Buffer.from('二进制 bytes \x00\x01\x02 中文');
    let receivedPayload: Buffer | undefined;
    const adapter: RoutingAdapter = {
      kind: 'hl7v2-mllp',
      async push(payload, ctx) {
        receivedPayload = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
        return makeLisPlaceholderResult(ctx.idempotency_key);
      },
      async healthcheck() {
        return { ok: true, latencyMs: 0 };
      },
    };
    const q = createBufferQueue({
      db,
      adapter,
      baseDelayMs: 1,
      jitterRatio: 0,
    });
    q.enqueue(original, baseContext());
    await q.processOne();
    expect(receivedPayload).toBeDefined();
    expect(receivedPayload!.equals(original)).toBe(true);
  });

  it('preserves routing context (asset_id / target_system / snapshot_hash / trace_id)', async () => {
    let receivedCtx: RoutingContext | undefined;
    const adapter: RoutingAdapter = {
      kind: 'hl7v2-mllp',
      async push(_payload, ctx) {
        receivedCtx = ctx;
        return makeLisPlaceholderResult(ctx.idempotency_key);
      },
      async healthcheck() {
        return { ok: true, latencyMs: 0 };
      },
    };
    const q = createBufferQueue({
      db,
      adapter,
      baseDelayMs: 1,
      jitterRatio: 0,
    });
    const expectedSnapshot = 'b'.repeat(64);
    q.enqueue(
      Buffer.from('p'),
      baseContext({
        idempotency_key: 'idem-ctx',
        asset_id: 'EQ-2024-7777',
        target_system: 'EMR',
        target_adapter: 'hl7v2-mllp',
        snapshot_hash: expectedSnapshot,
        trace_id: 'trace-xyz-001',
      }),
    );
    await q.processOne();
    expect(receivedCtx?.asset_id).toBe('EQ-2024-7777');
    expect(receivedCtx?.target_system).toBe('EMR');
    expect(receivedCtx?.snapshot_hash).toBe(expectedSnapshot);
    expect(receivedCtx?.trace_id).toBe('trace-xyz-001');
  });
});

describe('createBufferQueue — error handling', () => {
  it('records last_error with reason + message on RouteError', async () => {
    let nowMs = 1_700_000_000_000;
    const q = createBufferQueue({
      db,
      adapter: buildStubAdapter(makeLisPlaceholderResult('idem-err'), 1),
      baseDelayMs: 1,
      jitterRatio: 0,
      maxAttempts: 5,
      now: () => new Date(nowMs),
    });
    q.enqueue(Buffer.from('p'), baseContext({ idempotency_key: 'idem-err' }));
    await q.processOne(); // fail
    const entry = q.getEntry('idem-err');
    expect(entry?.last_error).toContain('connection_refused');
    expect(entry?.last_error).toContain('simulated failure');
  });

  it('re-throws non-RouteError (adapter bug)', async () => {
    const brokenAdapter: RoutingAdapter = {
      kind: 'hl7v2-mllp',
      async push() {
        throw new TypeError('adapter bug: forgot to await');
      },
      async healthcheck() {
        return { ok: true, latencyMs: 0 };
      },
    };
    const q = createBufferQueue({
      db,
      adapter: brokenAdapter,
      baseDelayMs: 1,
      jitterRatio: 0,
    });
    q.enqueue(Buffer.from('p'), baseContext());
    await expect(q.processOne()).rejects.toBeInstanceOf(TypeError);
  });

  it('CtxSerializationError raised when ctx contains circular ref', () => {
    const q = createBufferQueue({
      db,
      adapter: buildStubAdapter(makeLisPlaceholderResult('x')),
      baseDelayMs: 1,
      jitterRatio: 0,
    });
    const circular: Record<string, unknown> = { foo: 1 };
    circular.self = circular;
    expect(() =>
      q.enqueue(Buffer.from('p'), {
        ...baseContext({ idempotency_key: 'idem-circ' }),
        // snapshot_hash 注入 circular 对象会让 JSON.stringify 抛错
        snapshot_hash: circular as unknown as string,
      }),
    ).toThrow(CtxSerializationError);
  });
});

describe('exponentialBackoff — pure function boundaries', () => {
  it('returns 0 for attempt <= 0', () => {
    expect(exponentialBackoff({ attempt: 0, baseDelayMs: 100, jitterRatio: 0 })).toBe(0);
    expect(exponentialBackoff({ attempt: -3, baseDelayMs: 100, jitterRatio: 0 })).toBe(0);
  });

  it('caps at maxDelayMs', () => {
    const v = exponentialBackoff({
      attempt: 30,
      baseDelayMs: 1000,
      maxDelayMs: 5000,
      jitterRatio: 0,
    });
    expect(v).toBe(5000);
  });

  it('uses injected random for jitter determinism', () => {
    const lowV = exponentialBackoff({
      attempt: 2,
      baseDelayMs: 100,
      maxDelayMs: 10000,
      jitterRatio: 0.2,
      random: () => 0,
    });
    const highV = exponentialBackoff({
      attempt: 2,
      baseDelayMs: 100,
      maxDelayMs: 10000,
      jitterRatio: 0.2,
      random: () => 1,
    });
    // raw=200, jitter=±20% → low=160, high=240
    expect(lowV).toBe(160);
    expect(highV).toBe(240);
  });

  it('returns raw (no jitter) when jitterRatio=0 and random omitted', () => {
    const v = exponentialBackoff({
      attempt: 4,
      baseDelayMs: 100,
      maxDelayMs: 10000,
      jitterRatio: 0,
    });
    // 100 * 2^3 = 800
    expect(v).toBe(800);
  });
});
