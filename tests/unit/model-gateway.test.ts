/**
 * tests/unit/model-gateway.test.ts：ModelGateway 单元测试。
 *
 * 覆盖 T14 验收（4 用例）：
 *   1) 成功：mock fetch 返回合法 OpenAI 响应 → result.content / parsed_json 正确；
 *      audit 包含 status='ok' + duration_ms + response_chars。
 *   2) 超时：mock fetch 触发 AbortController → 抛 ModelUnavailableError(kind=timeout)。
 *   3) 不可达：mock fetch reject → 抛 ModelUnavailableError(kind=unreachable)；audit 记录。
 *   4) 审计日志：每次调用 result.audit 都被返回；base_url / model / ts / duration_ms 完整。
 *
 * 测试策略：
 *   - 用 deps.fetchImpl 注入 mock fetch；不依赖真实网络。
 *   - 用 AbortController + 自定义 timeout 测试超时分支。
 *   - 不引入第三方 fetch mock 库（保持依赖精简）。
 */

import { describe, expect, it } from 'vitest';

import { createModelGateway } from '../../src/core/ai/gateway.js';
import {
  ModelProtocolError,
  ModelSchemaInvalidError,
  ModelUnavailableError,
} from '../../src/core/ai/errors.js';

const CFG_BASE = {
  base_url: 'http://127.0.0.1:9999/v1',
  api_key: 'sk-test',
  model: 'mock-model',
  timeout_ms: 200,
};

/** 构造一个返回 OK + 合法 OpenAI 响应的 fetch mock。 */
function okFetch(content: string): typeof fetch {
  return (async (_url: string, _init: RequestInit) => {
    return new Response(
      JSON.stringify({
        choices: [{ message: { role: 'assistant', content } }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as unknown as typeof fetch;
}

describe('ModelGateway — successful call', () => {
  it('parses content + populates audit metadata', async () => {
    const gw = createModelGateway(CFG_BASE, { fetchImpl: okFetch('hello world') });
    const res = await gw.chatCompletion({
      messages: [{ role: 'user', content: 'ping' }],
    });
    expect(res.content).toBe('hello world');
    expect(res.parsed).toBe(false);
    expect(res.audit.status).toBe('ok');
    expect(res.audit.model).toBe('mock-model');
    expect(res.audit.base_url).toBe(CFG_BASE.base_url);
    expect(res.audit.prompt_messages_count).toBe(1);
    expect(res.audit.response_chars).toBe('hello world'.length);
    expect(res.audit.duration_ms).toBeGreaterThanOrEqual(0);
    expect(res.audit.ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('parses JSON response when response_format declares json_schema', async () => {
    const gw = createModelGateway(CFG_BASE, {
      fetchImpl: okFetch('```json\n{"asset_id":"EQ-2024-0001","reasoning":"ok"}\n```'),
    });
    const res = await gw.chatCompletion({
      messages: [{ role: 'user', content: 'draft' }],
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: 'proto',
          schema: { type: 'object', required: ['asset_id'], properties: { asset_id: { type: 'string' } } },
          strict: true,
        },
      },
    });
    expect(res.parsed).toBe(true);
    expect(res.parsed_json).toEqual({ asset_id: 'EQ-2024-0001', reasoning: 'ok' });
  });
});

describe('ModelGateway — structured output failures', () => {
  it('throws ModelSchemaInvalidError when JSON missing required fields', async () => {
    const gw = createModelGateway(CFG_BASE, {
      fetchImpl: okFetch('{"foo":"bar"}'),
    });
    await expect(
      gw.chatCompletion({
        messages: [{ role: 'user', content: 'draft' }],
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: 'proto',
            schema: {
              type: 'object',
              required: ['asset_id', 'model'],
              properties: {
                asset_id: { type: 'string' },
                model: { type: 'string' },
              },
            },
            strict: true,
          },
        },
      }),
    ).rejects.toBeInstanceOf(ModelSchemaInvalidError);
  });

  it('throws ModelProtocolError on HTTP 500', async () => {
    const gw = createModelGateway(CFG_BASE, {
      fetchImpl: (async () =>
        new Response('upstream is down', { status: 500 })) as unknown as typeof fetch,
    });
    await expect(
      gw.chatCompletion({ messages: [{ role: 'user', content: 'x' }] }),
    ).rejects.toBeInstanceOf(ModelProtocolError);
  });

  it('throws ModelProtocolError on invalid JSON response', async () => {
    const gw = createModelGateway(CFG_BASE, {
      fetchImpl: (async () =>
        new Response('<html>bad gateway</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        })) as unknown as typeof fetch,
    });
    await expect(
      gw.chatCompletion({ messages: [{ role: 'user', content: 'x' }] }),
    ).rejects.toBeInstanceOf(ModelProtocolError);
  });
});

describe('ModelGateway — unreachable / timeout / not-configured', () => {
  it('throws ModelUnavailableError when fetch rejects (unreachable)', async () => {
    const gw = createModelGateway(CFG_BASE, {
      fetchImpl: (async () => {
        throw new TypeError('fetch failed: ECONNREFUSED');
      }) as unknown as typeof fetch,
    });
    let captured: ModelUnavailableError | null = null;
    try {
      await gw.chatCompletion({ messages: [{ role: 'user', content: 'x' }] });
    } catch (e) {
      captured = e as ModelUnavailableError;
    }
    expect(captured).toBeInstanceOf(ModelUnavailableError);
    expect(captured!.audit.status).toBe('error');
    expect(captured!.audit.error_kind).toBe('unreachable');
    expect(captured!.audit.model).toBe('mock-model');
  });

  it('throws ModelUnavailableError(timeout) when fetch aborts', async () => {
    const gw = createModelGateway(
      { ...CFG_BASE, timeout_ms: 30 },
      {
        fetchImpl: (async (_url: string, init: RequestInit) => {
          // 监听 abort signal，触发后 reject
          return await new Promise<Response>((_resolve, reject) => {
            const signal = init.signal;
            if (!signal) {
              reject(new Error('no signal'));
            } else {
              signal.addEventListener('abort', () => {
                reject(new Error('aborted'));
              });
            }
          });
        }) as unknown as typeof fetch,
      },
    );
    let captured: ModelUnavailableError | null = null;
    try {
      await gw.chatCompletion({ messages: [{ role: 'user', content: 'x' }] });
    } catch (e) {
      captured = e as ModelUnavailableError;
    }
    expect(captured).toBeInstanceOf(ModelUnavailableError);
    expect(captured!.audit.error_kind).toBe('timeout');
  });

  it('throws ModelUnavailableError(not_configured) when base_url is empty', async () => {
    const gw = createModelGateway({ ...CFG_BASE, base_url: '' });
    let captured: ModelUnavailableError | null = null;
    try {
      await gw.chatCompletion({ messages: [{ role: 'user', content: 'x' }] });
    } catch (e) {
      captured = e as ModelUnavailableError;
    }
    expect(captured).toBeInstanceOf(ModelUnavailableError);
    expect(captured!.audit.error_kind).toBe('not_configured');
    expect(captured!.audit.base_url).toBe('');
  });

  it('throws ModelUnavailableError on construction when base_url malformed', () => {
    expect(() =>
      createModelGateway({ ...CFG_BASE, base_url: 'not-a-url' }),
    ).toThrow(/MODEL_BASE_URL/);
  });
});

describe('ModelGateway — audit metadata coverage', () => {
  it('records every call with ts + duration_ms + response_chars', async () => {
    const captured: Array<{ url: string; init: RequestInit }> = [];
    const gw = createModelGateway(CFG_BASE, {
      fetchImpl: (async (url: string, init: RequestInit) => {
        captured.push({ url, init });
        return new Response(
          JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'abc' } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as unknown as typeof fetch,
    });
    const res = await gw.chatCompletion({
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'usr' },
      ],
    });
    expect(res.audit.status).toBe('ok');
    expect(res.audit.prompt_messages_count).toBe(2);
    expect(res.audit.response_chars).toBe(3);
    expect(res.audit.duration_ms).toBeGreaterThanOrEqual(0);
    expect(captured.length).toBe(1);
    const capturedReq = captured[0]!;
    // request URL must end with /v1/chat/completions
    expect(capturedReq.url).toBe(`${CFG_BASE.base_url}/v1/chat/completions`);
    // request headers should include Authorization
    const headers = capturedReq.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${CFG_BASE.api_key}`);
  });
});