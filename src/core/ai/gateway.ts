/**
 * core/ai/gateway.ts：OpenAI-compatible ModelGateway。
 *
 * 协议：
 *   POST {base_url}/v1/chat/completions
 *   Authorization: Bearer {api_key}
 *   body: {
 *     model, messages: [{role, content}], temperature?, response_format?
 *   }
 *   resp: { choices: [{ message: { role, content } }] }
 *
 * 设计动机：
 *   - 业务层只调 ModelGateway.createModelGateway()，不直接耦合 OpenAI SDK；后续切换
 *     Azure / vLLM / LocalAI 等同协议厂商只需换 base_url 与 api_key。
 *   - 单一 fetch 边界：结构化请求、HTTP 错误、超时、JSON 解析失败都在此层归一化。
 *   - 每次调用都返回一份 audit metadata（ts / duration_ms / status / kind），便于上层
 *     写入 deployment_audit / pending_audit 的 extra_json。
 *   - 不引入「依赖注入容器」：测试用 fetchImpl 注入（node-fetch 兼容 fetch）即可。
 *
 * 责任链位置：
 *   - 上游：mcp/handlers.ts 的 device.draft
 *   - 下游：未来可接 summarize_audit / suggest_protocol 等所有 LLM 入口
 */

import {
  ModelProtocolError,
  ModelSchemaInvalidError,
  ModelUnavailableError,
} from './errors.js';

/** 配置：协议层契约；与 config/env.ts 的 MODEL_* 一致，但允许调用方按场景覆盖。 */
export interface ModelGatewayConfig {
  /** OpenAI-compatible 端点；空串视为「未配置」，调用时直接抛 ModelUnavailableError。 */
  base_url: string;
  /** API key；空串时仍发送（部分本地协议兼容 openai-compatible 但不强制鉴权）。 */
  api_key: string;
  /** 模型名（如 gpt-4o-mini / qwen2.5-7b / local-mock）。 */
  model: string;
  /** 单次请求超时（毫秒）；fetch AbortController 用。 */
  timeout_ms: number;
}

/** 消息体（OpenAI chat format）。 */
export interface ModelMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** 结构化输出声明（JSON schema 风格）；可选。 */
export interface ResponseFormat {
  /** 固定 'json_schema'。 */
  type: 'json_schema';
  /** 厂商透传；通常为 { name, schema, strict: true }。 */
  json_schema: {
    name: string;
    schema: Readonly<Record<string, unknown>>;
    strict?: boolean;
  };
}

export interface ChatCompletionRequest {
  messages: readonly ModelMessage[];
  temperature?: number;
  response_format?: ResponseFormat;
  /** 透传额外字段（如 max_tokens / top_p）。 */
  extra?: Readonly<Record<string, unknown>>;
}

/** 响应：解析后的 content（已剥离 OpenAI 包装）；content 为字符串。 */
export interface ChatCompletionResult {
  /** 解析后的 content 字符串（如果声明了 response_format，则已剥离 markdown 围栏）。 */
  content: string;
  /** 是否被解析为 JSON（声明了 response_format 时为 true）。 */
  parsed: boolean;
  /** 解析后的 JSON 对象（如果 response_format 是 json_schema 且解析成功）。 */
  parsed_json?: unknown;
  /** 审计元数据。 */
  audit: ModelCallAudit;
}

/** 单次调用的审计元数据（用于持久化到 deployment_audit / confirm queue）。 */
export interface ModelCallAudit {
  readonly ts: string;
  readonly duration_ms: number;
  readonly model: string;
  readonly base_url: string;
  readonly status: 'ok' | 'error';
  /** 与 errors.ts 的 ModelErrorKind 一致；ok 时为空。 */
  readonly error_kind?: string;
  readonly error_message?: string;
  readonly prompt_messages_count: number;
  readonly response_chars: number;
}

/** 调用元数据：超时 / fetch 不可达 / HTTP 非 2xx / JSON parse 等的合并输入。 */
export interface ModelGatewayDeps {
  /** 测试可注入 fetch；默认走全局 fetch（Node ≥ 18）。 */
  fetchImpl?: typeof fetch;
  /** 时钟；测试可注入 fake timers。 */
  now?: () => Date;
  /** performance.now() 的可注入版本；测试用 fake timers 时一并覆盖。 */
  performanceNow?: () => number;
}

/** 工厂：构造 ModelGateway。 */
export interface ModelGateway {
  readonly cfg: Readonly<ModelGatewayConfig>;
  /** 单次 chat completion。结构化输出走 response_format.json_schema。 */
  chatCompletion(req: ChatCompletionRequest): Promise<ChatCompletionResult>;
}

const DEFAULT_TIMEOUT_MS = 15_000;

function nowIso(now: () => Date): string {
  return now().toISOString();
}

/**
 * 校验 base_url 形态：必须以 http:// 或 https:// 开头；空串视为未配置。
 * 业务层调 chatCompletion 时若 base_url 为空直接抛 ModelUnavailableError，
 * 但构造期不强制（避免 config/env 加载期与启动期耦合）。
 */
function assertBaseUrlShape(base_url: string): void {
  if (base_url === '') return; // 未配置，调用期再抛
  if (!/^https?:\/\//i.test(base_url)) {
    throw new ModelUnavailableError(
      `MODEL_BASE_URL must start with http:// or https://; got: ${base_url.slice(0, 40)}`,
    );
  }
}

export function createModelGateway(
  cfg: ModelGatewayConfig,
  deps: ModelGatewayDeps = {},
): ModelGateway {
  assertBaseUrlShape(cfg.base_url);
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const nowFn = deps.now ?? (() => new Date());
  const perfNow = deps.performanceNow ?? (() => performance.now());

  if (typeof fetchImpl !== 'function') {
    throw new ModelUnavailableError(
      'global fetch is not available; provide deps.fetchImpl or run on Node >= 18',
    );
  }

  async function chatCompletion(req: ChatCompletionRequest): Promise<ChatCompletionResult> {
    const startedAt = perfNow();
    const ts = nowIso(nowFn);
    const promptCount = req.messages.length;

    // 0) 端点未配置：直接抛 ModelUnavailableError，不打网络。
    if (cfg.base_url === '') {
      const audit: ModelCallAudit = {
        ts,
        duration_ms: 0,
        model: cfg.model,
        base_url: cfg.base_url,
        status: 'error',
        error_kind: 'not_configured',
        error_message: 'MODEL_BASE_URL is empty; refusing to send request',
        prompt_messages_count: promptCount,
        response_chars: 0,
      };
      throw new ModelUnavailableError(audit.error_message ?? 'model not configured', {
        audit: { ...audit },
      });
    }

    // 1) 构造请求 URL：去掉 base_url 末尾的 / 再拼 /v1/chat/completions。
    const url = `${cfg.base_url.replace(/\/+$/, '')}/v1/chat/completions`;

    const body: Record<string, unknown> = {
      model: cfg.model,
      messages: req.messages.map((m) => ({ role: m.role, content: m.content })),
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      ...(req.response_format ? { response_format: req.response_format } : {}),
      ...(req.extra ?? {}),
    };

    // 2) AbortController：fetch + timeout 配套。
    const controller = new AbortController();
    const timeoutMs = cfg.timeout_ms > 0 ? cfg.timeout_ms : DEFAULT_TIMEOUT_MS;
    const timer = setTimeout(() => controller.abort(new Error('model gateway timeout')), timeoutMs);

    try {
      const resp = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(cfg.api_key ? { Authorization: `Bearer ${cfg.api_key}` } : {}),
          Accept: 'application/json',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      const duration_ms = Math.max(0, Math.round(perfNow() - startedAt));

      if (!resp.ok) {
        let upstreamSnippet = '';
        try {
          upstreamSnippet = (await resp.text()).slice(0, 200);
        } catch {
          // ignore
        }
        const err = new ModelProtocolError(
          resp.status,
          `model gateway HTTP ${resp.status}: ${upstreamSnippet}`,
        );
        throw Object.assign(err, {
          audit: {
            ts,
            duration_ms,
            model: cfg.model,
            base_url: cfg.base_url,
            status: 'error' as const,
            error_kind: 'protocol',
            error_message: err.message,
            prompt_messages_count: promptCount,
            response_chars: 0,
          },
        });
      }

      // 3) 解析响应：OpenAI 标准 { choices: [{ message: { content } }] }。
      let parsed: { choices?: Array<{ message?: { content?: string } }> };
      try {
        parsed = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> };
      } catch (e) {
        const err = new ModelProtocolError(
          resp.status,
          `model gateway returned invalid JSON: ${(e as Error).message}`,
        );
        throw Object.assign(err, {
          audit: {
            ts,
            duration_ms,
            model: cfg.model,
            base_url: cfg.base_url,
            status: 'error' as const,
            error_kind: 'protocol',
            error_message: err.message,
            prompt_messages_count: promptCount,
            response_chars: 0,
          },
        });
      }

      const content = parsed.choices?.[0]?.message?.content;
      if (typeof content !== 'string') {
        const err = new ModelProtocolError(
          resp.status,
          'model gateway response missing choices[0].message.content',
        );
        throw Object.assign(err, {
          audit: {
            ts,
            duration_ms,
            model: cfg.model,
            base_url: cfg.base_url,
            status: 'error' as const,
            error_kind: 'protocol',
            error_message: err.message,
            prompt_messages_count: promptCount,
            response_chars: 0,
          },
        });
      }

      // 4) 结构化输出：若声明了 json_schema，尝试剥离 markdown 围栏并解析 JSON。
      let parsedJson: unknown = undefined;
      let isParsed = false;
      if (req.response_format?.type === 'json_schema') {
        const stripped = stripCodeFence(content);
        try {
          parsedJson = JSON.parse(stripped);
          isParsed = true;
        } catch (e) {
          const err = new ModelSchemaInvalidError([
            `JSON parse failed: ${(e as Error).message}`,
          ]);
          throw Object.assign(err, {
            audit: {
              ts,
              duration_ms,
              model: cfg.model,
              base_url: cfg.base_url,
              status: 'error' as const,
              error_kind: 'schema_invalid',
              error_message: err.message,
              prompt_messages_count: promptCount,
              response_chars: content.length,
            },
          });
        }

        // 5) 基础 schema 校验：检查 required 字段是否齐全（仅校验最外层，不展开）。
        const required = Array.isArray(req.response_format.json_schema.schema.required)
          ? (req.response_format.json_schema.schema.required as readonly string[])
          : [];
        if (parsedJson && typeof parsedJson === 'object') {
          const missing = required.filter(
            (k) => !Object.prototype.hasOwnProperty.call(parsedJson as object, k),
          );
          if (missing.length > 0) {
            const err = new ModelSchemaInvalidError(
              missing.map((k) => `missing required field: ${k}`),
            );
            throw Object.assign(err, {
              audit: {
                ts,
                duration_ms,
                model: cfg.model,
                base_url: cfg.base_url,
                status: 'error' as const,
                error_kind: 'schema_invalid',
                error_message: err.message,
                prompt_messages_count: promptCount,
                response_chars: content.length,
              },
            });
          }
        }
      }

      return {
        content,
        parsed: isParsed,
        parsed_json: parsedJson,
        audit: {
          ts,
          duration_ms,
          model: cfg.model,
          base_url: cfg.base_url,
          status: 'ok',
          prompt_messages_count: promptCount,
          response_chars: content.length,
        },
      };
    } catch (e) {
      const duration_ms = Math.max(0, Math.round(perfNow() - startedAt));
      // 如果错误已经带 audit（来自内层抛出），保留；否则补一份。
      if (e && typeof e === 'object' && 'audit' in (e as Record<string, unknown>)) {
        throw e;
      }
      // AbortError 或 fetch 不可达 → ModelUnavailableError
      const isAbort = e instanceof Error && /abort/i.test(e.message);
      const err = new ModelUnavailableError(
        isAbort ? `model gateway timeout after ${timeoutMs}ms` : (e as Error).message,
        { cause: e },
      );
      throw Object.assign(err, {
        audit: {
          ts,
          duration_ms,
          model: cfg.model,
          base_url: cfg.base_url,
          status: 'error' as const,
          error_kind: isAbort ? 'timeout' : 'unreachable',
          error_message: err.message,
          prompt_messages_count: promptCount,
          response_chars: 0,
        },
      });
    } finally {
      clearTimeout(timer);
    }
  }

  return { cfg: { ...cfg }, chatCompletion };
}

/** 去掉 ```json ... ``` 围栏；其他文本原样返回。 */
function stripCodeFence(text: string): string {
  const m = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/);
  if (m && typeof m[1] === 'string') return m[1].trim();
  return text.trim();
}