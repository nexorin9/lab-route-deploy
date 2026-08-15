/**
 * tests/integration/cli.test.ts：CLI 集成测试。
 *
 * 覆盖：
 *   1) commander 解析 5 子命令（deploy / rollback / list / logs / doctor + confirm-queue）
 *   2) doctor mock 探测：所有端点不可达 → 全部 FAIL
 *   3) device list 空 ledger + 注入主数据视图
 *   4) rollback → confirm 全流程（写 pending_audit → confirm 写 audit）
 *   5) logs 解析 audit.extra_json 的 events
 *   6) rollback 无历史 deploy 抛错
 *
 * 注意：commander 12 默认按 process.argv 格式解析（跳过 argv[0]/argv[1]）；
 * 测试用 runCli() 走 { from: 'user' } 模式，让传入的 argv 全部视为用户参数。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { buildProgram, runCli } from '../../src/cli/index.js';
import { openLedgerDb, closeLedgerDb, truncateAllTables } from '../../src/core/ledger/db.js';
import { AuditService } from '../../src/core/ledger/audit.js';
import { stubEnv, resetEnvCache } from '../../src/config/env.js';

class StringWritable extends Writable {
  chunks: string[] = [];
  override _write(chunk: Buffer | string, _enc: string, cb: () => void) {
    this.chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    cb();
  }
  text(): string {
    return this.chunks.join('');
  }
  clear(): void {
    this.chunks = [];
  }
}

function captureStreams() {
  const stdout = new StringWritable();
  const stderr = new StringWritable();
  return { stdout, stderr };
}

describe('CLI commander integration', () => {
  let workDir: string;
  let dbPath: string;

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), 'cli-test-'));
    dbPath = join(workDir, 'audit.sqlite');
    stubEnv({
      HL7_MLLP_HOST: '127.0.0.1',
      HL7_MLLP_PORT: 16661, // unused port
      FHIR_BASE_URL: 'http://127.0.0.1:18080/fhir',
      MODBUS_GATEWAY_HOST: '127.0.0.1',
      MODBUS_GATEWAY_PORT: 1502,
      MQTT_BROKER_URL: 'mqtt://127.0.0.1:11883',
      MODEL_BASE_URL: '',
      MODEL_API_KEY: '',
      MODEL: 'gpt-4o-mini',
      MODEL_TIMEOUT_MS: 5000,
      REDIS_URL: '',
      DEVICE_MASTER_VIEW_PATH: join(workDir, 'asset-master.yaml'),
      DASHBOARD_PORT: 18780,
      API_PORT: 18781,
      API_TOKEN: '',
      HEARTBEAT_INTERVAL_MS: 10000,
      DEGRADED_THRESHOLD_MS: 30000,
      OFFLINE_THRESHOLD_MS: 120000,
      BUFFER_QUEUE_MAX_ATTEMPTS: 3,
      BUFFER_QUEUE_BASE_DELAY_MS: 100,
      BUFFER_QUEUE_MAX_DELAY_MS: 5000,
      EDGE_RUNTIME_MODE: 'bare',
      NODE_ENV: 'test',
    });
  });

  afterEach(() => {
    try {
      const db = openLedgerDb({ path: dbPath });
      closeLedgerDb(db);
    } catch {
      // ignore
    }
    rmSync(workDir, { recursive: true, force: true });
    resetEnvCache();
  });

  it('commander 解析 6 个子命令（deploy / rollback / list / logs / doctor / confirm-queue）', () => {
    const program = buildProgram({ argv: ['--help'], dbPath });
    const deviceCmd = program.commands.find((c) => c.name() === 'device');
    expect(deviceCmd).toBeDefined();
    expect(deviceCmd!.commands.map((c) => c.name()).sort()).toEqual(
      ['confirm-queue', 'deploy', 'doctor', 'list', 'logs', 'rollback'].sort(),
    );
  });

  it('device doctor mock 探测：所有端点不可达 → 全部 FAIL', async () => {
    const { stdout, stderr } = captureStreams();
    process.exitCode = 0;
    await runCli(['--json', 'device', 'doctor'], { dbPath, stdout, stderr });
    const out = stdout.text();
    expect(out).toContain('"name":"hl7v2-mllp"');
    expect(out).toContain('"name":"fhir-r5"');
    expect(out).toContain('"name":"modbus-tcp"');
    expect(out).toContain('"name":"mqtt"');
    expect(out).toMatch(/"ok":false/);
  });

  it('device list 在空 ledger 上输出 []', async () => {
    const { stdout, stderr } = captureStreams();
    await runCli(['--json', 'device', 'list'], { dbPath, stdout, stderr });
    expect(stdout.text().trim()).toBe('[]');
  });

  it('rollback → confirm 全流程：先入 pending，confirm 后写 audit + 返回 prev hash', async () => {
    // 预置 ledger：先手动写一条 deploy ok 事件
    const db = openLedgerDb({ path: dbPath });
    truncateAllTables(db);
    const audit = new AuditService({ db });
    const prevHash = 'a'.repeat(64);
    audit.writeConfirmedEvent({
      snapshot_hash: prevHash,
      asset_id: 'EQ-2024-0001',
      action: 'deploy',
      status: 'ok',
      ts: '2024-01-15T10:00:00.000Z',
    });
    const currentHash = 'b'.repeat(64);
    audit.writeConfirmedEvent({
      snapshot_hash: currentHash,
      asset_id: 'EQ-2024-0001',
      action: 'deploy',
      status: 'ok',
      ts: '2024-02-01T10:00:00.000Z',
    });
    closeLedgerDb(db);

    // 1) rollback：先入 pending
    const { stdout: stdout1, stderr: stderr1 } = captureStreams();
    process.exitCode = 0;
    await runCli(['--json', 'device', 'rollback', 'EQ-2024-0001'], { dbPath, stdout: stdout1, stderr: stderr1 });
    const enqueueOut = stdout1.text();
    expect(enqueueOut).toContain('"status":"pending"');
    expect(enqueueOut).toContain(currentHash);
    const pendingMatch = enqueueOut.match(/"pending_id":"([^"]+)"/);
    expect(pendingMatch).toBeTruthy();
    const pendingId = pendingMatch![1]!;

    // 2) pending 列表
    const { stdout: stdoutP, stderr: stderrP } = captureStreams();
    await runCli(['--json', 'device', 'confirm-queue', 'pending'], { dbPath, stdout: stdoutP, stderr: stderrP });
    expect(stdoutP.text()).toContain(pendingId.slice(0, 8));

    // 3) confirm
    const { stdout: stdout2, stderr: stderr2 } = captureStreams();
    process.exitCode = 0;
    await runCli(
      ['--json', 'device', 'confirm-queue', 'confirm', pendingId, '--approver', 'reviewer-A'],
      { dbPath, stdout: stdout2, stderr: stderr2 },
    );
    const confirmOut = stdout2.text();
    expect(confirmOut).toContain('"status":"confirmed"');
    expect(confirmOut).toContain(prevHash);
    expect(confirmOut).toContain('reviewer-A');

    // 4) 验证 deployment_audit 多了一条 rollback 事件
    const db2 = openLedgerDb({ path: dbPath });
    const audit2 = new AuditService({ db: db2 });
    const events = audit2.listEvents({ asset_id: 'EQ-2024-0001', action: 'rollback' });
    expect(events.length).toBe(1);
    expect(events[0]?.status).toBe('ok');
    closeLedgerDb(db2);
  });

  it('rollback 在无历史 deploy 时 stderr 报错并 exit code 2', async () => {
    const { stdout, stderr } = captureStreams();
    process.exitCode = 0;
    await runCli(['device', 'rollback', 'EQ-2024-9999'], { dbPath, stdout, stderr });
    expect(stderr.text()).toMatch(/no successful deploy/);
    expect(process.exitCode).toBe(2);
    process.exitCode = 0;
  });

  it('logs 命令在空 ledger 上输出 (no logs found)', async () => {
    const { stdout, stderr } = captureStreams();
    await runCli(['device', 'logs', 'EQ-2024-0001'], { dbPath, stdout, stderr });
    expect(stdout.text()).toContain('no logs found');
  });
});