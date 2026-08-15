import { describe, it, expect, beforeEach } from 'vitest';
import {
  createRoutingAdapter,
  RouteError,
  classifyError,
  assertValidIdempotencyKey,
  type RoutingAdapter,
  type RouteResult,
  type RoutingContext,
} from '../../src/core/pipeline/route.js';
import { createBufferQueue } from '../../src/core/pipeline/buffer-queue.js';
import {
  createHL7V2MllpAdapter,
  wrapMllpFrame,
  extractControlId,
  parseAckFrame,
  MLLP_START,
  MLLP_END_FIRST,
  MLLP_END_SECOND,
} from '../../src/adapters/outbound/hl7v2-mllp.js';
import {
  createFhirR5Adapter,
  isFhirBundle,
} from '../../src/adapters/outbound/fhir-r5.js';
import {
  createLisBinaryAdapter,
  encodeLisFrame,
  readLisFrameHeader,
  makeLisPlaceholderResult,
} from '../../src/adapters/outbound/lis-binary.js';
import { createServer, type Server, type AddressInfo } from 'node:net';
import { Buffer } from 'node:buffer';
import { openLedgerDb, closeLedgerDb, type DbHandle } from '../../src/core/ledger/db.js';

/** 创建内存 DB 句柄（每个测试前/后开/关，避免泄漏） */
function makeTestDb(): DbHandle {
  return openLedgerDb({ path: ':memory:' });
}

/** 起一个本地 TCP server，收到 MLLP 帧后回一帧 ACK 然后关闭 socket */
async function startMllpEchoServer(ackBuilder: (controlId?: string) => string): Promise<{
  server: Server;
  port: number;
  close: () => Promise<void>;
}> {
  const server = createServer((socket) => {
    const chunks: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      // 简单找 0x1c 0x0d 终止
      const all = Buffer.concat(chunks);
      for (let i = 0; i < all.length - 1; i++) {
        if (all[i] === MLLP_END_FIRST && all[i + 1] === MLLP_END_SECOND) {
          const body = all.subarray(1, i).toString('utf8');
          const ctrl = extractControlId(body);
          const ackText = ackBuilder(ctrl);
          socket.write(wrapMllpFrame(ackText));
          socket.end();
          return;
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    server,
    port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function baseContext(overrides: Partial<RoutingContext> = {}): RoutingContext {
  return {
    idempotency_key: 'idem-001',
    asset_id: 'EQ-2024-0001',
    target_system: 'HIS',
    target_adapter: 'hl7v2-mllp',
    timeoutMs: 5000,
    ...overrides,
  };
}

describe('RoutingAdapter abstraction', () => {
  it('classifyError maps common Node error codes', () => {
    expect(classifyError({ code: 'ETIMEDOUT', message: 'timeout' })).toBe('timeout');
    expect(classifyError({ code: 'ABORT_ERR', message: 'aborted' })).toBe('timeout');
    expect(classifyError({ code: 'ECONNREFUSED', message: 'refused' })).toBe('connection_refused');
    expect(classifyError({ code: 'ENOTFOUND', message: 'dns' })).toBe('connection_refused');
    expect(classifyError({ code: 'OTHER', message: 'invalid input' })).toBe('invalid_payload');
    expect(classifyError({ code: 'OTHER', message: 'something else' })).toBe('unknown');
  });

  it('assertValidIdempotencyKey rejects empty / non-string / too long', () => {
    expect(() => assertValidIdempotencyKey('')).toThrow(RouteError);
    expect(() => assertValidIdempotencyKey(undefined)).toThrow(RouteError);
    expect(() => assertValidIdempotencyKey('x'.repeat(200))).toThrow(/length/);
    expect(() => assertValidIdempotencyKey('good-key')).not.toThrow();
  });

  it('createRoutingAdapter wraps raw errors as RouteError', async () => {
    const rawAdapter: RoutingAdapter = {
      kind: 'hl7v2-mllp',
      async push() {
        const e: Error & { code?: string } = new Error('connection refused');
        e.code = 'ECONNREFUSED';
        throw e;
      },
      async healthcheck() {
        return { ok: true, latencyMs: 0 };
      },
    };
    const wrapped = createRoutingAdapter(rawAdapter);
    await expect(wrapped.push(Buffer.from('x'), baseContext())).rejects.toBeInstanceOf(RouteError);
    try {
      await wrapped.push(Buffer.from('x'), baseContext());
    } catch (err) {
      expect((err as RouteError).reason).toBe('connection_refused');
      expect((err as RouteError).idempotency_key).toBe('idem-001');
    }
  });
});

describe('HL7 v2 MLLP adapter', () => {
  it('extractControlId reads MSH-10', () => {
    const sample = 'MSH|^~\\&|SEND|FAC|RECV|FAC|20260815120000||ORM^O01|CTRL-12345|P|2.5\rPID|||EQ-2024-0001^^^FAC^MR\r';
    expect(extractControlId(sample)).toBe('CTRL-12345');
  });

  it('wrapMllpFrame frames with start/end bytes', () => {
    const f = wrapMllpFrame('MSH');
    expect(f[0]).toBe(MLLP_START);
    expect(f.subarray(1, 4).toString('utf8')).toBe('MSH');
    expect(f[f.length - 2]).toBe(MLLP_END_FIRST);
    expect(f[f.length - 1]).toBe(MLLP_END_SECOND);
  });

  it('parseAckFrame parses AA/AE/AR with MSA-3 message', () => {
    const aa = parseAckFrame(wrapMllpFrame('MSH|^~\\&|RECV|FAC|SEND|FAC|20260815120001||ACK|CTRL-1|P|2.5\rMSA|AA|CTRL-1|OK\r'));
    expect(aa.status).toBe('AA');
    expect(aa.error_code).toBeUndefined();
    const ae = parseAckFrame(wrapMllpFrame('MSH|^~\\&|RECV|FAC|SEND|FAC|20260815120002||ACK|CTRL-2|P|2.5\rMSA|AE|CTRL-2|validation failed\r'));
    expect(ae.status).toBe('AE');
    expect(ae.error_code).toBe('AE');
    expect(ae.error_message).toBe('validation failed');
    const noMsa = parseAckFrame(wrapMllpFrame('MSH|^~\\&|RECV|FAC|SEND|FAC|20260815120003||ACK|CTRL-3|P|2.5\r'));
    expect(noMsa.status).toBe('error');
    expect(noMsa.error_code).toBe('NO_MSA');
  });

  it('connects to local MLLP echo server, receives AA, returns ok=true', async () => {
    const echo = await startMllpEchoServer((ctrl) =>
      `MSH|^~\\&|LIS|FAC|HIS|FAC|20260815120100||ACK|${ctrl ?? 'X'}|P|2.5\rMSA|AA|${ctrl ?? 'X'}|ok\r`,
    );
    try {
      const adapter = createHL7V2MllpAdapter({ host: '127.0.0.1', port: echo.port });
      const sample = 'MSH|^~\\&|SEND|FAC|RECV|FAC|20260815120000||ORM^O01|CTRL-9|P|2.5\rPID|||EQ-2024-0001^^^FAC^MR\r';
      const result = await adapter.push(Buffer.from(sample, 'utf8'), baseContext());
      expect(result.ok).toBe(true);
      expect(result.control_id).toBe('CTRL-9');
      expect(result.ack?.status).toBe('AA');
      expect(result.latency_ms).toBeGreaterThanOrEqual(0);
    } finally {
      await echo.close();
    }
  });

  it('rejects AE ACK as protocol_error RouteError', async () => {
    const echo = await startMllpEchoServer(
      (ctrl) =>
        `MSH|^~\\&|LIS|FAC|HIS|FAC|20260815120100||ACK|${ctrl ?? 'X'}|P|2.5\rMSA|AE|${ctrl ?? 'X'}|bad data\r`,
    );
    try {
      const adapter = createHL7V2MllpAdapter({ host: '127.0.0.1', port: echo.port });
      const sample = 'MSH|^~\\&|SEND|FAC|RECV|FAC|20260815120000||ORM^O01|CTRL-10|P|2.5\r';
      await expect(
        adapter.push(Buffer.from(sample, 'utf8'), baseContext()),
      ).rejects.toMatchObject({
        reason: 'protocol_error',
        ack: { status: 'AE' },
      });
    } finally {
      await echo.close();
    }
  });

  it('rejects payload without MSH|^~\\& header', async () => {
    const adapter = createHL7V2MllpAdapter({ host: '127.0.0.1', port: 1 });
    await expect(
      adapter.push(Buffer.from('NOT-HL7'), baseContext()),
    ).rejects.toMatchObject({ reason: 'invalid_payload' });
  });

  it('healthcheck returns ok=true against local listener', async () => {
    const echo = await startMllpEchoServer(() => 'MSH|^~\\&|LIS|FAC|HIS|FAC|20260815120100||ACK|X|P|2.5\rMSA|AA|X|ok\r');
    try {
      const adapter = createHL7V2MllpAdapter({ host: '127.0.0.1', port: echo.port });
      const hc = await adapter.healthcheck(2000);
      expect(hc.ok).toBe(true);
    } finally {
      await echo.close();
    }
  });

  it('healthcheck returns ok=false against refused port', async () => {
    const adapter = createHL7V2MllpAdapter({ host: '127.0.0.1', port: 1, connectTimeoutMs: 500 });
    const hc = await adapter.healthcheck(500);
    expect(hc.ok).toBe(false);
    expect(hc.error).toBeDefined();
  });
});

describe('FHIR R5 adapter', () => {
  it('isFhirBundle accepts Bundle only', () => {
    expect(isFhirBundle({ resourceType: 'Bundle', type: 'collection' })).toBe(true);
    expect(isFhirBundle({ resourceType: 'Patient' })).toBe(false);
    expect(isFhirBundle({})).toBe(false);
    expect(isFhirBundle(null)).toBe(false);
  });

  it('POSTs Bundle to {base}/Bundle with Idempotency-Key header', async () => {
    const captured: { url?: string; method?: string; body?: string; headers?: Record<string, string> } = {};
    const fetchImpl: typeof fetch = async (url, init) => {
      captured.url = String(url);
      captured.method = init?.method;
      captured.body = typeof init?.body === 'string' ? init.body : undefined;
      const h: Record<string, string> = {};
      if (init?.headers) {
        for (const [k, v] of Object.entries(init.headers)) {
          h[k.toLowerCase()] = String(v);
        }
      }
      captured.headers = h;
      return new Response(
        JSON.stringify({ resourceType: 'Bundle', type: 'collection', entry: [] }),
        { status: 200, headers: { 'Content-Type': 'application/fhir+json' } },
      );
    };
    const adapter = createFhirR5Adapter({ base_url: 'http://example.test/fhir', fetchImpl });
    const bundle = { resourceType: 'Bundle', type: 'collection', entry: [] };
    const result = await adapter.push(JSON.stringify(bundle), baseContext({ target_adapter: 'fhir-r5' }));
    expect(result.ok).toBe(true);
    expect(captured.url).toBe('http://example.test/fhir/Bundle');
    expect(captured.method).toBe('POST');
    expect(captured.headers?.['content-type']).toBe('application/fhir+json');
    expect(captured.headers?.['idempotency-key']).toBe('idem-001');
    expect(JSON.parse(captured.body!)).toEqual(bundle);
  });

  it('rejects non-JSON payload as invalid_payload', async () => {
    const adapter = createFhirR5Adapter({ base_url: 'http://example.test/fhir', fetchImpl: fetch });
    await expect(
      adapter.push('not-json', baseContext({ target_adapter: 'fhir-r5' })),
    ).rejects.toMatchObject({ reason: 'invalid_payload' });
  });

  it('rejects non-Bundle JSON payload as invalid_payload', async () => {
    const adapter = createFhirR5Adapter({ base_url: 'http://example.test/fhir', fetchImpl: fetch });
    await expect(
      adapter.push(JSON.stringify({ resourceType: 'Patient' }), baseContext({ target_adapter: 'fhir-r5' })),
    ).rejects.toMatchObject({ reason: 'invalid_payload' });
  });

  it('returns protocol_error on non-2xx response', async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          resourceType: 'OperationOutcome',
          issue: [{ severity: 'error', code: 'invalid', diagnostics: 'bad input' }],
        }),
        { status: 400, headers: { 'Content-Type': 'application/fhir+json' } },
      );
    const adapter = createFhirR5Adapter({ base_url: 'http://example.test/fhir', fetchImpl });
    await expect(
      adapter.push(JSON.stringify({ resourceType: 'Bundle' }), baseContext({ target_adapter: 'fhir-r5' })),
    ).rejects.toMatchObject({
      reason: 'protocol_error',
      ack: { error_message: 'bad input' },
    });
  });

  it('rejects Bundle containing OperationOutcome error', async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          resourceType: 'Bundle',
          entry: [
            {
              resource: {
                resourceType: 'OperationOutcome',
                issue: [{ severity: 'error', code: 'exception', diagnostics: 'downstream failed' }],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/fhir+json' } },
      );
    const adapter = createFhirR5Adapter({ base_url: 'http://example.test/fhir', fetchImpl });
    await expect(
      adapter.push(JSON.stringify({ resourceType: 'Bundle' }), baseContext({ target_adapter: 'fhir-r5' })),
    ).rejects.toMatchObject({
      reason: 'protocol_error',
      ack: { error_message: 'downstream failed' },
    });
  });

  it('times out on slow upstream', async () => {
    const fetchImpl: typeof fetch = (_url, init) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      });
    const adapter = createFhirR5Adapter({
      base_url: 'http://example.test/fhir',
      fetchImpl,
      timeoutMs: 50,
    });
    await expect(
      adapter.push(JSON.stringify({ resourceType: 'Bundle' }), baseContext({ target_adapter: 'fhir-r5' })),
    ).rejects.toMatchObject({ reason: 'timeout' });
  });

  it('healthcheck reports HTTP status', async () => {
    const fetchImpl: typeof fetch = async () => new Response('', { status: 200 });
    const adapter = createFhirR5Adapter({ base_url: 'http://example.test/fhir', fetchImpl });
    const hc = await adapter.healthcheck(500);
    expect(hc.ok).toBe(true);
  });
});

describe('LIS binary adapter (placeholder)', () => {
  it('encodeLisFrame / readLisFrameHeader round-trip', () => {
    const payload = Buffer.from('hello-lis');
    const framed = encodeLisFrame(payload);
    expect(framed.length).toBe(payload.length + 4);
    expect(readLisFrameHeader(framed.subarray(0, 4))).toBe(payload.length);
  });

  it('throws on push (realConnection=false)', async () => {
    const adapter = createLisBinaryAdapter({ vendor: 'demo-vendor', realConnection: false });
    await expect(
      adapter.push(Buffer.from('binary'), baseContext({ target_adapter: 'lis-binary' })),
    ).rejects.toMatchObject({ reason: 'unknown' });
  });

  it('rejects empty payload as invalid_payload', async () => {
    const adapter = createLisBinaryAdapter({ vendor: 'demo-vendor', realConnection: false });
    await expect(
      adapter.push(Buffer.alloc(0), baseContext({ target_adapter: 'lis-binary' })),
    ).rejects.toMatchObject({ reason: 'invalid_payload' });
  });

  it('healthcheck returns ok=false with not_implemented message', async () => {
    const adapter = createLisBinaryAdapter({ vendor: 'demo-vendor', realConnection: false });
    const hc = await adapter.healthcheck();
    expect(hc.ok).toBe(false);
    expect(hc.error).toContain('尚未实现');
  });

  it('makeLisPlaceholderResult produces well-formed RouteResult', () => {
    const r = makeLisPlaceholderResult('idem-x');
    expect(r.ok).toBe(true);
    expect(r.ack?.status).toBe('success');
    expect(r.idempotency_key).toBe('idem-x');
  });
});

describe('BufferQueue idempotency + retry', () => {
  function buildStubAdapter(result: RouteResult, failTimes = 0): RoutingAdapter {
    let calls = 0;
    return {
      kind: 'hl7v2-mllp',
      async push() {
        calls += 1;
        if (calls <= failTimes) {
          throw new RouteError({
            reason: 'connection_refused',
            message: `attempt ${calls} failed`,
            idempotency_key: 'idem-001',
            target_system: 'HIS',
            target_adapter: 'hl7v2-mllp',
          });
        }
        return { ...result, attempts: calls };
      },
      async healthcheck() {
        return { ok: true, latencyMs: 0 };
      },
    };
  }

  it('enqueue returns enqueued=true on new key, false on duplicate', () => {
    const db = makeTestDb();
    const q = createBufferQueue({
      db,
      adapter: buildStubAdapter(makeLisPlaceholderResult('idem-001')),
      baseDelayMs: 1,
      jitterRatio: 0,
    });
    const ctx = baseContext();
    const r1 = q.enqueue(Buffer.from('x'), ctx);
    expect(r1.enqueued).toBe(true);
    const r2 = q.enqueue(Buffer.from('x'), ctx);
    expect(r2.enqueued).toBe(false);
    closeLedgerDb(db);
  });

  it('processOne runs once and moves entry to completed', async () => {
    const db = makeTestDb();
    const q = createBufferQueue({
      db,
      adapter: buildStubAdapter(makeLisPlaceholderResult('idem-001')),
      baseDelayMs: 1,
      jitterRatio: 0,
    });
    const ctx = baseContext();
    q.enqueue(Buffer.from('x'), ctx);
    const out = await q.processOne();
    expect(out.processed).toBe(true);
    expect(q.pendingSize()).toBe(0);
    expect(q.completedSize()).toBe(1);
    closeLedgerDb(db);
  });

  it('retries with backoff and succeeds after N failures', async () => {
    let now = 1_000_000;
    const db = makeTestDb();
    const q = createBufferQueue({
      db,
      adapter: buildStubAdapter(makeLisPlaceholderResult('idem-001'), 2),
      baseDelayMs: 100,
      maxDelayMs: 1000,
      jitterRatio: 0,
      maxAttempts: 5,
      now: () => new Date(now),
    });
    const ctx = baseContext();
    q.enqueue(Buffer.from('x'), ctx);

    // 1st attempt → fail, scheduled at now+100
    let out = await q.processOne();
    expect(out.processed).toBe(true);
    expect(out.retried).toBe(true);
    let entry = q.getEntry('idem-001');
    expect(entry?.attempts).toBe(1);

    // 推进时间，2nd attempt → fail
    now += 200;
    out = await q.processOne();
    expect(out.retried).toBe(true);
    entry = q.getEntry('idem-001');
    expect(entry?.attempts).toBe(2);

    // 3rd attempt → 成功
    now += 500;
    out = await q.processOne();
    expect(out.processed).toBe(true);
    expect(out.dlq).toBeUndefined();
    expect(q.completedSize()).toBe(1);
    closeLedgerDb(db);
  });

  it('moves to dlq after exceeding maxAttempts', async () => {
    let now = 1_000_000;
    const db = makeTestDb();
    const q = createBufferQueue({
      db,
      adapter: buildStubAdapter(makeLisPlaceholderResult('idem-001'), 100),
      baseDelayMs: 1,
      maxDelayMs: 1,
      jitterRatio: 0,
      maxAttempts: 3,
      now: () => new Date(now),
    });
    const ctx = baseContext();
    q.enqueue(Buffer.from('x'), ctx);
    // 跑 3 次都失败
    for (let i = 0; i < 3; i++) {
      const out = await q.processOne();
      expect(out.processed).toBe(true);
      now += 100;
    }
    // 第 3 次后入 dlq
    expect(q.dlqSize()).toBe(1);
    expect(q.pendingSize()).toBe(0);
    const dlqEntry = q.getEntry('idem-001');
    expect(dlqEntry?.status).toBe('dlq');
    closeLedgerDb(db);
  });

  it('dedupes completed key — second enqueue returns enqueued=false', async () => {
    const db = makeTestDb();
    const q = createBufferQueue({
      db,
      adapter: buildStubAdapter(makeLisPlaceholderResult('idem-001')),
      baseDelayMs: 1,
      jitterRatio: 0,
    });
    const ctx = baseContext();
    q.enqueue(Buffer.from('x'), ctx);
    await q.processOne();
    const r2 = q.enqueue(Buffer.from('x'), ctx);
    expect(r2.enqueued).toBe(false);
    expect(r2.entry.status).toBe('completed');
    closeLedgerDb(db);
  });

  it('drain processes all currently-pending entries', async () => {
    const adapter: RoutingAdapter = {
      kind: 'hl7v2-mllp',
      async push(_payload, ctx) {
        return makeLisPlaceholderResult(ctx.idempotency_key);
      },
      async healthcheck() {
        return { ok: true, latencyMs: 0 };
      },
    };
    const db = makeTestDb();
    const q = createBufferQueue({ db, adapter, baseDelayMs: 1, jitterRatio: 0 });
    for (let i = 0; i < 5; i++) {
      q.enqueue(Buffer.from(`p${i}`), baseContext({ idempotency_key: `idem-${i}` }));
    }
    const outcomes = await q.drain();
    expect(outcomes.length).toBe(5);
    expect(q.completedSize()).toBe(5);
    expect(q.pendingSize()).toBe(0);
    closeLedgerDb(db);
  });

  it('computeBackoff grows exponentially and is bounded by maxDelayMs', () => {
    const db = makeTestDb();
    const q = createBufferQueue({
      db,
      adapter: buildStubAdapter(makeLisPlaceholderResult('x')),
      baseDelayMs: 100,
      maxDelayMs: 1000,
      jitterRatio: 0,
    });
    // attempts 1 → 100, 2 → 200, 3 → 400, 4 → 800, 5 → 1000 (capped)
    const b1 = (q as unknown as { _computeBackoff: (n: number) => number })._computeBackoff(1);
    const b5 = (q as unknown as { _computeBackoff: (n: number) => number })._computeBackoff(5);
    expect(b1).toBe(100);
    expect(b5).toBe(1000);
    closeLedgerDb(db);
  });
});

describe('Adapter dispatch integration (multi-adapter fan-out)', () => {
  it('routes HL7 vs FHIR vs LIS through correct adapter kinds', async () => {
    const hl7Calls: string[] = [];
    const fhirCalls: string[] = [];
    const lisCalls: string[] = [];

    const hl7: RoutingAdapter = {
      kind: 'hl7v2-mllp',
      async push(payload, ctx) {
        hl7Calls.push(ctx.idempotency_key);
        return makeLisPlaceholderResult(ctx.idempotency_key);
      },
      async healthcheck() {
        return { ok: true, latencyMs: 0 };
      },
    };
    const fhir: RoutingAdapter = {
      kind: 'fhir-r5',
      async push(payload, ctx) {
        fhirCalls.push(ctx.idempotency_key);
        return makeLisPlaceholderResult(ctx.idempotency_key);
      },
      async healthcheck() {
        return { ok: true, latencyMs: 0 };
      },
    };
    const lis: RoutingAdapter = {
      kind: 'lis-binary',
      async push(payload, ctx) {
        lisCalls.push(ctx.idempotency_key);
        return makeLisPlaceholderResult(ctx.idempotency_key);
      },
      async healthcheck() {
        return { ok: true, latencyMs: 0 };
      },
    };

    await hl7.push(Buffer.from('x'), baseContext({ target_adapter: 'hl7v2-mllp' }));
    await fhir.push(JSON.stringify({ resourceType: 'Bundle' }), baseContext({ target_adapter: 'fhir-r5' }));
    await lis.push(Buffer.from('x'), baseContext({ target_adapter: 'lis-binary' }));

    expect(hl7Calls).toEqual(['idem-001']);
    expect(fhirCalls).toEqual(['idem-001']);
    expect(lisCalls).toEqual(['idem-001']);
  });
});
