import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiChannel } from './settings';
import * as context from '@/st/context';
import type { STContext } from '@/st/context';
import { ApiError, GENERATE_URL, requestCompletion, type ChatMsg, type ResponseInfo, type SentInfo } from './client';

// 摘要失败诊断用的只读观察：带不带观察器，发出的请求、返回值和报错都完全一样。
const channel: ApiChannel = {
  id: 'observe-test', name: '测试渠道', url: 'https://example.invalid/v1', key: 'k',
  model: 'mock', temperature: 1, maxTokens: 1024, timeoutSec: 5,
  stream: false, prefill: true, excludeParams: [], reasoningEffort: '',
};
const messages: ChatMsg[] = [{ role: 'user', content: 'hello' }];
const SENT: SentInfo = { messages: 1, prefill: false, maxTokens: 1024, params: [], excluded: [], effort: '', effortSent: '' };
const sse = (...chunks: unknown[]) => chunks.map(c => `data: ${typeof c === 'string' ? c : JSON.stringify(c)}`).join('\n\n') + '\n\n';
const completion = (content: string, finish = 'stop') => () => Response.json({ choices: [{ message: { content }, finish_reason: finish }] });

type Outcome = { value: string } | { error: Record<string, unknown> };
async function settle(promise: Promise<string>): Promise<Outcome> {
  try {
    return { value: await promise };
  } catch (error) {
    // 报错按名称、文字和自带字段（种类、状态码、说明、半截内容等）比较
    return { error: error instanceof Error ? { ...error, name: error.name, message: error.message, isApiError: error instanceof ApiError } : { thrown: String(error) } };
  }
}

/** 同一种回复：先不带观察器请求一次，再带观察器请求一次。 */
async function compare(make: () => Response, ch: ApiChannel = channel, msgs: ChatMsg[] = messages) {
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => make());
  vi.stubGlobal('fetch', fetchMock);
  const seen: ResponseInfo[] = [];
  const plain = await settle(requestCompletion(ch, msgs));
  const observed = await settle(requestCompletion(ch, msgs, { onResponse: info => seen.push({ ...info }) }));
  const sent = fetchMock.mock.calls.map(([url, init]) => ({ url, method: init?.method, headers: init?.headers, body: init?.body }));
  expect(sent).toHaveLength(2);
  expect(sent[1]).toEqual(sent[0]);
  expect(sent[0].url).toBe(GENERATE_URL);
  expect(observed).toEqual(plain);
  return { plain, seen, body: JSON.parse(String(sent[0].body)) };
}

beforeEach(() => {
  vi.spyOn(context, 'getContext').mockReturnValue({
    getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'csrf' }),
  } as unknown as STContext);
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected fetch')));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('请求的只读观察', () => {
  it('非流式成功：发出前、收到响应、读完回复各通知一次；只有请求设置、状态码、结束原因和长度，没有内容', async () => {
    const { plain, seen } = await compare(completion('你好'));
    expect(plain).toEqual({ value: '你好' });
    expect(seen).toEqual([
      { stream: false, sent: SENT },
      { stream: false, status: 200 },
      { stream: false, status: 200, finishReason: 'stop', sawReasoning: false, textChars: 2 },
    ]);
  });

  it('输出 token 数和有没有思考内容照服务商报的写', async () => {
    const { seen } = await compare(() => Response.json({
      choices: [{ message: { content: '你好', reasoning_content: '想一想' }, finish_reason: 'stop' }],
      usage: { completion_tokens: 33 },
    }));
    expect(seen.at(-1)).toEqual({ stream: false, status: 200, finishReason: 'stop', outputTokens: 33, sawReasoning: true, textChars: 2 });
  });

  it('流式成功：结束原因取自最后一段，流以 [DONE] 结束', async () => {
    const { plain, seen } = await compare(() => new Response(sse(
      { choices: [{ delta: { reasoning_content: '想' } }] },
      { choices: [{ delta: { content: '你' } }] },
      { choices: [{ delta: { content: '好' }, finish_reason: 'stop' }], usage: { completion_tokens: 5 } },
      '[DONE]')), { ...channel, stream: true });
    expect(plain).toEqual({ value: '你好' });
    expect(seen).toEqual([
      { stream: true, sent: SENT },
      { stream: true, status: 200 },
      { stream: true, status: 200, finishReason: 'stop', outputTokens: 5, sawReasoning: true, textChars: 2, streamEnd: 'done' },
    ]);
  });

  it('流式：没收到 [DONE] 就断了、[DONE] 后面没有换行、不是 SSE 而是整段 JSON，三种分得开', async () => {
    const eof = await compare(() => new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: '{"summary":"写' } }] })}\n\n`), { ...channel, stream: true });
    expect(eof.plain).toMatchObject({ value: '{"summary":"写' });
    expect(eof.seen.at(-1)).toEqual({ stream: true, status: 200, sawReasoning: false, textChars: 13, streamEnd: 'eof' });

    const tail = await compare(() => new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: '好' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]`), { ...channel, stream: true });
    expect(tail.plain).toEqual({ value: '好' });
    expect(tail.seen.at(-1)).toMatchObject({ finishReason: 'stop', streamEnd: 'done' });

    const whole = await compare(completion('整段'), { ...channel, stream: true });
    expect(whole.plain).toEqual({ value: '整段' });
    expect(whole.seen.at(-1)).toEqual({ stream: true, status: 200, finishReason: 'stop', sawReasoning: false, textChars: 2, streamEnd: 'json' });
  });

  it('截断和审核：报错不变，观察到结束原因和收到的长度', async () => {
    const truncated = await compare(completion('{"summary":"写到一半', 'length'));
    expect(truncated.plain).toMatchObject({ error: { kind: 'truncated', partial: '{"summary":"写到一半' } });
    expect(truncated.seen.at(-1)).toEqual({ stream: false, status: 200, finishReason: 'length', sawReasoning: false, textChars: 16 });
    const filtered = await compare(completion('', 'content_filter'));
    expect(filtered.plain).toMatchObject({ error: { kind: 'filtered' } });
    expect(filtered.seen.at(-1)).toEqual({ stream: false, status: 200, finishReason: 'content_filter', sawReasoning: false, textChars: 0 });
  });

  it('HTTP 错误、酒馆包装的错误、不是 JSON 的响应体：报错不变，只观察到状态码', async () => {
    const limited = await compare(() => new Response('{"error":{"message":"rate limited"}}', { status: 429, statusText: 'Too Many Requests' }));
    expect(limited.plain).toMatchObject({ error: { status: 429 } });
    expect(limited.seen).toEqual([{ stream: false, sent: SENT }, { stream: false, status: 429 }]);
    const wrapped = await compare(() => Response.json({ error: { message: 'Unauthorized' } }));
    expect(wrapped.plain).toMatchObject({ error: { status: 401 } });
    expect(wrapped.seen).toEqual([{ stream: false, sent: SENT }, { stream: false, status: 200 }]);
    const html = await compare(() => new Response('<html>gateway</html>', { status: 200 }));
    expect(html.plain).toMatchObject({ error: { isApiError: true } });
    expect(html.seen).toEqual([{ stream: false, sent: SENT }, { stream: false, status: 200 }]);
  });

  it('连不上：报错不变，只有发出前的一次通知', async () => {
    const { plain, seen } = await compare(() => { throw new TypeError('Failed to fetch'); });
    expect(plain).toMatchObject({ error: { isApiError: true } });
    expect(seen).toEqual([{ stream: false, sent: SENT }]);
  });

  it('发出的请求设置：预填充、最大输出（含自定义请求体里改的）、自定义参数名、排除参数、思考强度，都和实际发出的一致', async () => {
    const withPrefill: ChatMsg[] = [...messages, { role: 'assistant', content: '<thinking>' }];
    const custom = { ...channel, customBody: 'top_k: 20\nmax_tokens: 2048', excludeParams: [' presence_penalty ', ''], reasoningEffort: ' high ' } as ApiChannel;
    const a = await compare(completion('你好'), custom, withPrefill);
    // 思考强度生成的 reasoning_effort 也在 custom_include_body 里，但不算自定义参数
    expect(a.seen[0]).toEqual({ stream: false, sent: { messages: 2, prefill: true, maxTokens: 2048, params: ['top_k', 'max_tokens'], excluded: ['presence_penalty'], effort: 'high', effortSent: 'high' } });
    expect(a.body.messages).toHaveLength(2);
    expect(JSON.parse(a.body.custom_include_body)).toEqual({ reasoning_effort: 'high', top_k: 20, max_tokens: 2048 });

    // 关掉预填充时末尾那条不发，观察到的也是不发
    const b = await compare(completion('你好'), { ...channel, prefill: false }, withPrefill);
    expect(b.seen[0]).toEqual({ stream: false, sent: { ...SENT, messages: 1, prefill: false } });
    expect(b.body.messages).toHaveLength(1);

    // 排除了 max_tokens：请求里没有，观察到的最大输出也是没有
    const c = await compare(completion('你好'), { ...channel, excludeParams: ['max_tokens'] });
    expect(c.seen[0]).toEqual({ stream: false, sent: { ...SENT, maxTokens: undefined, excluded: ['max_tokens'] } });
    expect(c.seen[0].sent?.maxTokens).toBeUndefined();
    expect(c.body.max_tokens).toBeUndefined();

    // 自定义请求体里另写了 reasoning_effort：实际发出的以它为准，它也算自定义参数
    const d = await compare(completion('你好'), { ...channel, customBody: 'reasoning_effort: low', reasoningEffort: 'high' } as ApiChannel);
    expect(d.seen[0].sent).toMatchObject({ params: ['reasoning_effort'], effort: 'high', effortSent: 'low' });
    expect(JSON.parse(d.body.custom_include_body)).toEqual({ reasoning_effort: 'low' });

    // 思考强度被排除：没有发出
    const e = await compare(completion('你好'), { ...channel, excludeParams: ['reasoning_effort'], reasoningEffort: 'high' });
    expect(e.seen[0].sent).toMatchObject({ params: [], effort: 'high', effortSent: '' });
    expect(e.body.custom_include_body).toBeUndefined();
  });

  it('观察器自己出错不影响请求的结果和报错', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => completion('你好')());
    vi.stubGlobal('fetch', fetchMock);
    const broken = vi.fn(() => { throw new Error('诊断出错'); });
    await expect(requestCompletion(channel, messages, { onResponse: broken })).resolves.toBe('你好');
    expect(broken).toHaveBeenCalledTimes(3);
    fetchMock.mockImplementation(async () => new Response('', { status: 503, statusText: 'Service Unavailable' }));
    const plain = await settle(requestCompletion(channel, messages));
    expect(await settle(requestCompletion(channel, messages, { onResponse: broken }))).toEqual(plain);
    // 流式也一样
    fetchMock.mockImplementation(async () => new Response(sse({ choices: [{ delta: { content: '好' }, finish_reason: 'stop' }] }, '[DONE]')));
    await expect(requestCompletion({ ...channel, stream: true }, messages, { onResponse: broken })).resolves.toBe('好');
  });
});
