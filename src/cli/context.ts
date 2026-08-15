/**
 * cli/context.ts：CLI 子命令共享的运行上下文（DB / env / 输出）。
 *
 * 责任：
 *   - 打开 ledger SQLite（默认走 DEFAULT_LEDGER_DB_PATH，CLI 可用 --db 覆盖）
 *   - 提供 env / 输出格式化（table / json / quiet）入口
 *   - 在测试里通过 createCliContext({ dbPath: ':memory:' }) 注入内存 DB
 *
 * 调用方：cli/index.ts 与各 cli/commands/*。
 */

import { openLedgerDb, type DbHandle, DEFAULT_LEDGER_DB_PATH } from '../core/ledger/db.js';
import { loadEnv, getEnv, type EnvConfig } from '../config/env.js';

export type CliOutputFormat = 'table' | 'json' | 'quiet';

export interface CliContext {
  readonly db: DbHandle;
  readonly env: EnvConfig;
  readonly format: CliOutputFormat;
  readonly stdout: NodeJS.WritableStream;
  readonly stderr: NodeJS.WritableStream;
  /** close 钩子：在 process.exit 前调用以关闭 DB 句柄。 */
  close(): void;
}

export interface CreateCliContextOptions {
  dbPath?: string;
  /** 测试钩子：直接注入已打开的 DB handle（与 dbPath 互斥；优先使用 db） */
  db?: DbHandle;
  env?: Partial<EnvConfig>;
  format?: CliOutputFormat;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  /** 测试钩子：跳过 loadEnv，直接使用注入 env 或 default env。 */
  skipLoadEnv?: boolean;
}

/**
 * 构造 CLI 上下文。
 *
 * - 默认走 DEFAULT_LEDGER_DB_PATH（./data/ledger/audit.sqlite），会自动 mkdir。
 *   测试可通过 dbPath=':memory:' 注入。
 * - format 缺省 'table'；CLI 通过 --json / --quiet 全局开关切换。
 * - stdout / stderr 缺省 process.stdout / process.stderr；测试可注入 mock stream。
 */
export function createCliContext(opts: CreateCliContextOptions = {}): CliContext {
  let db: DbHandle;
  let dbOwned: boolean;
  if (opts.db) {
    db = opts.db;
    dbOwned = false;
  } else {
    const dbPath = opts.dbPath ?? DEFAULT_LEDGER_DB_PATH;
    db = openLedgerDb({ path: dbPath });
    dbOwned = true;
  }

  if (!opts.skipLoadEnv) {
    // 仅在主进程做真实 loadEnv（避免测试间共享 process.env）
    try {
      loadEnv();
    } catch {
      // loadEnv 抛错由上层决定；此处吞掉让单元测试可以 stub
    }
  }
  const env = opts.env ? { ...getEnv(), ...opts.env } : getEnv();

  const format = opts.format ?? 'table';
  const stdout = opts.stdout ?? process.stdout;
  const stderr = opts.stderr ?? process.stderr;

  return {
    db,
    env,
    format,
    stdout,
    stderr,
    close() {
      if (!dbOwned) return;
      try {
        db.close();
      } catch {
        // ignore
      }
    },
  };
}

/**
 * 安全输出：根据 format 切换 JSON / table / quiet。
 * - json：JSON.stringify + \n
 * - table：原样 write（调用方负责排版）
 * - quiet：完全静默
 */
export function emit(ctx: CliContext, payload: unknown): void {
  if (ctx.format === 'quiet') return;
  if (ctx.format === 'json') {
    ctx.stdout.write(JSON.stringify(payload) + '\n');
    return;
  }
  ctx.stdout.write(String(payload) + '\n');
}

export function emitErr(ctx: CliContext, message: string): void {
  if (ctx.format === 'quiet') return;
  ctx.stderr.write(message + '\n');
}