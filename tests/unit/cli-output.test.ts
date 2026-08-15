/**
 * tests/unit/cli-output.test.ts：createOutputFormatter 三态（json / table / quiet）单元测试。
 *
 * 覆盖：
 *   1) json：print/printTable/printJson 输出是合法 JSON，可被 jq / JSON.parse 解析
 *   2) table：printTable 输出包含表头（键名），便于人工核对
 *   3) quiet：print* 在 quiet 模式下静默；仅 event() 输出到 stderr
 *
 * 不依赖 commander；只针对 src/cli/output.ts 的纯函数 API。
 */

import { describe, it, expect } from 'vitest';
import { Writable } from 'node:stream';
import {
  createOutputFormatter,
  type OutputFormatter,
  type OutputFormat,
} from '../../src/cli/output.js';

/**
 * 构造一个可收集写入内容的 Writable；用于断言 stdout / stderr 内容。
 */
function makeCollector(): { stream: NodeJS.WritableStream; chunks: string[] } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
      cb();
    },
  });
  return { stream: stream as unknown as NodeJS.WritableStream, chunks };
}

/** 收集器 → 单字符串（合并所有 chunk）。 */
function concat(chunks: readonly string[]): string {
  return chunks.join('');
}

describe('createOutputFormatter · json 格式', () => {
  it('print(obj) 输出单行合法 JSON，可被 JSON.parse 还原', () => {
    const out = makeCollector();
    const err = makeCollector();
    const fmt: OutputFormatter = createOutputFormatter({
      format: 'json',
      stdout: out.stream,
      stderr: err.stream,
    });

    const payload = { asset_id: 'EQ-2024-0001', status: 'ok', pending_id: 'p_42' };
    fmt.print(payload);

    const text = concat(out.chunks).trimEnd();
    // 1) 单行 JSON（便于 jq 一行消费）
    expect(text).not.toContain('\n');
    // 2) 合法 JSON 且字段完整
    const parsed = JSON.parse(text);
    expect(parsed).toEqual(payload);
    // 3) event() 在 json 模式下走 stderr + 结构化
    fmt.event('snapshot frozen');
    expect(concat(err.chunks).trim()).toBe(JSON.stringify({ event: 'snapshot frozen' }));
  });

  it('printTable 走 JSON 模式时输出 {headers, rows} 结构', () => {
    const out = makeCollector();
    const err = makeCollector();
    const fmt = createOutputFormatter({
      format: 'json',
      stdout: out.stream,
      stderr: err.stream,
    });

    fmt.printTable(['asset_id', 'status'], [['EQ-2024-0001', 'ok'], ['EQ-2024-0002', 'degraded']]);

    const text = concat(out.chunks).trim();
    const parsed = JSON.parse(text);
    expect(parsed.headers).toEqual(['asset_id', 'status']);
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.rows[0]).toEqual(['EQ-2024-0001', 'ok']);
  });

  it('printJson 输出与 print(obj) 等价（用于命令内部强制 JSON）', () => {
    const out = makeCollector();
    const fmt = createOutputFormatter({
      format: 'json',
      stdout: out.stream,
      stderr: makeCollector().stream,
    });
    fmt.printJson({ hello: 'world' });
    expect(JSON.parse(concat(out.chunks).trim())).toEqual({ hello: 'world' });
  });
});

describe('createOutputFormatter · table 格式', () => {
  it('printTable 输出包含表头键名 + 行内容，便于人工核对', () => {
    const out = makeCollector();
    const err = makeCollector();
    const fmt = createOutputFormatter({
      format: 'table',
      stdout: out.stream,
      stderr: err.stream,
    });

    fmt.printTable(
      ['asset_id', 'model', 'status'],
      [
        ['EQ-2024-0001', 'Mindray BC-7500', 'online'],
        ['EQ-2024-0002', 'Roche Cobas 8000', 'degraded'],
      ],
    );

    const text = concat(out.chunks);
    // 1) 表头（键名）必须出现
    expect(text).toContain('asset_id');
    expect(text).toContain('model');
    expect(text).toContain('status');
    // 2) 行内容必须出现
    expect(text).toContain('EQ-2024-0001');
    expect(text).toContain('Mindray BC-7500');
    expect(text).toContain('online');
    expect(text).toContain('EQ-2024-0002');
    expect(text).toContain('degraded');
    // 3) 表格形式：cli-table3 用 │ / ─ 等字符
    expect(text).toMatch(/[│├└─]/);
    // 4) table 模式下不应输出合法 JSON 行（避免误被 jq 解析）
    expect(text.trim().startsWith('{')).toBe(false);
  });

  it('print(obj) 在 table 模式下原样 write，调用方负责排版', () => {
    const out = makeCollector();
    const fmt = createOutputFormatter({
      format: 'table',
      stdout: out.stream,
      stderr: makeCollector().stream,
    });

    fmt.print('hello plain text');
    expect(concat(out.chunks).trim()).toBe('hello plain text');
  });
});

describe('createOutputFormatter · quiet 格式', () => {
  it('quiet 模式下 print / printJson / printTable 全部静默；仅 event 写 stderr', () => {
    const out = makeCollector();
    const err = makeCollector();
    const fmt = createOutputFormatter({
      format: 'quiet',
      stdout: out.stream,
      stderr: err.stream,
    });

    fmt.print({ any: 'thing' });
    fmt.printJson({ any: 'thing' });
    fmt.printTable(['a', 'b'], [['1', '2']]);

    // stdout 应为空
    expect(concat(out.chunks)).toBe('');

    // event() 必须输出（quiet 的「仅事件」语义）
    fmt.event('deploy started asset_id=EQ-2024-0001');
    const errText = concat(err.chunks).trim();
    expect(errText).toBe('deploy started asset_id=EQ-2024-0001');

    // 多个事件都输出
    fmt.event('snapshot frozen');
    fmt.event('online');
    const allErr = concat(err.chunks);
    // 三条事件分行
    expect(allErr.split('\n').filter(Boolean)).toEqual([
      'deploy started asset_id=EQ-2024-0001',
      'snapshot frozen',
      'online',
    ]);
  });
});

describe('createOutputFormatter · 工厂边界', () => {
  it('三种 format 互不串扰：print 输出按各自语义走 stdout，event 按各自语义走 stderr', () => {
    // 回归测试：format='table' / 'json' / 'quiet' 各自行为稳定；
    // 调用方在 table 模式下走 printTable，print 仅接收字符串。
    const formats: OutputFormat[] = ['table', 'json', 'quiet'];
    const seenOutputs = new Map<OutputFormat, string>();
    for (const format of formats) {
      const out = makeCollector();
      const err = makeCollector();
      const fmt = createOutputFormatter({
        format,
        stdout: out.stream,
        stderr: err.stream,
      });
      fmt.print('plain-text'); // print 在 table 模式下原样 write
      fmt.event(format);
      seenOutputs.set(format, concat(out.chunks) + '|ERR|' + concat(err.chunks));
    }
    // table：stdout 是 plain-text，stderr 是 format 字符串
    expect(seenOutputs.get('table')).toBe('plain-text\n|ERR|table\n');
    // json：stdout 是合法 JSON（plain-text 字符串被 JSON.stringify 包成 "plain-text"）
    expect(seenOutputs.get('json')).toBe('"plain-text"\n|ERR|{"event":"json"}\n');
    // quiet：stdout 空 + stderr 仅事件
    expect(seenOutputs.get('quiet')).toBe('|ERR|quiet\n');
  });

  it('json 模式下 print(object) 与 print(string) 都输出合法 JSON 行', () => {
    const out = makeCollector();
    const err = makeCollector();
    const fmt = createOutputFormatter({
      format: 'json',
      stdout: out.stream,
      stderr: err.stream,
    });
    fmt.print({ k: 'table' });
    fmt.print('plain-text');
    const lines = concat(out.chunks).trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0])).toEqual({ k: 'table' });
    expect(JSON.parse(lines[1])).toBe('plain-text');
  });

  it('createOutputFormatter 返回的对象暴露 format 字段，调用方可读', () => {
    const fmt = createOutputFormatter({
      format: 'json',
      stdout: makeCollector().stream,
      stderr: makeCollector().stream,
    });
    expect(fmt.format).toBe('json');
    expect(typeof fmt.print).toBe('function');
    expect(typeof fmt.printTable).toBe('function');
    expect(typeof fmt.printJson).toBe('function');
    expect(typeof fmt.event).toBe('function');
  });
});