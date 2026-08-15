/**
 * cli/commands/list.ts：device list
 *
 * 列表 device_state LEFT JOIN deployment_audit（最近一次 deploy）的设备摘要：
 *   asset_id / model / protocol / status / last_heartbeat_at / last_data_at /
 *   last_deploy_ts / last_snapshot_hash
 *
 * 输出：table / json / quiet 由 createOutputFormatter 决定。
 */

import { Command } from 'commander';
import type { DbHandle } from '../../core/ledger/db.js';
import type { CliContext } from '../context.js';
import { createOutputFormatter } from '../output.js';

export interface DeviceListRow {
  asset_id: string;
  model: string | null;
  protocol: string | null;
  status: string;
  last_heartbeat_at: string | null;
  last_data_at: string | null;
  last_deploy_ts: string | null;
  last_snapshot_hash: string | null;
}

export function runDeviceList(
  db: DbHandle,
  filterAssetId?: string,
): readonly DeviceListRow[] {
  // LEFT JOIN：device_state 有但没历史 deploy 的设备也展示
  const sql = filterAssetId
    ? `SELECT
         ds.asset_id,
         (SELECT model FROM asset_master_view_inline WHERE asset_id = ds.asset_id) AS model,
         (SELECT protocol FROM asset_master_view_inline WHERE asset_id = ds.asset_id) AS protocol,
         ds.status,
         ds.last_heartbeat_at,
         ds.last_data_at,
         (SELECT MAX(ts) FROM deployment_audit WHERE asset_id = ds.asset_id AND action='deploy') AS last_deploy_ts,
         (SELECT snapshot_hash FROM deployment_audit WHERE asset_id = ds.asset_id AND action='deploy' ORDER BY ts DESC, id DESC LIMIT 1) AS last_snapshot_hash
       FROM device_state ds
       WHERE ds.asset_id = ?
       ORDER BY ds.asset_id`
    : `SELECT
         ds.asset_id,
         (SELECT model FROM asset_master_view_inline WHERE asset_id = ds.asset_id) AS model,
         (SELECT protocol FROM asset_master_view_inline WHERE asset_id = ds.asset_id) AS protocol,
         ds.status,
         ds.last_heartbeat_at,
         ds.last_data_at,
         (SELECT MAX(ts) FROM deployment_audit WHERE asset_id = ds.asset_id AND action='deploy') AS last_deploy_ts,
         (SELECT snapshot_hash FROM deployment_audit WHERE asset_id = ds.asset_id AND action='deploy' ORDER BY ts DESC, id DESC LIMIT 1) AS last_snapshot_hash
       FROM device_state ds
       ORDER BY ds.asset_id`;

  // asset_master_view_inline 是一张临时表，由调用方预创建（注入主数据视图）；
  // 若未注入则 model / protocol 为 NULL（不阻断 list）。
  const rows = (filterAssetId
    ? db.prepare(sql).all(filterAssetId)
    : db.prepare(sql).all()) as DeviceListRow[];
  return Object.freeze(rows);
}

export interface MakeListCommandOptions {
  /** 测试钩子：预创建 asset_master_view_inline 临时表并填充 */
  assetMasterView?: { version: number; entries: { asset_id: string; model: string; protocol: string }[] };
}

export function makeListCommand(
  getCtx: () => CliContext,
  opts: MakeListCommandOptions = {},
): Command {
  const cmd = new Command('list')
    .description('列出设备台账（状态 + 最近部署）')
    .argument('[asset_id]', '可选过滤单一资产号')
    .action((filterAssetId?: string) => {
      const ctx = getCtx();
      const fmt = createOutputFormatter({ format: ctx.format, stdout: ctx.stdout, stderr: ctx.stderr });

      // 注入主数据视图（临时表）
      if (opts.assetMasterView) {
        ctx.db.exec(`DROP TABLE IF EXISTS asset_master_view_inline`);
        ctx.db.exec(`CREATE TEMP TABLE asset_master_view_inline (asset_id TEXT PRIMARY KEY, model TEXT, protocol TEXT)`);
        const ins = ctx.db.prepare(`INSERT INTO asset_master_view_inline (asset_id, model, protocol) VALUES (?, ?, ?)`);
        for (const e of opts.assetMasterView.entries) {
          ins.run(e.asset_id, e.model, e.protocol);
        }
      } else {
        // 没注入时也建空表，避免 SQL 引用报错
        ctx.db.exec(`DROP TABLE IF EXISTS asset_master_view_inline`);
        ctx.db.exec(`CREATE TEMP TABLE asset_master_view_inline (asset_id TEXT PRIMARY KEY, model TEXT, protocol TEXT)`);
      }

      const rows = runDeviceList(ctx.db, filterAssetId);
      if (fmt.format === 'json' || fmt.format === 'quiet') {
        fmt.print(rows);
      } else {
        const tableRows = rows.map((r) => [
          r.asset_id,
          r.model ?? '-',
          r.protocol ?? '-',
          r.status,
          r.last_heartbeat_at ?? '-',
          r.last_data_at ?? '-',
          r.last_snapshot_hash ? r.last_snapshot_hash.slice(0, 12) + '…' : '-',
        ]);
        fmt.printTable(
          ['asset_id', 'model', 'protocol', 'status', 'last_heartbeat', 'last_data', 'last_snapshot'],
          tableRows,
        );
      }
      process.exitCode = 0;
      ctx.close();
    });
  return cmd;
}