/**
 * mcp/registry.ts：MCP 工具注册表（T31 独立抽出）。
 *
 * 设计动机：
 *   - T14 把 createMcpRegistry 内嵌在 server.ts；T31 把「注册表抽象」与「HTTP 端点」
 *     拆分到独立文件，方便 api/routes/mcp.ts 复用同一份注册逻辑（不必把 server.ts
 *     的 Hono 实例嵌进 api/）。
 *   - 注册表是 **协议无关** 的：只关心「name → run(input) → output」这一抽象；
 *     不依赖 ModelGateway / DbHandle / Sample buffer——这些通过闭包注入到 run。
 *
 * 责任链位置：
 *   - 上游：mcp/server.ts（T14 已用）+ api/routes/mcp.ts（T31 新增）
 *   - 下游：mcp/handlers.ts（每个工具的具体实现）
 */

import type { McpToolDescriptor } from './descriptor.js';

/** 工具注册表条目：descriptor + run。 */
export interface McpTool {
  readonly descriptor: McpToolDescriptor;
  run: (input: unknown) => Promise<unknown> | unknown;
}

/** 工具注册器对外接口。 */
export interface McpRegistry {
  register(tool: McpTool): void;
  list(): readonly McpToolDescriptor[];
  /** 查找工具（无副作用）。 */
  get(name: string): McpTool | undefined;
  /** 调用工具；未注册抛错。 */
  call(name: string, input: unknown): Promise<unknown> | unknown;
}

/** 同名重复注册：避免静默覆盖。 */
export class McpToolAlreadyRegisteredError extends Error {
  override readonly name = 'McpToolAlreadyRegisteredError';
  constructor(public readonly toolName: string) {
    super(`mcp tool "${toolName}" already registered`);
  }
}

/** 工具名未注册：调用方捕获后转 404。 */
export class McpToolNotFoundError extends Error {
  override readonly name = 'McpToolNotFoundError';
  constructor(public readonly toolName: string) {
    super(`mcp tool "${toolName}" not found`);
  }
}

/**
 * 工厂：构造一个工具注册表。
 *
 * 同名 register → 抛 McpToolAlreadyRegisteredError。
 * list() 返回 Object.freeze 的只读快照（外部 push/splice 不会影响内部）。
 */
export function createMcpRegistry(): McpRegistry {
  const tools = new Map<string, McpTool>();

  function list(): readonly McpToolDescriptor[] {
    return Object.freeze(
      Array.from(tools.values()).map((t) => t.descriptor),
    );
  }

  function get(name: string): McpTool | undefined {
    return tools.get(name);
  }

  function call(name: string, input: unknown) {
    const tool = tools.get(name);
    if (!tool) throw new McpToolNotFoundError(name);
    return tool.run(input);
  }

  return {
    register(tool: McpTool) {
      if (tools.has(tool.descriptor.name)) {
        throw new McpToolAlreadyRegisteredError(tool.descriptor.name);
      }
      tools.set(tool.descriptor.name, tool);
    },
    list,
    get,
    call,
  };
}