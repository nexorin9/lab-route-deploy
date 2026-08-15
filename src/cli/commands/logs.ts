/**
 * cli/commands/logs.ts：device logs <asset_id>
 *
 * 输出最近一次 deploy 流程的 BuildLogger 条目（validate / freeze / generate /
 * orchestrate 阶段）。
 *
 * 数据源：
 *   - 从 deployment_audit 读最近一次 action='deploy' 的事件
 *   - extra_json 里包含 events 列表（编排层 emit 的 DeviceEvent[]）
 *
 * 实际生产环境推荐用持久化日志文件（每 asset 一个 JSONL），由 orchestration
 * worker 写入；本任务从 deployment_audit.extra_json 兜底渲染。
 */

import { Command } from 'commander';
import { AuditService } from '../../core/ledger/audit.js';
import type { CliContext } from '../context.js';
import { createOutputFormatter } from '../output.js';

export interface LogLine {
  ts: string;
  level: 'info' | 'warn' | 'error';
  stage: string;
  message: string;
  fields?: Record<string, unknown>;
}

export interface LogsResult {
  asset_id: string;
  events: readonly LogLine[];
}

export function parseExtraEvents(extraJson: string | null): readonly LogLine[] {
  if (!extraJson) return [];
  try {
    const parsed = JSON.parse(extraJson) as Record<string, unknown>;
    const events = parsed.events;
    if (!Array.isArray(events)) return [];
    return events.map((e) => {
      const ev = e as Record<string, unknown>;
      return {
        ts: typeof ev.ts === 'string' ? ev.ts : '',
        level:
          ev.type === 'error'
            ? 'error'
            : ev.type === 'detected' || ev.type === 'built' || ev.type === 'online'
              ? 'info'
              : 'info',
        stage: typeof ev.stage === 'string' ? ev.stage : '-',
        message: typeof ev.message === 'string' ? ev.message : '',
        fields:
          ev.fields && typeof ev.fields === 'object'
            ? (ev.fields as Record<string, unknown>)
            : undefined,
      };
    });
  } catch {
    return [];
  }
}

export function runLogs(assetId: string, ctx: CliContext): LogsResult {
  const audit = new AuditService({ db: ctx.db });
  const events = audit.listEvents({ asset_id: assetId, action: 'deploy', limit: 1 });
  if (events.length === 0 || !events[0]) {
    return { asset_id: assetId, events: [] };
  }
  const lines = parseExtraEvents(events[0].extra_json);
  return { asset_id: assetId, events: lines };
}

export function makeLogsCommand(getCtx: () => CliContext): Command {
  const cmd = new Command('logs')
    .description('查看设备最近一次 deploy 的构建日志')
    .argument('<asset_id>', '设备资产号')
    .action((assetId: string) => {
      const ctx = getCtx();
      const fmt = createOutputFormatter({ format: ctx.format, stdout: ctx.stdout, stderr: ctx.stderr });
      try {
        const result = runLogs(assetId, ctx);
        if (fmt.format === 'json' || fmt.format === 'quiet') {
          fmt.print(result);
        } else {
          if (result.events.length === 0) {
            fmt.print(`(no logs found for asset_id=${assetId})`);
          } else {
            fmt.printTable(
              ['ts', 'level', 'stage', 'message'],
              result.events.map((l) => [l.ts, l.level, l.stage, l.message]),
            );
          }
        }
        process.exitCode = 0;
      } catch (e) {
        fmt.event(`logs failed: ${e instanceof Error ? e.message : String(e)}`);
        process.exitCode = 2;
      } finally {
        ctx.close();
      }
    });
  return cmd;
}