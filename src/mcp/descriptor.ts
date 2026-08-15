/**
 * mcp/descriptor.ts：MCP 工具描述符的纯类型定义。
 *
 * 与 registry.ts 分离：descriptor 是稳定的纯数据契约，registry 是运行时容器；
 * 拆开后 descriptor 可以被 service / schema 工具单独 import 而不引入 Hono / ModelGateway 等。
 *
 * 责任链位置：
 *   - 上游：mcp/registry.ts + mcp/server.ts + api/routes/mcp.ts
 *   - 下游：mcp/handlers.ts（每个工具的 descriptor 在注册时静态声明）
 */

/** 工具描述符（注册表条目）。所有字段 readonly，避免运行时被改。 */
export interface McpToolDescriptor {
  readonly name: string;
  readonly description: string;
  /** JSON Schema 风格的输入 schema；下游可用 zod / ajv 做运行时校验。 */
  readonly input_schema: Readonly<Record<string, unknown>>;
  /** JSON Schema 风格的输出 schema；可选，用于客户端提前做契约校验。 */
  readonly output_schema?: Readonly<Record<string, unknown>>;
  /** 工具语义分类（与权限/调用链路挂钩）。 */
  readonly category: 'draft' | 'analysis' | 'summary' | 'suggestion';
  /** 是否会写入 confirm queue / audit；为 false 的工具仅返回只读数据。 */
  readonly writes_state: boolean;
}