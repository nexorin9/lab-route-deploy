/**
 * cli/output.ts：CLI 输出格式化器（json / table / quiet）。
 *
 * T11 简化实现：table 走 cli-table3；json 走 JSON.stringify；quiet 不输出。
 * 后续 T28 会把它升级为 createOutputFormatter({format}) 工厂 + 全局 --json / --quiet。
 *
 * 本任务保留 createOutputFormatter 的最小可用版本，以便 list / rollback / logs
 * 命令按 format 输出。
 */

import Table from 'cli-table3';

export type OutputFormat = 'table' | 'json' | 'quiet';

export interface OutputFormatter {
  format: OutputFormat;
  print(obj: unknown): void;
  printTable(headers: readonly string[], rows: readonly (readonly string[])[]): void;
  printJson(obj: unknown): void;
  event(message: string): void;
}

export interface CreateOutputFormatterOptions {
  format: OutputFormat;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
}

export function createOutputFormatter(opts: CreateOutputFormatterOptions): OutputFormatter {
  const stdout = opts.stdout ?? process.stdout;
  const stderr = opts.stderr ?? process.stderr;
  const format = opts.format;

  function print(obj: unknown): void {
    if (format === 'quiet') return;
    if (format === 'json') {
      stdout.write(JSON.stringify(obj) + '\n');
      return;
    }
    stdout.write(String(obj) + '\n');
  }

  function printJson(obj: unknown): void {
    if (format === 'quiet') return;
    stdout.write(JSON.stringify(obj) + '\n');
  }

  function printTable(headers: readonly string[], rows: readonly (readonly string[])[]): void {
    if (format === 'quiet') return;
    if (format === 'json') {
      printJson({ headers, rows });
      return;
    }
    const t = new Table({
      head: [...headers],
      style: { head: [], border: [] },
    });
    for (const row of rows) t.push([...row]);
    stdout.write(t.toString() + '\n');
  }

  function event(message: string): void {
    if (format === 'quiet') {
      // quiet 模式仅保留 event 流（用于实时日志）
      stderr.write(message + '\n');
      return;
    }
    if (format === 'json') {
      stderr.write(JSON.stringify({ event: message }) + '\n');
      return;
    }
    stderr.write(message + '\n');
  }

  return { format, print, printTable, printJson, event };
}