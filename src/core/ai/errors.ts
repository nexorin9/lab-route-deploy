/**
 * core/ai/errors.ts：模型网关层的结构化错误。
 *
 * 设计动机：
 *   - 上层（mcp/handlers、MCP server）需要分类处理「不可达 / 超时 / 协议错误 / 解析失败」，
 *     并据此决定「抛 ModelUnavailableError 让调用方降级」还是「写入 confirm queue」。
 *   - 错误类型全部基于 Error 扩展，避免 instanceof 失败（跨包导入时基类错位）。
 *
 * 责任链位置：
 *   - 上游：ModelGateway.createModelGateway() 的 fetch 实现
 *   - 下游：mcp/handlers.ts 的 device.draft handler；integration test mcp.test.ts
 */

export type ModelErrorKind =
  /** 端点不可达（DNS / TCP RST / TLS 握手失败）。 */
  | 'unreachable'
  /** 端点超时（fetch abort）。 */
  | 'timeout'
  /** 协议错误（HTTP 非 2xx / 响应非 JSON / 字段缺失）。 */
  | 'protocol'
  /** 响应体无法解析为声明的 JSON schema（结构化输出校验失败）。 */
  | 'schema_invalid'
  /** 上游语义错误（如 OpenAI 返回 'error' 而非 'choices'）。 */
  | 'upstream_error'
  /** 端点未配置（base_url 为空）。 */
  | 'not_configured';

/** 所有模型层错误的基类。 */
export class ModelError extends Error {
  // name 不在基类里声明字面量类型，避免子类无法 override 成不同字面量
  override readonly name: string = 'ModelError';
  readonly kind: ModelErrorKind;
  // Error 自 ES2022 已带 optional cause；override 修饰符必须有（noImplicitOverride）。
  override readonly cause?: unknown;
  readonly audit: Readonly<Record<string, unknown>>;

  constructor(
    kind: ModelErrorKind,
    message: string,
    opts: { cause?: unknown; audit?: Readonly<Record<string, unknown>> } = {},
  ) {
    super(message);
    this.kind = kind;
    this.cause = opts.cause;
    this.audit = opts.audit ?? {};
  }
}

/**
 * 「模型不可达」错误聚合：超时 / 端点不可达 / 端点未配置 时抛出。
 * 上层应据此走「确定性降级」或「写入 confirm queue 待人工补全」。
 */
export class ModelUnavailableError extends ModelError {
  override readonly name: string = 'ModelUnavailableError';
  constructor(
    message: string,
    opts: { cause?: unknown; audit?: Readonly<Record<string, unknown>> } = {},
  ) {
    super('unreachable', message, opts);
  }
}

/** HTTP 协议错误（status 非 2xx）。 */
export class ModelProtocolError extends ModelError {
  override readonly name: string = 'ModelProtocolError';
  readonly status: number;

  constructor(
    status: number,
    message: string,
    opts: { cause?: unknown; audit?: Readonly<Record<string, unknown>> } = {},
  ) {
    super('protocol', message, opts);
    this.status = status;
  }
}

/** 结构化输出校验失败。 */
export class ModelSchemaInvalidError extends ModelError {
  override readonly name: string = 'ModelSchemaInvalidError';
  readonly validationErrors: readonly string[];

  constructor(
    validationErrors: readonly string[],
    opts: { cause?: unknown; audit?: Readonly<Record<string, unknown>> } = {},
  ) {
    super(
      'schema_invalid',
      `model response failed JSON schema validation: ${validationErrors.join('; ')}`,
      opts,
    );
    this.validationErrors = validationErrors;
  }
}