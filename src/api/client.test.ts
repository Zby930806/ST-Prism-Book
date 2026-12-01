import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApiChannel } from '@/api/settings';
import * as context from '@/st/context';
import type { STContext } from '@/st/context';
import { RESUMMARY_THINKING_CHECKLIST, RESUMMARY_THINKING_PREFILL } from '@/memory/prompts';
import { ApiError, buildRequestBody, requestCompletion } from './client';

const channel: ApiChannel = {
  id: 'ch1',
  name: '测试渠道',
  url: 'https://api.example.com',
  key: 'k',
  model: 'm',
  temperature: 1,
  maxTokens: 1024,
  timeoutSec: 60,
  stream: false,
  prefill: true,
  excludeParams: [],
  reasoningEffort: '',
};

describe('buildRequestBody:思考强度与两条源分支', () => {
  const msgs = [{ role: 'user' as const, content: 'hi' }];
  const build = (over: Partial<ApiChannel> = {}) =>
    buildRequestBody({ ...channel, ...over }, msgs, 'https://api.example.com/v1', false);

  it('未设思考强度 → 走 openai 源(除新增的 tool_choice 外,请求体与加功能前一致)', () => {
    expect(build()).toEqual({
      chat_completion_source: 'openai',
      reverse_proxy: 'https://api.example.com/v1',
      proxy_password: 'k',
      model: 'm',
      messages: msgs,
      temperature: 1,
      max_tokens: 1024,
      stream: false,
      tool_choice: 'none',
      presence_penalty: 0,
      frequency_penalty: 0,
    });
  });

  it('两条源分支都带 tool_choice:none(给防截断类 fetch 拦截器的放行握手)', () => {
    // Dramatron 等拦截器看到调用方自带 tool_choice 就不注入合成工具;
    // 若用户真想让第三方改写,可用 excludeParams 删掉它。
    expect(build().tool_choice).toBe('none');
    expect(build({ reasoningEffort: 'high' }).tool_choice).toBe('none');
    expect(build({ excludeParams: ['tool_choice'] }).tool_choice).toBeUndefined();
  });

  it('设了思考强度 → 切 custom 源,并经 custom_include_body 透传', () => {
    const body = build({ reasoningEffort: 'high' });
    expect(body.chat_completion_source).toBe('custom');
    expect(body.custom_url).toBe('https://api.example.com/v1');
    // 顶层不发 reasoning_effort:openai/custom 源都卡模型名白名单,
    // 模型名恰好命中时会覆盖掉我们真正想发的值
    expect(body.reasoning_effort).toBeUndefined();
    expect(JSON.parse(body.custom_include_body as string)).toEqual({ reasoning_effort: 'high' });
  });

  it('custom 源必须靠 header 带 key:proxy_password 在该源下不被读取', () => {
    const body = build({ reasoningEffort: 'high' });
    expect(body.proxy_password).toBeUndefined();
    expect(JSON.parse(body.custom_include_headers as string)).toEqual({
      Authorization: 'Bearer k',
    });
  });

  it('key 含 YAML 元字符时仍能安全注入(靠 JSON.stringify 转义)', () => {
    // 手拼 YAML 会在这类 key 上解析失败;而 ST 的 mergeObjectWithYaml 是静默忽略,
    // header 注入失败 → 退回读 ST 自己的 Custom 密钥 → 可能把别家的 key 发到本端点。
    const nasty = 'sk-a:b#c{d}e*f "g"';
    const body = build({ reasoningEffort: 'high', key: nasty });
    expect(JSON.parse(body.custom_include_headers as string).Authorization).toBe(`Bearer ${nasty}`);
  });

  it('空白字符串视同未设(不误切 custom 源)', () => {
    expect(build({ reasoningEffort: '   ' }).chat_completion_source).toBe('openai');
  });

  it('取值不做白名单:非常规值原样透传', () => {
    const body = build({ reasoningEffort: '我自己的档位' });
    expect(JSON.parse(body.custom_include_body as string).reasoning_effort).toBe('我自己的档位');
  });

  it('excludeParams 在两条分支下都照常生效', () => {
    expect(build({ excludeParams: ['temperature'] }).temperature).toBeUndefined();
    expect(
      build({ excludeParams: ['temperature'], reasoningEffort: 'high' }).temperature,
    ).toBeUndefined();
  });
});

describe('visible compression audit transport', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([
    [true, false], [false, false],
    [true, true], [false, true],
  ] as const)('keeps the checklist and raw audit (prefill=%s, stream=%s)', async (prefill, stream) => {
    vi.spyOn(context, 'getContext').mockReturnValue({
      getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    } as unknown as STContext);
    const raw = '<thinking>F1 | verified</thinking>{"summary":"Verified facts."}';
    const response = stream
      ? new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: raw } }] })}\n\ndata: [DONE]\n\n`)
      : Response.json({ choices: [{ message: { content: raw } }] });
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response);
    vi.stubGlobal('fetch', fetchMock);
    const messages = [
      { role: 'system' as const, content: 'Task schema and compression rules.' },
      { role: 'user' as const, content: 'Compress the supplied summaries.' },
      { role: 'system' as const, content: RESUMMARY_THINKING_CHECKLIST },
      { role: 'assistant' as const, content: RESUMMARY_THINKING_PREFILL },
    ];

    expect(await requestCompletion({ ...channel, prefill, stream }, messages)).toBe(raw);
    const body = JSON.parse(fetchMock.mock.calls[0][1]?.body as string);
    expect(body.messages).toEqual(prefill ? messages : messages.slice(0, -1));
    expect(body.messages[0]).toEqual(messages[0]);
    expect(body.messages).toContainEqual({ role: 'system', content: RESUMMARY_THINKING_CHECKLIST });
    expect(messages).toHaveLength(4);
  });
});

describe('buildRequestBody:附加参数', () => {
  const msgs = [{ role: 'user' as const, content: 'hi' }];
  const build = (over: Partial<ApiChannel> = {}) =>
    buildRequestBody({ ...channel, ...over }, msgs, 'https://api.example.com/v1', false);

  it('只填请求标头也切 custom,Authorization 与自定义头一起注入', () => {
    const body = build({ extraHeaders: 'x-opencode-client: cli\nx-opencode-session: abc' });
    expect(body.chat_completion_source).toBe('custom');
    expect(body.proxy_password).toBeUndefined();
    expect(JSON.parse(body.custom_include_headers as string)).toEqual({
      Authorization: 'Bearer k',
      'x-opencode-client': 'cli',
      'x-opencode-session': 'abc',
    });
    // 没填主体参数就不发 custom_include_body
    expect(body.custom_include_body).toBeUndefined();
  });

  it('自定义 Authorization 覆盖默认值(不分大小写)', () => {
    const body = build({ extraHeaders: 'authorization: Bearer other' });
    expect(JSON.parse(body.custom_include_headers as string)).toEqual({ authorization: 'Bearer other' });
  });

  it('包括主体参数并进 custom_include_body', () => {
    const body = build({ extraBody: 'top_k: 20\nrepetition_penalty: 1.1' });
    expect(body.chat_completion_source).toBe('custom');
    expect(JSON.parse(body.custom_include_body as string)).toEqual({ top_k: 20, repetition_penalty: 1.1 });
  });

  it('附加主体参数与思考强度同时存在', () => {
    const body = build({ extraBody: 'top_k: 20', reasoningEffort: 'high' });
    expect(JSON.parse(body.custom_include_body as string)).toEqual({ top_k: 20, reasoning_effort: 'high' });
  });

  it('排除参数从 includeBody 与外层各删一次,并生成 custom_exclude_body', () => {
    const body = build({
      extraBody: 'top_k: 20\nrepetition_penalty: 1.1',
      excludeParams: ['top_k', 'temperature'],
    });
    expect(JSON.parse(body.custom_include_body as string)).toEqual({ repetition_penalty: 1.1 });
    expect(body.temperature).toBeUndefined();
    expect(JSON.parse(body.custom_exclude_body as string)).toEqual(['top_k', 'temperature']);
  });

  it('三项都为空时仍是原来的 openai 源,逐字节不变', () => {
    const body = build({ extraHeaders: '  ', extraBody: '', excludeParams: [] });
    expect(body).toEqual({
      chat_completion_source: 'openai',
      reverse_proxy: 'https://api.example.com/v1',
      proxy_password: 'k',
      model: 'm',
      messages: msgs,
      temperature: 1,
      max_tokens: 1024,
      stream: false,
      tool_choice: 'none',
      presence_penalty: 0,
      frequency_penalty: 0,
    });
  });

  it('YAML 写错时抛 config 错误,标明渠道与哪一项', () => {
    try {
      build({ extraHeaders: 'x-test: [unclosed' });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).kind).toBe('config');
      expect((error as ApiError).title).toContain('包含请求标头');
      expect((error as ApiError).title).toContain('测试渠道');
    }
  });
});
