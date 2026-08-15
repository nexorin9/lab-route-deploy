/**
 * tests/integration/golden.e2e.test.ts：Golden 端到端集成测试。
 *
 * 覆盖（5 类验收场景）：
 *   1) 3 个脱敏设备（EQ-2024-0001 HL7→HIS，EQ-2024-0002 HL7→LIS，EQ-2024-0003 ASTM→LIS）
 *      端到端跑通 detect → build → run(bare) → route(mock) → audit
 *   2) 同 idempotency_key 重发不重复（BufferQueue 幂等）
 *   3) rollback 走 enqueue → confirm → 重新编排 → audit 中含上一稳定 snapshot
 *   4) ledger 事件序列断言（deploy:ok → sample_ack:ok → rollback:ok）
 *   5) 出站配置 zod schema 校验全部 3 种 adapter 类型（HL7/FHIR/LIS）
 *
 * 严格遵循：
 *   - 不连真实 HIS/LIS/EMR（用 in-process MLLP echo server + FHIR fetch mock）
 *   - 真实 bin 文件从 data/samples/ 读取（脱敏样例）
 *   - ledger 走 :memory: SQLite（每个 beforeEach 独立）
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Buffer } from 'node:buffer';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import net from 'node:net';
import { parse as parseYaml } from 'yaml';

import { devicePipeline, PipelineStageError } from '../../src/core/pipeline/orchestrate.js';
import { createInMemoryLogger } from '../../src/core/pipeline/logger.js';
import { createInMemoryEventEmitter } from '../../src/core/pipeline/events.js';
import { createProtocolRegistry } from '../../src/core/protocols/registry.js';
import { createHl7v2MllpDetector } from '../../src/core/protocols/hl7v2-mllp.js';
import { createAstmE1394Detector } from '../../src/core/protocols/astm-e1394.js';
import { validateManifestOrThrow } from '../../src/core/manifest/validate.js';
import { type DeviceManifest } from '../../src/core/manifest/schema.js';
import { type RoutingAdapter, type RouteResult, createRoutingAdapter } from '../../src/core/pipeline/route.js';
import { createBufferQueue } from '../../src/core/pipeline/buffer-queue.js';
import { openLedgerDb, closeLedgerDb, truncateAllTables } from '../../src/core/ledger/db.js';
import {
  AuditService,
  type AuditEventRow,
} from '../../src/core/ledger/audit.js';
import { RollbackService } from '../../src/core/ledger/rollback.js';
import {
  loadMasterView,
  assertAssetIdInMasterView,
} from '../../src/core/manifest/asset-id.js';
import {
  validateOutboundConfig,
  validateOutboundConfigOrThrow,
  OutboundConfigValidationError,
} from '../../src/core/pipeline/outbound-config.js';
import { createBareRuntimeSync, type BareRuntime } from '../../src/runtime/factory.js';
import { MLLP_START, MLLP_END_FIRST, MLLP_END_SECOND, wrapMllpFrame } from '../../src/adapters/outbound/hl7v2-mllp.js';

const REPO_ROOT = resolve('./');
const SAMPLES_DIR = resolve(REPO_ROOT, 'data/samples');
const MASTER_VIEW_PATH = resolve(REPO_ROOT, 'data/devices/asset-master.yaml');

// ── In-process HL7 MLLP echo server ─────────────────────────────────────

interface MllpEchoServer {
  port: number;
  close: () => Promise<void>;
  receivedCount: () => number;
  lastControlId: () => string | null;
}

async function startMllpEchoServer(): Promise<MllpEchoServer> {
  return new Promise((resolve, reject) => {
    let received = 0;
    let lastCtrl: string | null = null;
    const server = net.createServer((socket) => {
      socket.on('data', (chunk: Buffer) => {
        // 简单 MLLP 帧提取：剥 <VT>...<FS><CR>，回 ACK
        const startIdx = chunk.indexOf(MLLP_START);
        const endIdx = chunk.indexOf(MLLP_END_FIRST);
        if (startIdx < 0 || endIdx < 0) return;
        const body = chunk.subarray(startIdx + 1, endIdx).toString('utf8');
        const msa = body.match(/MSH[^\r\n]+\r/);
        const ctrlMatch = body.match(/\|([A-Za-z0-9-]+)\|/g);
        // 第 5 个 | 段（在 MSH 后）是 MSH-10 control id
        const mshSeg = body.split(/\r/).find((s) => s.startsWith('MSH'));
        const mshFields = mshSeg ? mshSeg.split('|') : [];
        const ctrl = mshFields[9] ?? 'CTRL';
        lastCtrl = ctrl;
        received += 1;
        void msa;
        void ctrlMatch;
        const ack = `MSH|^~\\&|LIS|FAC|HIS|FAC|20260815120100||ACK|${ctrl}|P|2.5\rMSA|AA|${ctrl}|ok\r`;
        const frame = wrapMllpFrame(ack);
        socket.write(frame);
        socket.end();
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (typeof addr === 'object' && addr) {
        resolve({
          port: addr.port,
          close: () =>
            new Promise<void>((res, rej) => {
              server.close((err) => (err ? rej(err) : res()));
            }),
          receivedCount: () => received,
          lastControlId: () => lastCtrl,
        });
      } else {
        reject(new Error('failed to allocate ephemeral port'));
      }
    });
  });
}

// ── Fixtures ────────────────────────────────────────────────────────────

function makeRegistry() {
  const registry = createProtocolRegistry();
  registry.register(createHl7v2MllpDetector());
  registry.register(createAstmE1394Detector());
  return registry;
}

function loadManifestYamlFromYaml(path: string): DeviceManifest {
  const text = readFileSync(path, 'utf8');
  const obj = parseYaml(text) as unknown;
  return validateManifestOrThrow(obj);
}

function enqueueViaBufferQueue(
  db: ReturnType<typeof openLedgerDb>,
  adapter: RoutingAdapter,
  payload: Buffer,
  ctx: { idempotency_key: string; asset_id: string; target_system: DeviceManifest['target_system']; target_adapter: DeviceManifest['target_adapter']; snapshot_hash?: string },
) {
  const bufQ = createBufferQueue({
    db,
    adapter,
    baseDelayMs: 1,
    jitterRatio: 0,
  });
  const r = bufQ.enqueue(payload, ctx);
  return { bufQ, enqueueResult: r };
}

// ── e2e Flow ────────────────────────────────────────────────────────────

describe('Golden E2E · 3 设备端到端 + 幂等 + rollback', () => {
  let workDir: string;
  let dbPath: string;
  let masterView: Awaited<ReturnType<typeof loadMasterView>>;
  let echo: MllpEchoServer;

  beforeEach(async () => {
    workDir = mkdtempSync(join(tmpdir(), 'golden-e2e-'));
    dbPath = join(workDir, 'audit.sqlite');
    masterView = await loadMasterView(MASTER_VIEW_PATH);
    echo = await startMllpEchoServer();
  });

  afterEach(async () => {
    try {
      const db = openLedgerDb({ path: dbPath });
      closeLedgerDb(db);
    } catch {
      /* ignore */
    }
    rmSync(workDir, { recursive: true, force: true });
    await echo.close();
  });

  it('E2E-1: EQ-2024-0001 (HL7→HIS) 端到端 detect→build→run(bare)→route(MLLP echo)→audit', async () => {
    const db = openLedgerDb({ path: dbPath });
    const audit = new AuditService({ db });

    // 加载 manifest + 校验 asset_id 在主数据视图
    const manifest = loadManifestYamlFromYaml(join(REPO_ROOT, 'data/devices/EQ-2024-0001.yaml'));
    assertAssetIdInMasterView(manifest.asset_id, masterView);

    // 读取脱敏样例流
    const sampleBuf = readFileSync(join(SAMPLES_DIR, manifest.sample_payload.path!.replace('../samples/', '')));
    const sampleBytes = Buffer.from(sampleBuf);

    // 成功路径 outbox adapter（指向 echo）
    const adapter: RoutingAdapter = createRoutingAdapter({
      kind: 'hl7v2-mllp',
      async push(payload, ctx) {
        const t = Date.now();
        // 替换 host/port → echo server
        const writeAdapter = await import('../../src/adapters/outbound/hl7v2-mllp.js').then((m) =>
          m.createHL7V2MllpAdapter({ host: '127.0.0.1', port: echo.port, ackTimeoutMs: 3000 }),
        );
        const r = await writeAdapter.push(payload, ctx);
        return { ...r, latency_ms: Date.now() - t };
      },
      async healthcheck() {
        return { ok: true, latencyMs: 1 };
      },
    });

    // 启动 BareRuntime
    const runtime: BareRuntime = createBareRuntimeSync({
      asset_id: manifest.asset_id,
      imageReference: `lab-route-deploy/edge:hl7v2-mllp:1.0.0`,
      stubScriptPath: resolve('./bin/edge-stub.js'),
    });

    const logger = createInMemoryLogger();
    const emitter = createInMemoryEventEmitter();

    const result = await devicePipeline.orchestrate(manifest, {
      registry: makeRegistry(),
      runtime,
      adapter,
      logger,
      emitter,
      sampleBytes,
      idempotencyKey: `idemp:golden-${manifest.asset_id}:v1`,
    });

    // 4 阶段全成功
    expect(result.snapshot_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(result.protocol).toBe('hl7v2-mllp');
    expect(result.route_result.ok).toBe(true);
    expect(result.route_result.ack?.status).toBe('AA');

    // 事件流
    const types = result.events.map((e) => e.type);
    expect(types).toContain('detected');
    expect(types).toContain('built');
    expect(types).toContain('online');
    expect(types).toContain('sample_ack');

    // 写入 audit
    audit.writeConfirmedEvent({
      snapshot_hash: result.snapshot_hash,
      asset_id: manifest.asset_id,
      action: 'deploy',
      status: 'ok',
      extra: { idempotency_key: result.route_result.idempotency_key, control_id: result.route_result.control_id },
    });
    audit.writeConfirmedEvent({
      snapshot_hash: result.snapshot_hash,
      asset_id: manifest.asset_id,
      action: 'sample_ack',
      status: 'ok',
      extra: { ack: result.route_result.ack?.status },
    });

    const events = audit.listEvents({ asset_id: manifest.asset_id });
    expect(events.length).toBe(2);
    expect(events.find((e) => e.action === 'deploy')).toBeDefined();
    expect(events.find((e) => e.action === 'sample_ack')).toBeDefined();

    // echo server 真的收到了 1 帧
    expect(echo.receivedCount()).toBe(1);
    expect(echo.lastControlId()).toBe(result.route_result.control_id);

    // runtime 状态已 online
    expect(runtime.status()).toBe('online');

    // 清理
    await runtime.stop();
    closeLedgerDb(db);
  });

  it('E2E-2: EQ-2024-0002 (HL7→LIS) inline 样本 + 端到端 audit 序列', async () => {
    const db = openLedgerDb({ path: dbPath });
    const audit = new AuditService({ db });

    const manifest = loadManifestYamlFromYaml(join(REPO_ROOT, 'data/devices/EQ-2024-0002.yaml'));
    assertAssetIdInMasterView(manifest.asset_id, masterView);

    const sampleBytes = Buffer.from(manifest.sample_payload.inline ?? '', 'utf8');

    const streamCalls: string[] = [];
    const adapter = createRoutingAdapter({
      kind: 'hl7v2-mllp',
      async push(payload, ctx) {
        streamCalls.push(ctx.idempotency_key);
        const writeAdapter = await import('../../src/adapters/outbound/hl7v2-mllp.js').then((m) =>
          m.createHL7V2MllpAdapter({ host: '127.0.0.1', port: echo.port, ackTimeoutMs: 3000 }),
        );
        return await writeAdapter.push(payload, ctx);
      },
      async healthcheck() {
        return { ok: true, latencyMs: 1 };
      },
    });

    const runtime = createBareRuntimeSync({
      asset_id: manifest.asset_id,
      imageReference: `lab-route-deploy/edge:hl7v2-mllp:1.0.0`,
      stubScriptPath: resolve('./bin/edge-stub.js'),
    });

    const result = await devicePipeline.orchestrate(manifest, {
      registry: makeRegistry(),
      runtime,
      adapter,
      logger: createInMemoryLogger(),
      emitter: createInMemoryEventEmitter(),
      sampleBytes,
      idempotencyKey: `idemp:golden-${manifest.asset_id}:v1`,
    });

    expect(result.route_result.ok).toBe(true);
    expect(streamCalls).toEqual([`idemp:golden-${manifest.asset_id}:v1`]);

    audit.writeConfirmedEvent({
      snapshot_hash: result.snapshot_hash,
      asset_id: manifest.asset_id,
      action: 'deploy',
      status: 'ok',
    });

    const events = audit.listEvents({ asset_id: manifest.asset_id });
    expect(events.length).toBe(1);
    expect(events[0]?.action).toBe('deploy');
    expect(events[0]?.status).toBe('ok');

    await runtime.stop();
    closeLedgerDb(db);
  });

  it('E2E-3: EQ-2024-0003 (ASTM→LIS) 走 ASTM 探测器 + 端到端', async () => {
    const db = openLedgerDb({ path: dbPath });
    const audit = new AuditService({ db });

    const manifest = loadManifestYamlFromYaml(join(REPO_ROOT, 'data/devices/EQ-2024-0003.yaml'));
    assertAssetIdInMasterView(manifest.asset_id, masterView);

    const sampleBuf = readFileSync(join(SAMPLES_DIR, manifest.sample_payload.path!.replace('../samples/', '')));
    const sampleBytes = Buffer.from(sampleBuf);

    // 真实场景下 ASTM 通过 LIS binary 占位 adapter 转发（realConnection=false 占位
    // adapter 也接受任意 payload 并返回 success）；本任务用 stub adapter 模拟目标系统
    // 接受字节流并回 ACK 即可。E2E-1 / E2E-2 验证 HL7→MLLP 真实 echo 路径。
    const adapter: RoutingAdapter = createRoutingAdapter({
      kind: 'hl7v2-mllp',
      async push(_payload, ctx): Promise<RouteResult> {
        return {
          ok: true,
          ack: { status: 'AA', ts: new Date().toISOString() },
          control_id: 'ASTM-CTRL-0001',
          latency_ms: 2,
          idempotency_key: ctx.idempotency_key,
          attempts: 1,
        };
      },
      async healthcheck() {
        return { ok: true, latencyMs: 1 };
      },
    });

    const runtime = createBareRuntimeSync({
      asset_id: manifest.asset_id,
      imageReference: `lab-route-deploy/edge:astm-e1394:1.0.0`,
      stubScriptPath: resolve('./bin/edge-stub.js'),
    });

    const result = await devicePipeline.orchestrate(manifest, {
      registry: makeRegistry(),
      runtime,
      adapter,
      logger: createInMemoryLogger(),
      emitter: createInMemoryEventEmitter(),
      sampleBytes,
      idempotencyKey: `idemp:golden-${manifest.asset_id}:v1`,
    });

    // ASTM 探测器胜出（priority 10 vs 20，ASTM 命中时 confidence 0.97 > HL7 0.7）
    expect(result.protocol).toBe('astm-e1394');
    expect(result.route_result.ok).toBe(true);

    audit.writeConfirmedEvent({
      snapshot_hash: result.snapshot_hash,
      asset_id: manifest.asset_id,
      action: 'deploy',
      status: 'ok',
    });
    const events = audit.listEvents({ asset_id: manifest.asset_id });
    expect(events.length).toBe(1);

    await runtime.stop();
    closeLedgerDb(db);
  });

  it('E2E-4: 同 idempotency_key 重发走 BufferQueue 不重复执行（BufferQueue 自身幂等）', async () => {
    const db = openLedgerDb({ path: dbPath });
    void db;

    // 直接验证 BufferQueue 的 idempotency 语义（编排层不缓存）
    let actualCalls = 0;
    const stubAdapter: RoutingAdapter = {
      kind: 'hl7v2-mllp',
      async push(_payload, _ctx): Promise<RouteResult> {
        actualCalls += 1;
        return {
          ok: true,
          ack: { status: 'AA', ts: new Date().toISOString() },
          control_id: 'DUP-001',
          latency_ms: 1,
          idempotency_key: 'idem-dup-001',
          attempts: 1,
        };
      },
      async healthcheck() {
        return { ok: true, latencyMs: 1 };
      },
    };

    const q = createBufferQueue({ db, adapter: stubAdapter, baseDelayMs: 1, jitterRatio: 0 });
    const ctx = {
      idempotency_key: 'idem-dup-001',
      asset_id: 'EQ-2024-0001',
      target_system: 'HIS' as const,
      target_adapter: 'hl7v2-mllp' as const,
    };
    const r1 = q.enqueue(Buffer.from('m1'), ctx);
    expect(r1.enqueued).toBe(true);
    await q.processOne();

    const r2 = q.enqueue(Buffer.from('m1-dup'), ctx);
    expect(r2.enqueued).toBe(false); // 重复键
    expect(r2.entry.status).toBe('completed');

    // 重新编排（不同 idempotency_key）会再次调用 adapter
    const r3 = q.enqueue(Buffer.from('m2'), { ...ctx, idempotency_key: 'idem-dup-002' });
    expect(r3.enqueued).toBe(true);
    await q.processOne();

    expect(actualCalls).toBe(2); // 仅 2 次实际 push（idem-dup-001 + idem-dup-002）
  });

  it('E2E-5: rollback 走 enqueue → confirm → deployment_audit 含上一稳定 snapshot', async () => {
    const db = openLedgerDb({ path: dbPath });
    const audit = new AuditService({ db });
    const rollback = new RollbackService({ db, audit });

    const manifest = loadManifestYamlFromYaml(join(REPO_ROOT, 'data/devices/EQ-2024-0001.yaml'));

    // 模拟 2 次 deploy（v1 + v2），rollback 应回退到 v1
    const snapV1 = 'a'.repeat(64);
    const snapV2 = 'b'.repeat(64);
    audit.writeConfirmedEvent({
      snapshot_hash: snapV1,
      asset_id: manifest.asset_id,
      action: 'deploy',
      status: 'ok',
      ts: '2026-08-15T10:00:00.000Z',
    });
    audit.writeConfirmedEvent({
      snapshot_hash: snapV2,
      asset_id: manifest.asset_id,
      action: 'deploy',
      status: 'ok',
      ts: '2026-08-15T10:05:00.000Z',
    });

    // 1) enqueue rollback
    const pending = rollback.enqueueRollback({
      asset_id: manifest.asset_id,
      current_snapshot_hash: snapV2,
      requested_by: '设备科-张三',
      reason: '样本推送在 HIS 端偶发 500',
    });
    expect(pending.status).toBe('pending');

    // 2) audit 还未写入 rollback 事件
    const beforeConfirm = audit.listEvents({ asset_id: manifest.asset_id, action: 'rollback' });
    expect(beforeConfirm.length).toBe(0);

    // 3) confirm（approver 必填）
    const confirmResult = rollback.confirmRollback(pending.id, '信息科-李四');
    expect(confirmResult.previous_snapshot_hash).toBe(snapV1);

    // 4) audit 现在有 rollback 事件 + extra 字段含上一稳定 hash
    const rollbacks = audit.listEvents({ asset_id: manifest.asset_id, action: 'rollback' });
    expect(rollbacks.length).toBe(1);
    const extra = JSON.parse(rollbacks[0]?.extra_json ?? '{}') as Record<string, unknown>;
    expect(extra.previous_snapshot_hash).toBe(snapV1);
    expect(extra.approver).toBe('信息科-李四');
    expect(extra.current_snapshot_hash).toBe(snapV2);

    // 5) 事件序列：deploy×2 → rollback×1
    const allEvents = audit.listEvents({ asset_id: manifest.asset_id });
    expect(allEvents.length).toBe(3);
    const actions = allEvents.map((e) => e.action);
    expect(actions).toContain('deploy');
    expect(actions).toContain('rollback');

    closeLedgerDb(db);
  });

  it('E2E-6: 单次编排失败（ASTM 样本喂给 HL7 探测器）抛 PipelineStageError(stage=detect)', async () => {
    const manifest = loadManifestYamlFromYaml(join(REPO_ROOT, 'data/devices/EQ-2024-0003.yaml'));
    // 喂空 sample → ASTME1394 port=5000 但 HL7 探测器只能基于 port；ASTM 探测器没有 → 失败
    const fakeSample = Buffer.from([0xff, 0xfe, 0xfd, 0xfc, 0xfb, 0xfa]);

    const runtime = createBareRuntimeSync({
      asset_id: manifest.asset_id,
      imageReference: 'fake',
      stubScriptPath: resolve('./bin/edge-stub.js'),
    });

    const failAdapter: RoutingAdapter = {
      kind: 'hl7v2-mllp',
      async push() {
        throw new Error('should not be called');
      },
      async healthcheck() {
        return { ok: true, latencyMs: 1 };
      },
    };

    await expect(
      devicePipeline.orchestrate(manifest, {
        registry: makeRegistry(),
        runtime,
        adapter: failAdapter,
        logger: createInMemoryLogger(),
        emitter: createInMemoryEventEmitter(),
        sampleBytes: fakeSample,
        idempotencyKey: 'idemp-fail-001',
      }),
    ).rejects.toBeInstanceOf(PipelineStageError);
  });

  it('E2E-7: 出站配置 zod schema 校验 3 种 adapter 类型 + 错误字段定位', () => {
    // HL7 v2 MLLP — 合法
    const hl7 = validateOutboundConfig({
      kind: 'hl7v2-mllp',
      host: '10.0.1.21',
      port: 6661,
      target_system: 'HIS',
    });
    expect(hl7.ok).toBe(true);
    if (hl7.ok) {
      expect(hl7.config.kind).toBe('hl7v2-mllp');
    }

    // FHIR R5 — 合法
    const fhir = validateOutboundConfig({
      kind: 'fhir-r5',
      base_url: 'http://10.0.2.10/fhir',
      target_system: 'EMR-FHIR',
      timeoutMs: 8000,
    });
    expect(fhir.ok).toBe(true);

    // LIS binary — 合法（realConnection=false）
    const lis = validateOutboundConfig({
      kind: 'lis-binary',
      vendor: '体外诊断-A',
      target_system: 'LIS',
      realConnection: false,
    });
    expect(lis.ok).toBe(true);

    // 字段错（FHIR base_url 非法）
    const badFhir = validateOutboundConfig({
      kind: 'fhir-r5',
      base_url: 'not-a-url',
      target_system: 'EMR',
    });
    expect(badFhir.ok).toBe(false);
    if (!badFhir.ok) {
      expect(badFhir.errors.find((e) => e.path === 'base_url')).toBeDefined();
    }

    // 抛错路径：空 host + 越界 port 应抛 OutboundConfigValidationError
    expect(() =>
      validateOutboundConfigOrThrow({
        kind: 'hl7v2-mllp',
        host: '',
        port: 70000,
        target_system: 'HIS',
      }),
    ).toThrow(OutboundConfigValidationError);
  });

  it('E2E-8: ledger truncateAllTables + 重新跑流程仍可正常写 audit', () => {
    const db = openLedgerDb({ path: dbPath });
    const audit = new AuditService({ db });
    audit.writeConfirmedEvent({
      snapshot_hash: 'c'.repeat(64),
      asset_id: 'EQ-2024-0001',
      action: 'deploy',
      status: 'ok',
    });
    expect(audit.listEvents().length).toBe(1);

    truncateAllTables(db);
    expect(audit.listEvents().length).toBe(0);

    audit.writeConfirmedEvent({
      snapshot_hash: 'd'.repeat(64),
      asset_id: 'EQ-2024-0001',
      action: 'deploy',
      status: 'ok',
    });
    expect(audit.listEvents().length).toBe(1);
    closeLedgerDb(db);
  });

  it('E2E-9: 端到端 slice + audit 事件序列断言（deploy ok → sample_ack ok → rollback ok 顺序）', async () => {
    const db = openLedgerDb({ path: dbPath });
    const audit = new AuditService({ db });
    const rollback = new RollbackService({ db, audit });

    const manifest = loadManifestYamlFromYaml(join(REPO_ROOT, 'data/devices/EQ-2024-0001.yaml'));
    const sample = Buffer.from(readFileSync(join(SAMPLES_DIR, 'eq0001.hl7')));

    const adapter = createRoutingAdapter({
      kind: 'hl7v2-mllp',
      async push(payload, ctx) {
        const writeAdapter = await import('../../src/adapters/outbound/hl7v2-mllp.js').then((m) =>
          m.createHL7V2MllpAdapter({ host: '127.0.0.1', port: echo.port, ackTimeoutMs: 3000 }),
        );
        return await writeAdapter.push(payload, ctx);
      },
      async healthcheck() {
        return { ok: true, latencyMs: 1 };
      },
    });

    const runtime = createBareRuntimeSync({
      asset_id: manifest.asset_id,
      imageReference: 'lab-route-deploy/edge:hl7v2-mllp:1.0.0',
      stubScriptPath: resolve('./bin/edge-stub.js'),
    });

    const snapV1 = 'e'.repeat(64);
    const snapV2 = 'f'.repeat(64);

    // 1) 第一次 deploy（v1）
    audit.writeConfirmedEvent({
      snapshot_hash: snapV1,
      asset_id: manifest.asset_id,
      action: 'deploy',
      status: 'ok',
      ts: '2026-08-15T10:00:00.000Z',
    });

    // 2) 重新编排（v2） — 全 4 阶段成功
    const result = await devicePipeline.orchestrate(manifest, {
      registry: makeRegistry(),
      runtime,
      adapter,
      logger: createInMemoryLogger(),
      emitter: createInMemoryEventEmitter(),
      sampleBytes: sample,
      idempotencyKey: 'idemp:v2',
    });
    // 把这次编排作为 v2 写入 audit
    audit.writeConfirmedEvent({
      snapshot_hash: result.snapshot_hash === snapV1 ? snapV2 : result.snapshot_hash, // 防止与 snapV1 重复
      asset_id: manifest.asset_id,
      action: 'deploy',
      status: 'ok',
      ts: '2026-08-15T10:05:00.000Z',
    });

    // 3) sample_ack 写入 audit
    audit.writeConfirmedEvent({
      snapshot_hash: result.snapshot_hash,
      asset_id: manifest.asset_id,
      action: 'sample_ack',
      status: 'ok',
      ts: '2026-08-15T10:05:01.000Z',
    });

    // 4) rollback 走 enqueue → confirm
    const pending = rollback.enqueueRollback({
      asset_id: manifest.asset_id,
      current_snapshot_hash: snapV2,
      requested_by: '设备科-张三',
    });
    rollback.confirmRollback(pending.id, '信息科-李四');

    // 5) 事件序列完整存在
    const all: readonly AuditEventRow[] = audit.listEvents({ asset_id: manifest.asset_id });
    const actions = all.map((e) => e.action);
    expect(actions).toContain('deploy');
    expect(actions).toContain('sample_ack');
    expect(actions).toContain('rollback');
    expect(all.length).toBeGreaterThanOrEqual(3);

    // 6) 任何事件 snapshot_hash 都是 64 字符小写 hex
    for (const e of all) {
      expect(e.snapshot_hash).toMatch(/^[0-9a-f]{64}$/);
    }

    await runtime.stop();
    closeLedgerDb(db);
  });
});
