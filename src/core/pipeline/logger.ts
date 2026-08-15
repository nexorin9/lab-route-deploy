/**
 * BuildLogger：构建流水线的结构化日志接口。
 *
 * 设计动机（参考 github_ref/openship/packages/adapters/src/runtime/index.ts）：
 *   源项目把 BuildLogger 抽成接口，runBuildPipeline 在 validate/freeze/generate
 *   阶段都调用它写阶段日志，测试时用 createInMemoryLogger() 拿到 entries 数组
 *   断言阶段顺序。
 *
 * 我们在医院场景对应的是「边缘容器构建」流水线：
 *   validate → freeze → generate 三个阶段，阶段名需稳定（供 CLI / Dashboard 展示）
 */

export type LogLevel = 'info' | 'warn' | 'error';

export type BuildStage = 'validate' | 'freeze' | 'generate' | 'container-config' | 'orchestrate';

export interface LogEntry {
  /** ISO 8601 UTC 时间戳。 */
  readonly ts: string;
  /** 日志级别。 */
  readonly level: LogLevel;
  /** 阶段标签（validate / freeze / generate / ...）。 */
  readonly stage: BuildStage;
  /** 日志消息。 */
  readonly message: string;
  /** 可选结构化字段（asset_id / protocol / hash / 等）。 */
  readonly fields?: Readonly<Record<string, unknown>>;
}

/**
 * BuildLogger 接口：所有阶段都通过这个接口写日志，禁止直接 console.log。
 */
export interface BuildLogger {
  info(stage: BuildStage, message: string, fields?: Record<string, unknown>): void;
  warn(stage: BuildStage, message: string, fields?: Record<string, unknown>): void;
  error(stage: BuildStage, message: string, fields?: Record<string, unknown>): void;
  /** 已收集的全部日志条目（只读视图）。 */
  entries(): readonly LogEntry[];
  /** 取出指定阶段的全部日志。 */
  byStage(stage: BuildStage): readonly LogEntry[];
}

/**
 * createInMemoryLogger：内存版日志器，便于测试断言阶段顺序。
 */
export function createInMemoryLogger(opts?: { now?: () => Date }): BuildLogger {
  const now = opts?.now ?? (() => new Date());
  const items: LogEntry[] = [];

  function append(level: LogLevel, stage: BuildStage, message: string, fields?: Record<string, unknown>): void {
    const entry: LogEntry = {
      ts: now().toISOString(),
      level,
      stage,
      message,
      fields: fields ? Object.freeze({ ...fields }) : undefined,
    };
    items.push(entry);
  }

  return {
    info(stage, message, fields) {
      append('info', stage, message, fields);
    },
    warn(stage, message, fields) {
      append('warn', stage, message, fields);
    },
    error(stage, message, fields) {
      append('error', stage, message, fields);
    },
    entries() {
      return Object.freeze([...items]);
    },
    byStage(stage) {
      return Object.freeze(items.filter((e) => e.stage === stage));
    },
  };
}

/**
 * createNullLogger：吞掉所有日志（用于不需要日志的 hot path）。
 */
export function createNullLogger(): BuildLogger {
  return {
    info: () => {
      /* swallow */
    },
    warn: () => {
      /* swallow */
    },
    error: () => {
      /* swallow */
    },
    entries: () => Object.freeze([]),
    byStage: () => Object.freeze([]),
  };
}