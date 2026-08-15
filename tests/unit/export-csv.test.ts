/**
 * tests/unit/export-csv.test.ts：审计事件 CSV 导出测试。
 *
 * 覆盖维度：
 *   - 表头固定：`ts,asset_id,snapshot_hash,action,status,error`
 *   - 字段顺序：每行字段与表头对齐
 *   - 空结果：仍写表头（header-only CSV）
 *   - RFC 4180 转义：包含逗号 / 双引号 / 换行 的字段用双引号包裹
 *   - error 字段提取：从 extra_json.error 抽取，缺失时为空
 *   - 父目录不存在时自动创建
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openLedgerDb, closeLedgerDb } from '../../src/core/ledger/db.js';
import { AuditService } from '../../src/core/ledger/audit.js';
import {
  exportEventsCsv,
  CSV_HEADERS,
  csvEscape,
  rowToCsvLine,
} from '../../src/core/ledger/export-csv.js';
import type { DbHandle } from '../../src/core/ledger/db.js';

function pad64(ch: string): string {
  return (ch.repeat(64)).slice(0, 64);
}

describe('exportEventsCsv — CSV 导出', () => {
  let db: DbHandle;
  let audit: AuditService;
  let tmpDir: string;

  beforeEach(() => {
    db = openLedgerDb({ path: ':memory:' });
    audit = new AuditService({ db });
    tmpDir = mkdtempSync(join(tmpdir(), 'export-csv-'));
  });

  afterEach(() => {
    closeLedgerDb(db);
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('CSV 表头固定为 ts,asset_id,snapshot_hash,action,status,error', () => {
    const outPath = join(tmpDir, 'audit.csv');
    const result = exportEventsCsv(audit, {}, outPath);
    const content = readFileSync(outPath, 'utf8');
    const firstLine = content.split('\n')[0]!;
    expect(firstLine).toBe(CSV_HEADERS.join(','));
    expect(firstLine).toBe('ts,asset_id,snapshot_hash,action,status,error');
    expect(result.headerWritten).toBe(true);
    expect(result.rowsWritten).toBe(0);
  });

  it('字段顺序：每行 6 个字段，与表头对齐', () => {
    // 写入顺序：先 10:01（晚），再 10:00（早）— 模拟「乱序到达」
    audit.writeConfirmedEvent({
      snapshot_hash: pad64('b'),
      asset_id: 'EQ-2024-0002',
      action: 'sample_ack',
      status: 'ok',
      ts: '2026-08-15T10:01:00.000Z',
      extra: { idempotency_key: 'k-2' },
    });
    audit.writeConfirmedEvent({
      snapshot_hash: pad64('a'),
      asset_id: 'EQ-2024-0001',
      action: 'deploy',
      status: 'ok',
      ts: '2026-08-15T10:00:00.000Z',
      extra: { control_id: 'c-1', idempotency_key: 'k-1' },
    });

    const outPath = join(tmpDir, 'audit.csv');
    const result = exportEventsCsv(audit, {}, outPath);
    const lines = readFileSync(outPath, 'utf8').split('\n').filter((l) => l.length > 0);

    expect(lines).toHaveLength(3); // header + 2 rows
    expect(lines[0]).toBe(CSV_HEADERS.join(','));
    expect(result.rowsWritten).toBe(2);

    // CSV 按 ts DESC 排序 → 10:01 在前
    const cols = lines[1]!.split(',');
    expect(cols).toHaveLength(6);
    expect(cols[0]).toBe('2026-08-15T10:01:00.000Z');
    expect(cols[1]).toBe('EQ-2024-0002');
    expect(cols[2]).toBe(pad64('b'));
    expect(cols[3]).toBe('sample_ack');
    expect(cols[4]).toBe('ok');
    expect(cols[5]).toBe(''); // no error in extra

    // 第二行（10:00 在后）
    const cols2 = lines[2]!.split(',');
    expect(cols2[0]).toBe('2026-08-15T10:00:00.000Z');
    expect(cols2[1]).toBe('EQ-2024-0001');
    expect(cols2[2]).toBe(pad64('a'));
    expect(cols2[3]).toBe('deploy');
  });

  it('空结果：仍写表头（header-only CSV，下游脚本不报错）', () => {
    const outPath = join(tmpDir, 'empty.csv');
    const result = exportEventsCsv(audit, { asset_id: 'EQ-2099-9999' }, outPath);
    const content = readFileSync(outPath, 'utf8');
    expect(content).toBe('ts,asset_id,snapshot_hash,action,status,error\n');
    expect(result.rowsWritten).toBe(0);
    expect(result.headerWritten).toBe(true);
    expect(content.split('\n').filter((l) => l.length > 0)).toHaveLength(1);
  });

  it('error 字段从 extra_json.error 抽取', () => {
    audit.writeConfirmedEvent({
      snapshot_hash: pad64('a'),
      asset_id: 'EQ-2024-0001',
      action: 'deploy',
      status: 'error',
      ts: '2026-08-15T10:00:00.000Z',
      extra: { error: 'connection_refused', host: '127.0.0.1' },
    });

    const outPath = join(tmpDir, 'audit.csv');
    exportEventsCsv(audit, {}, outPath);
    const lines = readFileSync(outPath, 'utf8').split('\n').filter((l) => l.length > 0);
    const cols = lines[1]!.split(',');
    expect(cols[4]).toBe('error');
    expect(cols[5]).toBe('connection_refused');
  });

  it('RFC 4180 转义：含逗号 / 双引号 / 换行 的字段用双引号包裹', () => {
    audit.writeConfirmedEvent({
      snapshot_hash: pad64('a'),
      asset_id: 'EQ-2024-0001',
      action: 'deploy',
      status: 'error',
      ts: '2026-08-15T10:00:00.000Z',
      extra: { error: 'parse failed: "MSH|^~\\&" missing header, got CR\nrejected' },
    });

    const outPath = join(tmpDir, 'audit.csv');
    exportEventsCsv(audit, {}, outPath);
    const content = readFileSync(outPath, 'utf8');
    // 双引号出现 → 内嵌引号被双写 (""")
    expect(content).toContain('"parse failed: ""MSH|^~\\&"" missing header, got CR\nrejected"');
  });

  it('父目录不存在时自动创建', () => {
    const nestedDir = join(tmpDir, 'a', 'b', 'c');
    const outPath = join(nestedDir, 'audit.csv');
    expect(existsSync(nestedDir)).toBe(false);
    const result = exportEventsCsv(audit, {}, outPath);
    expect(existsSync(outPath)).toBe(true);
    expect(result.outPath).toBe(outPath);
  });

  it('csvEscape 单元覆盖：null / undefined / 含分隔符 / 普通值', () => {
    expect(csvEscape(null)).toBe('');
    expect(csvEscape(undefined)).toBe('');
    expect(csvEscape('')).toBe('');
    expect(csvEscape('plain')).toBe('plain');
    expect(csvEscape('a,b')).toBe('"a,b"');
    expect(csvEscape('a"b')).toBe('"a""b"');
    expect(csvEscape('a\nb')).toBe('"a\nb"');
    expect(csvEscape('a\rb')).toBe('"a\rb"');
    expect(csvEscape(123 as unknown as string)).toBe('123');
  });

  it('rowToCsvLine 字段顺序与表头一致', () => {
    audit.writeConfirmedEvent({
      snapshot_hash: pad64('a'),
      asset_id: 'EQ-2024-0001',
      action: 'deploy',
      status: 'ok',
      ts: '2026-08-15T10:00:00.000Z',
      extra: { control_id: 'c-1' },
    });
    const row = audit.listEvents()[0]!;
    const line = rowToCsvLine(row);
    const cols = line.split(',');
    expect(cols).toHaveLength(6);
    expect(cols[0]).toBe(row.ts);
    expect(cols[1]).toBe(row.asset_id);
    expect(cols[2]).toBe(row.snapshot_hash);
    expect(cols[3]).toBe(row.action);
    expect(cols[4]).toBe(row.status);
    expect(cols[5]).toBe(''); // no error field
  });

  it('导出过滤：仅输出匹配 snapshot_hash 的事件', () => {
    audit.writeConfirmedEvent({
      snapshot_hash: pad64('a'),
      asset_id: 'EQ-2024-0001',
      action: 'deploy',
      status: 'ok',
      ts: '2026-08-15T10:00:00.000Z',
    });
    audit.writeConfirmedEvent({
      snapshot_hash: pad64('b'),
      asset_id: 'EQ-2024-0001',
      action: 'sample_ack',
      status: 'ok',
      ts: '2026-08-15T10:01:00.000Z',
    });

    const outPath = join(tmpDir, 'filtered.csv');
    const result = exportEventsCsv(audit, { snapshot_hash: pad64('a') }, outPath);
    const lines = readFileSync(outPath, 'utf8').split('\n').filter((l) => l.length > 0);
    expect(lines).toHaveLength(2); // header + 1 row
    expect(result.rowsWritten).toBe(1);
    expect(lines[1]).toContain(pad64('a'));
    expect(lines[1]).not.toContain(pad64('b'));
  });
});