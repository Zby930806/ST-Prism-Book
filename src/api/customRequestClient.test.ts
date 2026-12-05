import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiChannel } from './settings';
import * as context from '@/st/context';
import type { STContext } from '@/st/context';
import { ApiError, buildRequestBody, fetchModels, requestCompletion, testChannel } from './client';

// 自定义请求头、请求体怎样进到发给酒馆的请求里：走哪条分支、与密钥和思考强度怎么合并、谁盖过谁，以及填错时不发请求。
const channel: ApiChannel = {
  id: 'ch1', name: '测试渠道', url: 'https://api.example.com', key: 'k', model: 'm', temperature: 1, maxTokens: 1024,
  timeoutSec: 60, stream: false, prefill: false, excludeParams: [], reasoningEffort: '',
};
const msgs = [{ role: 'user' as const, content: 'hi' }];
const build = (over: Partial<ApiChannel> = {}) => buildRequestBody({ ...channel, ...over }, msgs, 'https://api.example.com/v1', false);
const included = (body: Record<string, unknown>, key: 'custom_include_headers' | 'custom_include_body') => JSON.parse(body[key] as string);
const common = { model: 'm', messages: msgs, temperature: 1, max_tokens: 1024, stream: false, tool_choice: 'none', presence_penalty: 0, frequency_penalty: 0 };
const caught = (run: () => unknown): ApiError => {
  try { run(); } catch (e) { return e as ApiError; }
  throw new Error('没有抛出错误');
};

describe('请求体的组装', () => {
  it('两项都留空（包括只有空白、只有注释）：请求与加这个功能之前逐字相同', () => {
    const plain = '{"chat_completion_source":"openai","reverse_proxy":"https://api.example.com/v1","proxy_password":"k","model":"m","messages":[{"role":"user","content":"hi"}],"temperature":1,"max_tokens":1024,"stream":false,"tool_choice":"none","presence_penalty":0,"frequency_penalty":0}';
    expect(JSON.stringify(build())).toBe(plain);
    expect(JSON.stringify(build({ customHeaders: '', customBody: '' }))).toBe(plain);
    expect(JSON.stringify(build({ customHeaders: '  \n', customBody: '\n# 只有注释\n' }))).toBe(plain);
    expect(JSON.stringify(build({ customHeaders: undefined, customBody: undefined }))).toBe(plain);
  });

  it('只设了思考强度的渠道：请求与加这个功能之前逐字相同', () => {
    expect(JSON.stringify(build({ reasoningEffort: 'high' }))).toBe(
      '{"chat_completion_source":"custom","custom_url":"https://api.example.com/v1","custom_include_headers":"{\\"Authorization\\":\\"Bearer k\\"}","custom_include_body":"{\\"reasoning_effort\\":\\"high\\"}","model":"m","messages":[{"role":"user","content":"hi"}],"temperature":1,"max_tokens":1024,"stream":false,"tool_choice":"none","presence_penalty":0,"frequency_penalty":0}',
    );
  });

  it('只填了请求头：改走 custom 源，密钥仍由 Authorization 带上，不发 custom_include_body', () => {
    const body = build({ customHeaders: 'X-Title: MyApp\nHTTP-Referer: https://example.com' });
    expect(body).toEqual({
      chat_completion_source: 'custom',
      custom_url: 'https://api.example.com/v1',
      custom_include_headers: JSON.stringify({ Authorization: 'Bearer k', 'X-Title': 'MyApp', 'HTTP-Referer': 'https://example.com' }),
      ...common,
    });
    expect(body).not.toHaveProperty('custom_include_body');
    expect(body).not.toHaveProperty('proxy_password');
    expect(body).not.toHaveProperty('reverse_proxy');
  });

  it('只填了请求体：改走 custom 源，参数带着类型放进 custom_include_body', () => {
    const body = build({ customBody: 'top_p: 0.9\nenable_thinking: false\nthinking: {"type": "disabled"}\nservice_tier: flex' });
    expect(body.chat_completion_source).toBe('custom');
    expect(included(body, 'custom_include_headers')).toEqual({ Authorization: 'Bearer k' });
    expect(included(body, 'custom_include_body')).toEqual({ top_p: 0.9, enable_thinking: false, thinking: { type: 'disabled' }, service_tier: 'flex' });
    // 顶层的常规字段照旧
    expect(body).toMatchObject(common);
  });

  it('与思考强度一起用：两样都放进 custom_include_body；自己写了 reasoning_effort 时以写的为准', () => {
    expect(included(build({ reasoningEffort: 'high', customBody: 'top_p: 0.9' }), 'custom_include_body')).toEqual({ reasoning_effort: 'high', top_p: 0.9 });
    expect(included(build({ reasoningEffort: 'high', customBody: 'reasoning_effort: low' }), 'custom_include_body')).toEqual({ reasoning_effort: 'low' });
  });

  it('自己写了 Authorization（大小写不限）：替换按密钥生成的那一个，不会出现两个', () => {
    for (const name of ['Authorization', 'authorization', 'AUTHORIZATION']) {
      const headers = included(build({ customHeaders: `${name}: Token abc\nX-Other: 1` }), 'custom_include_headers');
      expect(headers).toEqual({ Authorization: 'Token abc', 'X-Other': '1' });
    }
  });

  it('没填密钥、靠别的请求头认证时仍带一个空的 Authorization：盖掉酒馆自己保存的 Custom 密钥', () => {
    expect(included(build({ key: '', customHeaders: 'x-api-key: abc' }), 'custom_include_headers')).toEqual({ Authorization: 'Bearer ', 'x-api-key': 'abc' });
  });

  it('密钥和请求头的值里有 YAML 的特殊字符时照样完整带上（靠 JSON.stringify 转义）', () => {
    const key = 'sk-a:b#c{d}e*f "g"';
    const value = `a: b #c {d} [e] "f" 'g' | > & * ! % @`;
    const text = build({ key, customHeaders: `X-Odd: ${value}` }).custom_include_headers as string;
    expect(JSON.parse(text)).toEqual({ Authorization: `Bearer ${key}`, 'X-Odd': value });
  });

  it('自定义请求体里写了温度、最大输出：顶层照旧发，写的放进 custom_include_body（酒馆把它铺在后面，同名以它为准）', () => {
    const body = build({ customBody: 'temperature: 0.2\nmax_tokens: 4096' });
    expect(body).toMatchObject({ temperature: 1, max_tokens: 1024 });
    expect(included(body, 'custom_include_body')).toEqual({ temperature: 0.2, max_tokens: 4096 });
  });

  it('「排除参数」对自定义请求体里的同名参数同样生效，对请求头不生效', () => {
    const body = build({ excludeParams: ['temperature', ' top_p '], customHeaders: 'temperature: x', customBody: 'top_p: 0.9\ntemperature: 0.2\ntop_k: 20' });
    expect(body.temperature).toBeUndefined();
    expect(included(body, 'custom_include_body')).toEqual({ top_k: 20 });
    expect(included(body, 'custom_include_headers')).toEqual({ Authorization: 'Bearer k', temperature: 'x' });
  });

  it('自定义请求体里的参数全被排除、别的也没设：回到 openai 源', () => {
    const body = build({ excludeParams: ['top_p'], customBody: 'top_p: 0.9' });
    expect(body.chat_completion_source).toBe('openai');
    expect(body).not.toHaveProperty('custom_include_body');
    expect(body).toMatchObject({ reverse_proxy: 'https://api.example.com/v1', proxy_password: 'k' });
  });

  it.each([
    ['请求头', { customHeaders: 'X-Title MyApp' }, '「测试渠道」的自定义请求头填写有误', '第 1 行没有写成「名称: 值」'],
    ['请求体', { customBody: 'top_p: 0.9\nthinking: {type: disabled}' }, '「测试渠道」的自定义请求体填写有误', '第 2 行：thinking 的值不是合法的 JSON'],
    ['不能设置的参数', { customBody: 'stream: true' }, '「测试渠道」的自定义请求体填写有误', '不能设置 stream'],
    ['不能设置的请求头', { customHeaders: 'Host: a.example' }, '「测试渠道」的自定义请求头填写有误', '请求头 Host 由酒馆自动填写'],
  ])('%s填错：抛出配置错误，写明是哪个渠道的哪一段、错在哪', (_name, over, title, hint) => {
    const error = caught(() => build(over));
    expect(error).toBeInstanceOf(ApiError);
    expect(error.kind).toBe('config');
    expect(error.title).toBe(title);
    expect(error.hint).toContain(hint);
    expect(error.hint).toContain('请在该 API 的设置里改正后重试');
  });

  it('渠道没有名字时用「未命名渠道」', () => {
    expect(caught(() => build({ name: '', customBody: 'oops' })).title).toBe('「未命名渠道」的自定义请求体填写有误');
  });
});

describe('带自定义项发请求', () => {
  const fetchMock = vi.fn<typeof fetch>();
  beforeEach(() => {
    fetchMock.mockReset();
    vi.spyOn(context, 'getContext').mockReturnValue({ getRequestHeaders: () => ({ 'Content-Type': 'application/json' }) } as unknown as STContext);
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  const sentBody = () => JSON.parse(fetchMock.mock.calls[0][1]?.body as string);
  const reply = (content: string, finish = 'stop') => Response.json({ choices: [{ message: { content }, finish_reason: finish }] });

  it('请求头和请求体随补全请求发给酒馆的转发接口', async () => {
    fetchMock.mockResolvedValue(reply('好的'));
    const sent = { ...channel, customHeaders: 'X-Title: MyApp', customBody: '{"enable_thinking": false}' };
    expect(await requestCompletion(sent, msgs)).toBe('好的');
    expect(fetchMock.mock.calls[0][0]).toBe('/api/backends/chat-completions/generate');
    const body = sentBody();
    expect(body).toMatchObject({ chat_completion_source: 'custom', custom_url: 'https://api.example.com/v1', ...common });
    expect(JSON.parse(body.custom_include_headers)).toEqual({ Authorization: 'Bearer k', 'X-Title': 'MyApp' });
    expect(JSON.parse(body.custom_include_body)).toEqual({ enable_thinking: false });
  });

  it('填写有误时不发请求', async () => {
    await expect(requestCompletion({ ...channel, customBody: 'model: other' }, msgs)).rejects.toMatchObject({ kind: 'config', title: '「测试渠道」的自定义请求体填写有误' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('回复被截断时报的「当前最大输出」是实际发给服务商的那个数', async () => {
    const truncated = async (over: Partial<ApiChannel>) => {
      fetchMock.mockResolvedValueOnce(reply('写到一半', 'length'));
      return requestCompletion({ ...channel, ...over }, msgs).then(() => { throw new Error('应当报截断'); }, (e: ApiError) => e);
    };
    expect((await truncated({})).hint).toContain('当前最大输出是 1024 tokens');
    expect((await truncated({ customBody: 'max_tokens: 256' })).hint).toContain('当前最大输出是 256 tokens');
    // 写成文字的不算数，仍按渠道的最大输出说明
    expect((await truncated({ customBody: 'max_tokens: "256"' })).hint).toContain('当前最大输出是 1024 tokens');
    // 被「排除参数」去掉时不报具体数字
    const excluded = await truncated({ customBody: 'max_tokens: 256', excludeParams: ['max_tokens'] });
    expect(excluded.hint).not.toContain('当前最大输出是');
    expect(excluded.detail).toContain('最大输出未发送');
  });

  it('测试渠道：填写有误时测试不通过，并说明原因', async () => {
    const result = await testChannel({ ...channel, customHeaders: '标题: x' });
    expect(result.ok).toBe(false);
    expect(result.message).toContain('「测试渠道」的自定义请求头填写有误');
    expect(result.message).toContain('请求头名称「标题」不能使用');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('测试渠道：带着自定义项发测试请求', async () => {
    fetchMock.mockResolvedValue(reply('ok'));
    const result = await testChannel({ ...channel, url: 'https://api.example.com/v1', customHeaders: 'X-Title: MyApp', customBody: 'top_p: 0.5' });
    expect(result.ok).toBe(true);
    expect(JSON.parse(sentBody().custom_include_headers)).toEqual({ Authorization: 'Bearer k', 'X-Title': 'MyApp' });
    expect(JSON.parse(sentBody().custom_include_body)).toEqual({ top_p: 0.5 });
  });
});

describe('拉取模型列表', () => {
  const fetchMock = vi.fn<typeof fetch>();
  beforeEach(() => {
    fetchMock.mockReset().mockImplementation(async () => Response.json({ data: [{ id: 'model-a' }] }));
    vi.spyOn(context, 'getContext').mockReturnValue({ getRequestHeaders: () => ({ 'Content-Type': 'application/json' }) } as unknown as STContext);
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  const source = { url: 'https://notes.example', key: 'notes-key', timeoutSec: 5, name: '双子札记独立 API' };
  const sentBody = () => fetchMock.mock.calls[0][1]?.body as string;

  it('没填请求头（包括只有空白）：请求与以前相同', async () => {
    const plain = JSON.stringify({ chat_completion_source: 'openai', reverse_proxy: 'https://notes.example/v1', proxy_password: 'notes-key' });
    await fetchModels(source);
    expect(sentBody()).toBe(plain);
    fetchMock.mockClear();
    await fetchModels({ ...source, customHeaders: ' \n' });
    expect(sentBody()).toBe(plain);
  });

  it('填了请求头：改走 custom 源把它们带上，密钥放在 Authorization 里', async () => {
    expect(await fetchModels({ ...source, customHeaders: 'X-Title: MyApp' })).toEqual(['model-a']);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/backends/chat-completions/status');
    expect(JSON.parse(sentBody())).toEqual({
      chat_completion_source: 'custom', custom_url: 'https://notes.example/v1',
      custom_include_headers: JSON.stringify({ Authorization: 'Bearer notes-key', 'X-Title': 'MyApp' }),
    });
  });

  it('自己写了 Authorization 时用写的', async () => {
    await fetchModels({ ...source, customHeaders: 'authorization: Token abc' });
    expect(JSON.parse(JSON.parse(sentBody()).custom_include_headers)).toEqual({ Authorization: 'Token abc' });
  });

  it('请求头填错时不发请求，并说明是哪个 API 的请求头', async () => {
    await expect(fetchModels({ ...source, customHeaders: 'X-Title' })).rejects.toMatchObject({ kind: 'config', title: '「双子札记独立 API」的自定义请求头填写有误' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('只看请求头：自定义请求体填错不影响拉取模型列表', async () => {
    const withBody = { ...source, customBody: 'oops' } as typeof source;
    expect(await fetchModels(withBody)).toEqual(['model-a']);
  });
});

describe('思考强度与「排除参数」：先合并，再排除', () => {
  const fetchMock = vi.fn<typeof fetch>();
  beforeEach(() => {
    fetchMock.mockReset();
    vi.spyOn(context, 'getContext').mockReturnValue({ getRequestHeaders: () => ({ 'Content-Type': 'application/json' }) } as unknown as STContext);
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('思考强度 high、自定义请求体 reasoning_effort: low、排除 reasoning_effort：哪里都不带 reasoning_effort，与清空思考强度时逐字相同', () => {
    const over = { reasoningEffort: 'high', customBody: 'reasoning_effort: low', excludeParams: ['reasoning_effort'] };
    const text = JSON.stringify(build(over));
    expect(text).not.toContain('reasoning_effort');
    expect(text).toBe(JSON.stringify(build({ ...over, reasoningEffort: '' })));
  });

  it('排除了 reasoning_effort 时，不论思考强度、自定义请求体、请求头怎么填，请求都与清空思考强度时逐字相同', () => {
    for (const reasoningEffort of ['low', 'high', '我自己的档位'])
      for (const customBody of ['', 'reasoning_effort: low', 'top_k: 20', 'reasoning_effort: low\ntop_k: 20'])
        for (const customHeaders of ['', 'X-Title: MyApp'])
          for (const excludeParams of [['reasoning_effort'], [' reasoning_effort ', 'temperature']]) {
            const over = { reasoningEffort, customBody, customHeaders, excludeParams };
            expect(JSON.stringify(build(over)), JSON.stringify(over)).toBe(JSON.stringify(build({ ...over, reasoningEffort: '' })));
          }
  });

  it('只设了思考强度又排除了它：回到 openai 源；填了请求头时仍走 custom 源，但不发 custom_include_body', () => {
    expect(build({ reasoningEffort: 'high', excludeParams: ['reasoning_effort'] }).chat_completion_source).toBe('openai');
    const body = build({ reasoningEffort: 'high', excludeParams: ['reasoning_effort'], customHeaders: 'X-Title: MyApp' });
    expect(body.chat_completion_source).toBe('custom');
    expect(included(body, 'custom_include_headers')).toEqual({ Authorization: 'Bearer k', 'X-Title': 'MyApp' });
    expect(body).not.toHaveProperty('custom_include_body');
  });

  it('没有排除 reasoning_effort 时照旧：下拉的值照发，自定义请求体里写的盖过它，排除别的参数不影响它', () => {
    expect(included(build({ reasoningEffort: 'high' }), 'custom_include_body')).toEqual({ reasoning_effort: 'high' });
    expect(included(build({ reasoningEffort: 'high', customBody: 'reasoning_effort: low\ntop_k: 20', excludeParams: ['top_k'] }), 'custom_include_body')).toEqual({ reasoning_effort: 'low' });
    const body = build({ reasoningEffort: 'high', excludeParams: ['temperature'] });
    expect(body.temperature).toBeUndefined();
    expect(included(body, 'custom_include_body')).toEqual({ reasoning_effort: 'high' });
  });

  it('经 requestCompletion 发给酒馆的请求里同样不带', async () => {
    fetchMock.mockResolvedValue(Response.json({ choices: [{ message: { content: '好的' }, finish_reason: 'stop' }] }));
    await requestCompletion({ ...channel, reasoningEffort: 'high', customBody: 'reasoning_effort: low', excludeParams: ['reasoning_effort'] }, msgs);
    const sent = fetchMock.mock.calls[0][1]?.body as string;
    expect(sent).not.toContain('reasoning_effort');
    expect(JSON.parse(sent).chat_completion_source).toBe('openai');
  });
});

describe('地址规范化后为空时不发请求', () => {
  const fetchMock = vi.fn<typeof fetch>();
  beforeEach(() => {
    fetchMock.mockReset().mockImplementation(async () => Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], data: [{ id: 'm' }] }));
    vi.spyOn(context, 'getContext').mockReturnValue({ getRequestHeaders: () => ({ 'Content-Type': 'application/json' }) } as unknown as STContext);
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it.each(['/', '//', '/chat/completions', ' /chat/completions/ '])('地址 %j：补全、测试渠道、拉取模型列表都报地址不完整，一次请求都不发', async url => {
    await expect(requestCompletion({ ...channel, url }, msgs)).rejects.toMatchObject({ kind: 'config', title: '「测试渠道」的 API 地址不完整' });
    const tested = await testChannel({ ...channel, url });
    expect(tested.ok).toBe(false);
    expect(tested.message).toContain('API 地址不完整');
    await expect(fetchModels({ url, key: 'k' })).rejects.toMatchObject({ kind: 'config', title: 'API 地址不完整' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('只有空格：与没填一样，按「还没有填写 API 地址」报，一次请求都不发', async () => {
    await expect(requestCompletion({ ...channel, url: '   ' }, msgs)).rejects.toMatchObject({ kind: 'config', title: '「测试渠道」还没有填写 API 地址' });
    expect((await testChannel({ ...channel, url: '   ' })).ok).toBe(false);
    await expect(fetchModels({ url: '   ', key: 'k' })).rejects.toMatchObject({ kind: 'config', message: '请先填写 API 地址。' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('有效地址照常发出', async () => {
    expect(await requestCompletion(channel, msgs)).toBe('ok');
    expect(await fetchModels({ url: 'https://api.example.com', key: 'k' })).toEqual(['m']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
