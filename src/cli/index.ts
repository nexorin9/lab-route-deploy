#!/usr/bin/env node

/**
 * cli/index.ts：lab-route-deploy CLI 入口（commander 程序）。
 *
 * 源产品能力参考（github_ref/openship/apps/cli/src/index.ts）：
 *   - Commander program + 多个子命令分组（auth / run / deploy / resources ...）
 *   - 全局 --json 选项 + preAction hook 切换 JSON 模式
 *   - bare command（无子命令）：setup wizard 或 control panel
 *
 * 适配到本产品的差别：
 *   - 我们的设备领域子命令组：`device`（deploy / rollback / list / logs / doctor）
 *   - 顶层 CLI 名：`lab-route-deploy`（package.json name）；root 命令接收全局 --json / --quiet
 *   - `device confirm` / `device cancel` / `device pending` 归入 confirm-queue 命名空间
 *
 * 责任链位置：
 *   - 输入：CLI 命令行参数
 *   - 输出：调用 core/pipeline/orchestrate 与 core/ledger 服务
 *   - 调用方：终端工程师 / 设备科值班员
 */

import { Command } from 'commander';
import { createCliContext, type CliContext, type CliOutputFormat } from './context.js';
import { makeDeployCommand } from './commands/deploy.js';
import { makeRollbackCommand } from './commands/rollback.js';
import { makeListCommand } from './commands/list.js';
import { makeLogsCommand } from './commands/logs.js';
import { makeDoctorCommand } from './commands/doctor.js';
import { makeConfirmCommand } from './commands/confirm.js';

declare const __CLI_VERSION__: string;

const VERSION = process.env.npm_package_version ?? '0.1.0';

/**
 * 解析全局选项（--json / --quiet / --db）；返回 factory 给子命令用。
 *
 * - format：table（默认）/ json / quiet
 * - dbPath：默认走 DEFAULT_LEDGER_DB_PATH（从 ./context.ts 暴露）
 */
function parseGlobalOptions(argv: readonly string[]): {
  format: CliOutputFormat;
  dbPath?: string;
  factory: () => CliContext;
} {
  let format: CliOutputFormat = 'table';
  let dbPath: string | undefined;
  for (const arg of argv) {
    if (arg === '--json') format = 'json';
    else if (arg === '--quiet') format = 'quiet';
    else if (arg.startsWith('--db=')) dbPath = arg.slice('--db='.length);
  }
  return {
    format,
    dbPath,
    factory: () => createCliContext({ format, dbPath, skipLoadEnv: false }),
  };
}

/**
 * 构造完整的 CLI 程序。
 *
 * - 默认导出 buildProgram(opts)；主入口 buildProgram() 走 process.argv
 * - 测试可传入 argv 数组 + stdout/stderr mock + dbPath 注入
 */
export interface BuildProgramOptions {
  argv?: readonly string[];
  dbPath?: string;
  format?: CliOutputFormat;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  assetMasterView?: { version: number; entries: { asset_id: string; model: string; protocol: string }[] };
}

export function buildProgram(opts: BuildProgramOptions = {}): Command {
  const argv = opts.argv ?? process.argv.slice(2);
  const format = opts.format ?? parseGlobalOptions(argv).format;
  const dbPath = opts.dbPath ?? parseGlobalOptions(argv).dbPath;

  const program = new Command();
  // exitOverride：让 commander 在错误/help 时抛 CommanderError 而非 process.exit，
  // 这样 vitest 可以捕获并断言错误。生产环境下主入口不调用 parseAsync，
  // 默认行为（process.exit）依然保留。
  program.exitOverride();

  program
    .name('lab-route-deploy')
    .description('检验业务设备路由发布管理系统 CLI')
    .version(VERSION)
    .option('--json', 'JSON 输出')
    .option('--quiet', '仅事件流')
    .option('--db <path>', 'ledger SQLite 路径', './data/ledger/audit.sqlite')
    .hook('preAction', (thisCommand) => {
      const o = thisCommand.opts();
      if (o.json) {
        // 子命令调用时 ctx 已构造；此处仅留 hook 占位（global option 影响在 factory 内完成）。
      }
    });

  const factory = () =>
    createCliContext({
      format,
      dbPath,
      stdout: opts.stdout,
      stderr: opts.stderr,
      skipLoadEnv: true, // 由子命令首次需要时再 loadEnv
    });

  const device = new Command('device')
    .description('设备生命周期操作（deploy / rollback / list / logs / doctor）');

  device.addCommand(makeDeployCommand(factory));
  device.addCommand(makeRollbackCommand(factory));
  device.addCommand(makeListCommand(factory, { assetMasterView: opts.assetMasterView }));
  device.addCommand(makeLogsCommand(factory));
  device.addCommand(makeDoctorCommand(factory));
  // confirm-queue 命名空间：device confirm <id> --approver <name> / device cancel <id> / device pending
  device.addCommand(makeConfirmCommand(factory));

  program.addCommand(device);
  return program;
}

// 主入口：仅在直接运行时执行（不是被 import）
if (import.meta.url === `file://${process.argv[1]}`) {
  const program = buildProgram();
  program.parse(process.argv);
}

/**
 * 测试 / 外部调用入口：把传入的 argv 当作「用户参数」（不含 node / script）。
 * 等价于 commander 12 的 `parseAsync(argv, { from: 'user' })`。
 */
export async function runCli(argv: readonly string[], opts: BuildProgramOptions = {}): Promise<void> {
  const program = buildProgram({ ...opts, argv });
  await program.parseAsync(argv as string[], { from: 'user' });
}