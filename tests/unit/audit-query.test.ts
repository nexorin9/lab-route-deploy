/**
 * tests/unit/audit-query.test.ts：AuditService.listEvents 过滤查询测试。
 *
 * 覆盖维度：
 *   - 单一过滤：asset_id / snapshot_hash / action / status
 *   - 组合过滤：since+until 时间窗 + 其它条件
 *   - limit 参数（缺省 100 / 显式 1 / 显式 999）
 *   - 空结果：不抛错 + 返回空数组
 *
 * 设计动机：把 T10 ledger.test.ts 中已有的 listEvents 用例拆出来独立维护，
 * 避免后续扩展 action / status 枚举时改一处影响全局；本文件专注「过滤语义」。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { openLedgerDb, closeLedgerDb, truncateAllTables } from '../../src/core/ledger/db.js';
import { AuditService, type AuditEventRow } from '../../src/core/ledger/audit.js';
import type { DbHandle } from '../../src/core/ledger/db.js';

/** 生成 64 字符小写十六进制（来自不同填充字符便于区分）。 */
function pad64(ch: string): string {
  return (ch.repeat(64)).slice(0, 64);
}

describe('AuditService.listEvents 过滤查询', () => {
  let db: DbHandle;
  let audit: AuditService;
  let now = 0;
  const mkDate = () => new Date(now);
  const mkNow = () => mkDate().toISOString();

  beforeEach(() => {
    db = openLedgerDb({ path: ':memory:' });
    audit = new AuditService({ db, now: mkDate });
    now = 1_700_000_000_000; // 固定起点便于断言
  });

  afterEach(() => {
    closeLedgerDb(db);
  });

  /** 写入 5 条样本事件，跨时间 + 多 asset + 多 action + 多 status。 */
  function seedFiveEvents(): readonly AuditEventRow[] {
    return [
      audit.writeConfirmedEvent({
        snapshot_hash: pad64('a'),
        asset_id: 'EQ-2024-0001',
        action: 'deploy',
        status: 'ok',
        ts: mkNow(),
        extra: { control_id: 'c-001' },
      }),
      audit.writeConfirmedEvent({
        snapshot_hash: pad64('b'),
        asset_id: 'EQ-2024-0001',
        action: 'sample_ack',
        status: 'ok',
        ts: mkNow(),
        extra: { idempotency_key: 'k-001' },
      }),
      audit.writeConfirmedEvent({
        snapshot_hash: pad64('c'),
        asset_id: 'EQ-2024-0002',
        action: 'deploy',
        status: 'error',
        ts: mkNow(),
        extra: { error: 'connection_refused' },
      }),
      audit.writeConfirmedEvent({
        snapshot_hash: pad64('d'),
        asset_id: 'EQ-2024-0002',
        action: 'rollback',
        status: 'confirmed',
        ts: mkNow(),
        extra: { previous_snapshot_hash: pad64('b') },
      }),
      audit.writeConfirmedEvent({
        snapshot_hash: pad64('e'),
        asset_id: 'EQ-2024-0003',
        action: 'manifest_freeze',
        status: 'ok',
        ts: mkNow(),
      }),
    ];
  }

  it('asset_id 过滤只返回该设备的事件', () => {
    seedFiveEvents();
    const rows = audit.listEvents({ asset_id: 'EQ-2024-0001' });
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.asset_id === 'EQ-2024-0001')).toBe(true);
  });

  it('snapshot_hash 过滤精确匹配', () => {
    seedFiveEvents();
    const target = pad64('c');
    const rows = audit.listEvents({ snapshot_hash: target });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.snapshot_hash).toBe(target);
    expect(rows[0]?.action).toBe('deploy');
    expect(rows[0]?.status).toBe('error');
  });

  it('action 过滤只返回该动作', () => {
    seedFiveEvents();
    const rows = audit.listEvents({ action: 'rollback' });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.asset_id).toBe('EQ-2024-0002');
    expect(rows[0]?.snapshot_hash).toBe(pad64('d'));
  });

  it('时间窗 since + until 限定 ts 区间', () => {
    now = 1_700_000_000_000;
    const writesStart = mkNow(); // 写入起点
    seedFiveEvents(); // 全部 ts = now（= writesStart）
    now += 60_000; // +1 分钟
    const afterWrites = mkNow();

    // 未来时刻 since → 无事件
    const futureRows = audit.listEvents({ since: afterWrites });
    expect(futureRows).toHaveLength(0);

    // 写入起点前 1ms 的 until → 无事件（ts <= writesStart - 1ms）
    const justBeforeWrites = new Date(new Date(writesStart).getTime() - 1).toISOString();
    const pastRows = audit.listEvents({ until: justBeforeWrites });
    expect(pastRows).toHaveLength(0);

    // 区间内：since 在写入前、until 在写入后
    const sinceIso = new Date(new Date(writesStart).getTime() - 1).toISOString();
    const untilIso = new Date(new Date(afterWrites).getTime() + 1000).toISOString();
    const windowed = audit.listEvents({ since: sinceIso, until: untilIso });
    expect(windowed.length).toBe(5);

    // 区间内 but 与 asset_id 组合
    const windowedAsset = audit.listEvents({
      asset_id: 'EQ-2024-0001',
      since: sinceIso,
      until: untilIso,
    });
    expect(windowedAsset).toHaveLength(2);
  });

  it('limit 参数生效：缺省 100 / 显式 1 / 显式 999', () => {
    // 写入 5 条 + 截断测试
    seedFiveEvents();

    // 缺省 → 全返回（只有 5 条）
    const all = audit.listEvents();
    expect(all.length).toBeGreaterThanOrEqual(5);

    // 显式 1 → 仅 1 条
    const oneRow = audit.listEvents({ limit: 1 });
    expect(oneRow).toHaveLength(1);

    // 显式 999 → 全返回
    const manyRows = audit.listEvents({ limit: 999 });
    expect(manyRows.length).toBeGreaterThanOrEqual(5);

    // limit=0 → 空（不应抛错）
    const emptyLimit = audit.listEvents({ limit: 0 });
    expect(emptyLimit).toHaveLength(0);
  });

  it('空结果：不抛错 + 返回 readonly 空数组', () => {
    seedFiveEvents();
    const rows = audit.listEvents({ asset_id: 'EQ-2099-9999' });
    expect(rows).toEqual([]);
    expect(Object.isFrozen(rows)).toBe(true);

    // 多过滤无匹配
    const empty2 = audit.listEvents({
      asset_id: 'EQ-2024-0001',
      action: 'rollback', // 0001 没有 rollback
    });
    expect(empty2).toEqual([]);

    // 清空后查所有
    truncateAllTables(db);
    const empty3 = audit.listEvents();
    expect(empty3).toEqual([]);
  });

  it('组合过滤：asset_id + status + 时间窗', () => {
    now = 1_700_000_000_000;
    seedFiveEvents(); // 全部 ts = now
    now += 30_000;
    audit.writeConfirmedEvent({
      snapshot_hash: pad64('f'),
      asset_id: 'EQ-2024-0001',
      action: 'deploy',
      status: 'error', // 0001 第二条 status=error
      ts: mkNow(),
      extra: { error: 'timeout' },
    });

    const rows = audit.listEvents({
      asset_id: 'EQ-2024-0001',
      status: 'error',
      since: new Date(now - 1000).toISOString(),
      until: new Date(now + 1000).toISOString(),
      limit: 10,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.snapshot_hash).toBe(pad64('f'));
    expect(rows[0]?.status).toBe('error');
    expect(rows[0]?.asset_id).toBe('EQ-2024-0001');
  });

  it('listEvents 返回值冻结（readonly 不可 push）', () => {
    seedFiveEvents();
    const rows = audit.listEvents();
    expect(Object.isFrozen(rows)).toBe(true);
  });
});