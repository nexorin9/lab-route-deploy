/**
 * tests/unit/mcp-registry.test.ts：MCP 工具注册表单元测试（T31）。
 *
 * 覆盖 T31 验收：
 *   - createMcpRegistry 注册 3 个工具（device.draft / device.suggest_protocol / device.summarize_audit）
 *   - list() 返回只读快照（3 个 descriptor）
 *   - call(name, input) 调用对应工具的 run
 *   - 同名注册抛 McpToolAlreadyRegisteredError
 *   - call 未知工具抛 McpToolNotFoundError
 *
 * 注意：handler 的具体行为由 tests/integration/mcp-tools.test.ts 覆盖（gateway mock）；
 * 本文件只测 registry 抽象（descriptor 列表 + run dispatch）。
 */

import { describe, expect, it } from 'vitest';

import {
  createMcpRegistry,
  McpToolAlreadyRegisteredError,
  McpToolNotFoundError,
  type McpTool,
} from '../../src/mcp/registry.js';
import type { McpToolDescriptor } from '../../src/mcp/descriptor.js';

function makeStubTool(name: string, runResult: unknown): McpTool {
  const descriptor: McpToolDescriptor = {
    name,
    description: `stub tool ${name}`,
    input_schema: { type: 'object' },
    category: 'analysis',
    writes_state: false,
  };
  return {
    descriptor,
    run: async (_input: unknown) => runResult,
  };
}

describe('MCP registry — register / list (3 tools)', () => {
  it('registers 3 tools and lists them in registration order', () => {
    const reg = createMcpRegistry();
    reg.register(makeStubTool('device.draft', { ok: 1 }));
    reg.register(makeStubTool('device.suggest_protocol', { ok: 2 }));
    reg.register(makeStubTool('device.summarize_audit', { ok: 3 }));

    const list = reg.list();
    expect(list.length).toBe(3);
    expect(list[0]!.name).toBe('device.draft');
    expect(list[1]!.name).toBe('device.suggest_protocol');
    expect(list[2]!.name).toBe('device.summarize_audit');
    // descriptor 字段完整
    expect(list[0]!.category).toBe('analysis');
    expect(list[0]!.writes_state).toBe(false);
  });

  it('list() returns a frozen read-only snapshot', () => {
    const reg = createMcpRegistry();
    reg.register(makeStubTool('a.tool', {}));
    const list = reg.list();
    expect(Object.isFrozen(list)).toBe(true);
    expect(() => (list as McpToolDescriptor[]).push({} as McpToolDescriptor)).toThrow();
  });
});

describe('MCP registry — call dispatch', () => {
  it('call(name, input) routes to the matching tool.run', async () => {
    const reg = createMcpRegistry();
    reg.register(makeStubTool('device.draft', { source: 'draft' }));
    reg.register(
      makeStubTool('device.suggest_protocol', { source: 'suggest' }),
    );
    reg.register(
      makeStubTool('device.summarize_audit', { source: 'summary' }),
    );

    expect(await reg.call('device.draft', { asset_id: 'EQ-2024-0001' })).toEqual({
      source: 'draft',
    });
    expect(await reg.call('device.suggest_protocol', { foo: 1 })).toEqual({
      source: 'suggest',
    });
    expect(await reg.call('device.summarize_audit', { limit: 5 })).toEqual({
      source: 'summary',
    });
  });

  it('throws McpToolNotFoundError when calling an unregistered tool', async () => {
    const reg = createMcpRegistry();
    reg.register(makeStubTool('device.draft', {}));
    // call() 同步抛错（错误在内部 Map.get 失败时立即抛出，未进入 Promise 包装）；
    // 即便 run 是 async，错误也可能在同步路径上抛出。
    expect(() => reg.call('device.does_not_exist', {})).toThrow(McpToolNotFoundError);
    // 同时验证 async 路径（让 Promise.resolve 包裹后也能识别）
    await expect(Promise.resolve().then(() => reg.call('device.does_not_exist', {}))).rejects.toBeInstanceOf(
      McpToolNotFoundError,
    );
  });

  it('get(name) returns the tool or undefined', () => {
    const reg = createMcpRegistry();
    reg.register(makeStubTool('device.draft', {}));
    expect(reg.get('device.draft')?.descriptor.name).toBe('device.draft');
    expect(reg.get('device.suggest_protocol')).toBeUndefined();
  });
});

describe('MCP registry — duplicate detection', () => {
  it('throws McpToolAlreadyRegisteredError when name collides', () => {
    const reg = createMcpRegistry();
    reg.register(makeStubTool('device.draft', {}));
    expect(() => reg.register(makeStubTool('device.draft', {}))).toThrow(
      McpToolAlreadyRegisteredError,
    );
  });

  it('allows re-registering after the previous one is overwritten via get() chain (not supported — must throw)', () => {
    // 明确：当前实现不支持覆盖；同名注册必须抛错，避免静默覆盖造成
    // "某个工具突然失效" 的隐蔽 bug。
    const reg = createMcpRegistry();
    reg.register(makeStubTool('tool.a', { v: 1 }));
    expect(() =>
      reg.register(makeStubTool('tool.a', { v: 2 })),
    ).toThrowError(/already registered/);
  });
});