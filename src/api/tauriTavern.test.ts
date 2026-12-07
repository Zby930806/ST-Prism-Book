import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as context from '@/st/context';
import type { STContext } from '@/st/context';
import type { ApiChannel } from './settings';
import { buildRequestBody, fetchModels, requestCompletion } from './client';
import { ApiError } from './errors';
import {
  classifyTauriFailure, errorText, hostRequestUrl, isAbortError, isTauriErrorReply, onTauriTavern, tauriCancelled, tauriEnvelope,
  tauriErrorMessage, tauriFailureResponse, tauriNetworkCode, tauriProviderWords, tauriStreamFailure, type TauriNetworkCode,
} from './tauriTavern';

// TT 酒馆(TauriTavern)的报错照 TT 2.5.1 的源码写:
// src/tauri/main/routes/ai-routes.js(假回复)、services/ai/generation-sessions.js 和 generation-stream.js(quiet 请求怎么报错)、
// services/ai/ai-error-presenter.js(原因怎么写)、src/locales/*.json(网络问题的说法)、
// src-tauri/crates/tt-adapter-provider-http/src/provider_response(服务商的报错怎么转述)。不连网络。

const g = globalThis as Record<string, unknown>;
const enterTT = () => { g.__TAURI_RUNNING__ = true; };
afterEach(() => {
  delete g.__TAURI_RUNNING__;
  delete g.__TAURITAVERN__;
});

const ENDPOINT = 'https://api.example.test/v1/chat/completions';
/** 网络问题的原因:开头一句、处理建议、请求地址,各隔一个空行(ai-error-presenter.js 的 getUserFacingErrorMessage)。 */
const zhCN = (lead: string) => `${lead}\n\n请检查网络连接、VPN、代理或自定义接口地址，然后重试。\n\n请求地址: ${ENDPOINT}`;
const en = (lead: string) => `${lead}\n\nCheck your network, VPN, proxy, or custom endpoint address, then try again.\n\nEndpoint: ${ENDPOINT}`;
const zhTW = (lead: string) => `${lead}\n\n請檢查網路連線、VPN、代理或自訂接口位址，然後重試。\n\n請求位址: ${ENDPOINT}`;
/** 各种网络问题在简体中文、英文、繁体中文界面下的第一句(TT 的 locales 和 upstream-failure.js)。 */
const LEADS: Record<TauriNetworkCode, [string, string, string]> = {
  timeout: ['请求超时：目标服务没有及时响应，可能是网络、VPN 不稳定或服务繁忙。', 'The request timed out before the target service responded.', '請求逾時：目標服務沒有及時回應，可能是網路、VPN 不穩定或服務忙碌。'],
  connect_failed: ['连接目标服务失败：当前网络、VPN、代理或接口地址可能暂时不可用。', 'Could not connect to the target service. Your network, VPN, proxy, or endpoint address may be unavailable.', '連線到目標服務失敗：目前網路、VPN、代理或接口位址可能暫時不可用。'],
  proxy_failed: ['代理连接失败：当前代理可能不可用，或代理设置不正确。', 'Could not connect through the configured proxy.', '代理連線失敗：目前代理可能不可用，或代理設定不正確。'],
  dns_failed: ['找不到目标服务地址：可能是接口地址填写有误，或当前网络无法解析该地址。', 'Could not find the target service address.', '找不到目標服務位址：可能是接口位址填寫有誤，或目前網路無法解析該位址。'],
  tls_failed: ['安全连接失败：证书校验、系统时间、代理拦截或网络环境可能异常。', 'Could not establish a secure connection.', '安全連線失敗：憑證驗證、系統時間、代理攔截或網路環境可能異常。'],
  body_interrupted: ['响应读取中断：网络连接可能不稳定，或目标服务提前断开了连接。', 'The response was interrupted while it was being read.', '回應讀取中斷：網路連線可能不穩定，或目標服務提前中斷連線。'],
  redirect_rejected: ['接口重定向已被拒绝。请改用同源的最终地址后重试。', 'The endpoint redirect was rejected. Use the final URL on the same origin and try again.', '接口重新導向已被拒絕。請改用同源的最終位址後重試。'],
  request_failed: ['网络请求失败：当前网络可能不稳定，或目标服务暂时不可达。', 'Network request failed.', '網路請求失敗：目前網路可能不穩定，或目標服務暫時無法連線。'],
};
const CODES = Object.keys(LEADS) as TauriNetworkCode[];

describe('认出 TT 酒馆', () => {
  it('看 TT 在页面上挂的记号', () => {
    expect(onTauriTavern()).toBe(false);
    g.__TAURI_RUNNING__ = 'yes';
    expect(onTauriTavern()).toBe(false);
    g.__TAURI_RUNNING__ = true;
    expect(onTauriTavern()).toBe(true);
    delete g.__TAURI_RUNNING__;
    g.__TAURITAVERN__ = 'loading';
    expect(onTauriTavern()).toBe(false);
    g.__TAURITAVERN__ = { api: {} };
    expect(onTauriTavern()).toBe(true);
  });

  it('发给酒馆自己的请求:站内路径和同源地址;协议相对地址和别的网站不算', () => {
    expect(hostRequestUrl('/api/backends/chat-completions/generate')).toBe(true);
    expect(hostRequestUrl('//api.example.test/v1')).toBe(false);
    expect(hostRequestUrl('https://api.example.test/v1')).toBe(false);
    vi.stubGlobal('location', { href: 'http://tauri.localhost/index.html', origin: 'http://tauri.localhost' });
    try {
      expect(hostRequestUrl('http://tauri.localhost/api/backends/chat-completions/generate')).toBe(true);
      expect(hostRequestUrl('https://api.example.test/v1')).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('取消的错误、假回复的 id', () => {
    expect(isAbortError(new DOMException('The operation was aborted.', 'AbortError'))).toBe(true);
    expect(isAbortError({ name: 'AbortError' })).toBe(true);
    expect(isAbortError(new Error('AbortError'))).toBe(false);
    expect(isAbortError('AbortError')).toBe(false);
    expect(isAbortError(null)).toBe(false);
    expect(isTauriErrorReply('tauritavern-error-1765000000')).toBe(true);
    expect(isTauriErrorReply('tauritavern-error-chunk-1765000000')).toBe(true);
    expect(isTauriErrorReply('chatcmpl-123')).toBe(false);
    expect(isTauriErrorReply(undefined)).toBe(false);
  });

  it('假回复正文去掉第一行的「[API 错误]」标签', () => {
    expect(tauriErrorMessage('[API 错误]\n连接目标服务失败：…')).toBe('连接目标服务失败：…');
    expect(tauriErrorMessage('[API Error]\r\nInvalid value')).toBe('Invalid value');
    expect(tauriErrorMessage('[API 錯誤]\n[Errno 1] 别的方括号保留')).toBe('[Errno 1] 别的方括号保留');
    expect(tauriErrorMessage('  没有标签的原话  ')).toBe('没有标签的原话');
    expect(tauriErrorMessage('[API 错误] 同一行的不算标签')).toBe('[API 错误] 同一行的不算标签');
  });

  it('读出 502 正文里的原因和代码;认不出的返回 null', () => {
    const full = JSON.stringify({ error: { message: zhCN(LEADS.timeout[0]), code: 'network.timeout', category: 'network', message_key: 'tauritavern.error.network.timeout', endpoint: ENDPOINT } });
    expect(tauriEnvelope(full)).toEqual({ message: zhCN(LEADS.timeout[0]), code: 'network.timeout', category: 'network' });
    expect(tauriEnvelope(JSON.stringify({ error: { message: 'Invalid value', code: '' } }))).toEqual({ message: 'Invalid value' });
    for (const text of ['', 'Bad Gateway', '{"error":true}', '{"error":"x"}', '{"error":[{"message":"x"}]}', '{"error":{"message":42}}', 'null']) {
      expect(tauriEnvelope(text), text).toBeNull();
    }
  });

  it('errorText 取错误的说明', () => {
    expect(errorText(new Error('原因'))).toBe('原因');
    expect(errorText('原因')).toBe('原因');
    expect(errorText({ message: '不是 Error' })).toBe('');
  });
});

describe('网络问题', () => {
  it.each(CODES)('%s:按代码认,也按三种界面语言的第一句认', code => {
    expect(tauriNetworkCode({ message: 'x', code: `network.${code}`, category: 'network' })).toBe(code);
    const [cn, english, tw] = LEADS[code];
    expect(tauriNetworkCode({ message: zhCN(cn) })).toBe(code);
    expect(tauriNetworkCode({ message: en(english) })).toBe(code);
    expect(tauriNetworkCode({ message: zhTW(tw) })).toBe(code);
    // 假回复去掉标签之后
    expect(tauriNetworkCode({ message: tauriErrorMessage(`[API 错误]\n${zhCN(cn)}`) })).toBe(code);
  });

  it('认不出的网络代码按一般的网络错误;不是网络问题的返回空串', () => {
    expect(tauriNetworkCode({ message: 'x', code: 'network.something_new', category: 'network' })).toBe('request_failed');
    expect(tauriNetworkCode({ message: 'x', category: 'network' })).toBe('request_failed');
    expect(tauriNetworkCode({ message: 'Custom endpoint failed with status 503: overloaded' })).toBe('');
    expect(tauriNetworkCode({ message: '原话里提到 请求超时：也不算' })).toBe('');
  });

  it.each([
    ['timeout', 'network', 'API 服务器没有及时响应'],
    ['connect_failed', 'network', '酒馆连不上 API 服务器'],
    ['proxy_failed', 'network', '通过代理连接 API 服务器失败'],
    ['dns_failed', 'network', '找不到 API 服务器（域名解析失败）'],
    ['tls_failed', 'network', '连接 API 时证书校验失败'],
    ['body_interrupted', 'network', '读取 API 的回复时连接断开了'],
    ['redirect_rejected', 'config', 'API 地址发生了跳转，TT 酒馆不跟随跳到别的网站'],
    ['request_failed', 'network', '酒馆连不上 API 服务器'],
  ] as const)('%s 的说明;细节里有代码、TT 的原话和请求地址,没有写给 TT 设置的处理建议', (code, kind, title) => {
    const error = classifyTauriFailure({ message: zhCN(LEADS[code][0]), code: `network.${code}`, category: 'network' });
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ kind, title, status: undefined });
    expect(error.detail).toContain(`network.${code}`);
    expect(error.detail).toContain(LEADS[code][0].slice(0, 6));
    expect(error.detail).toContain('请求地址: …/v1/chat/completions');
    expect(error.detail).not.toContain('请检查网络连接');
    expect(error.detail).not.toContain('api.example.test');
  });
});

describe('服务商的报错', () => {
  it('写明了状态码的照状态码归类', () => {
    expect(tauriProviderWords('Custom endpoint failed with status 429: Rate limit reached')).toEqual({ status: 429, text: 'Rate limit reached' });
    expect(classifyTauriFailure({ message: 'Custom endpoint failed with status 429: Rate limit reached for requests' }))
      .toMatchObject({ kind: 'rate-limit', status: 429, title: '请求太频繁，被服务商限流（HTTP 429）' });
    expect(classifyTauriFailure({ message: 'OpenAI endpoint failed with status 503: The model is overloaded' }))
      .toMatchObject({ kind: 'server', status: 503, title: '服务商出错（HTTP 503）' });
    expect(classifyTauriFailure({ message: 'Custom endpoint failed with status 404: The model `qwen-x` does not exist' }))
      .toMatchObject({ kind: 'not-found', status: 404, title: '模型不存在，或当前密钥不能使用这个模型（HTTP 404）' });
    expect(classifyTauriFailure({ message: 'Custom endpoint failed with status 402: Insufficient Balance' }))
      .toMatchObject({ kind: 'quota', status: 402 });
    // 服务商返回整页网页(网关出错):照状态码说,不说成数据无效
    const page = classifyTauriFailure({ message: 'Custom endpoint failed with status 502: <html><head><title>502 Bad Gateway</title></head></html>' });
    expect(page).toMatchObject({ kind: 'server', status: 502 });
    expect(page.detail).toContain('返回了一个网页');
  });

  it('只有原话的(400、401、403 或用 200 报的错):不在标题里写猜的状态码', () => {
    const auth = classifyTauriFailure({ message: 'Incorrect API key provided: sk-abcd1234efgh. You can find your API key at https://platform.example.test/account/api-keys.' });
    expect(auth).toMatchObject({ kind: 'auth', title: 'API 密钥无效或没有权限', status: undefined });
    expect(auth.detail).not.toContain('sk-abcd1234efgh');
    expect(classifyTauriFailure({ message: 'Invalid token' })).toMatchObject({ kind: 'auth', title: 'API 密钥无效或没有权限' });
    expect(classifyTauriFailure({ message: "Invalid value for 'temperature': must be between 0 and 2" }))
      .toMatchObject({ kind: 'bad-request', title: '服务商拒绝了这次请求', status: undefined });
    expect(classifyTauriFailure({ message: 'max_tokens is too large: 100000. This model supports at most 8192 completion tokens' }))
      .toMatchObject({ kind: 'bad-request', title: '最大输出超过了这个模型的上限', status: undefined });
    expect(classifyTauriFailure({ message: 'The model `qwen-x` does not exist or you do not have access to it.' }))
      .toMatchObject({ kind: 'not-found', title: '模型不存在，或当前密钥不能使用这个模型' });
    // 余额不足有的服务商回 403(TT 只转来原话),有的用 200 报(TT 写成「服务商: 原话」)
    expect(classifyTauriFailure({ message: 'Sorry, your account balance is insufficient' }))
      .toMatchObject({ kind: 'quota', title: '账户余额或额度不足', status: undefined });
    expect(classifyTauriFailure({ message: 'OpenAI: You exceeded your current quota, please check your plan and billing details.' }))
      .toMatchObject({ kind: 'quota', title: '账户余额或额度不足' });
  });

  it('上下文超长、回复不是有效数据、没有原因', () => {
    const overflow = classifyTauriFailure({ message: 'model.context_overflow: prompt is too long: 213462 tokens > 200000 maximum' });
    expect(overflow).toMatchObject({ kind: 'context-length', title: '发送的内容超出了模型的上下文长度', status: undefined });
    expect(overflow.detail).toContain('prompt is too long');
    expect(classifyTauriFailure({ message: 'model.upstream_invalid_response: Custom returned status 200 non-JSON body (generate): expected value at line 1 column 1' }))
      .toMatchObject({ kind: 'format', title: 'API 返回的不是有效数据' });
    for (const message of ['Generation request failed', 'Upstream request failed.', '', '  ']) {
      expect(classifyTauriFailure({ message }), message).toMatchObject({ kind: 'upstream', title: 'TT 酒馆报告请求失败，但没有说明原因' });
    }
  });

  it('流式开始后出错:已经收到正文的按中途中断报、留下收到的正文;没收到的照原因归类', () => {
    const cut = tauriStreamFailure(zhCN(LEADS.body_interrupted[0]), '前半句');
    expect(cut).toMatchObject({ kind: 'server', title: '服务商中途中断了回复', partial: '前半句' });
    expect(cut.detail).toContain('读取 API 的回复时连接断开了');
    expect(tauriStreamFailure('Custom endpoint failed with status 503: overloaded', '  ')).toMatchObject({ kind: 'server', title: '服务商出错（HTTP 503）', partial: '' });
  });

  it('「允许连接到自定义端点？」点了取消:配置问题,不自动重试', () => {
    expect(tauriCancelled()).toMatchObject({ kind: 'config', title: 'TT 酒馆取消了这次请求', retryable: false });
    expect(tauriCancelled().message).toContain('信任并连接');
  });

  it('读正文失败改写成 502 正文', async () => {
    const resp = tauriFailureResponse(new Error('响应读取中断：…'));
    expect(resp.status).toBe(502);
    expect(resp.headers.get('content-type')).toBe('application/json');
    expect(tauriEnvelope(await resp.text())).toEqual({ message: '响应读取中断：…' });
  });
});

/* ============ 副 API 渠道的请求(api/client.ts) ============ */

const channel: ApiChannel = {
  id: 'tt-test', name: '测试渠道', url: 'https://api.example.test/v1', key: 'sk-test',
  model: 'mock', temperature: 1, maxTokens: 1024, timeoutSec: 30,
  stream: false, prefill: true, excludeParams: [], reasoningEffort: '',
};
const streaming: ApiChannel = { ...channel, stream: true };
const messages = [{ role: 'user' as const, content: 'hello' }];
const encoder = new TextEncoder();
const JSON_TYPE = { 'Content-Type': 'application/json' };
const sseData = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
const piece = (content: string) => sseData({ id: 'chatcmpl-1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content }, finish_reason: null }] });
const finish = sseData({ id: 'chatcmpl-1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n';
/** TT 非流式出错时的假回复(ai-routes.js 的 buildErrorCompletionPayload)。 */
const fakeReply = (reason: string) => new Response(JSON.stringify({
  id: 'tauritavern-error-1765000000', object: 'chat.completion', created: 1765000000, model: 'mock',
  choices: [{ index: 0, message: { role: 'assistant', content: `[API 错误]\n${reason}` }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
}), { status: 200, headers: JSON_TYPE });
/** 旧版 TT 流式出错时的假回复数据块(buildOpenAiStyleErrorChunk),随后是 [DONE]。 */
const fakeChunk = (reason: string) => sseData({
  id: 'tauritavern-error-chunk-1765000000', object: 'chat.completion.chunk', created: 1765000000, model: 'mock',
  choices: [{ index: 0, delta: { content: `[API 错误]\n${reason}` }, finish_reason: null }],
}) + 'data: [DONE]\n\n';
/** TT 对 quiet 请求在流式开始前报的错(buildLegacyErrorPayload,HTTP 502)。 */
const quietError = (reason: string, code?: TauriNetworkCode) => new Response(JSON.stringify({
  error: { message: reason, ...(code ? { code: `network.${code}`, category: 'network', message_key: `tauritavern.error.network.${code}`, endpoint: ENDPOINT } : {}) },
}), { status: 502, headers: JSON_TYPE });
/** 发出这些数据之后让读取失败:TT 对 quiet 流式请求在流式开始后出错时,对正文流调用 controller.error(new Error(原因))。 */
const failingStream = (pieces: string[], error: Error) => {
  let next = 0;
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (next < pieces.length) controller.enqueue(encoder.encode(pieces[next++]));
      else controller.error(error);
    },
  }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
};
const sseResponse = (body: string) => new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
const failureOf = (promise: Promise<unknown>) => promise.then(() => null, (e: unknown) => e as ApiError);

describe('副 API 渠道的请求', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    vi.spyOn(context, 'getContext').mockReturnValue({ getRequestHeaders: () => ({ 'Content-Type': 'application/json' }) } as unknown as STContext);
    fetchMock = vi.fn().mockRejectedValue(new Error('Unexpected fetch'));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  const sentBody = (call = 0) => JSON.parse(String((fetchMock.mock.calls[call][1] as RequestInit).body)) as Record<string, unknown>;

  it('TT 酒馆里请求体带 type: quiet,「排除参数」去不掉;原版酒馆里不带', () => {
    expect(buildRequestBody(channel, messages, channel.url, false)).not.toHaveProperty('type');
    expect(buildRequestBody({ ...channel, excludeParams: ['type'] }, messages, channel.url, false)).not.toHaveProperty('type');
    enterTT();
    expect(buildRequestBody(channel, messages, channel.url, false)).toMatchObject({ type: 'quiet', chat_completion_source: 'openai' });
    expect(buildRequestBody({ ...channel, excludeParams: ['type'] }, messages, channel.url, true)).toMatchObject({ type: 'quiet', stream: true });
    expect(buildRequestBody({ ...channel, reasoningEffort: 'low' }, messages, channel.url, false)).toMatchObject({ type: 'quiet', chat_completion_source: 'custom' });
  });

  it('TT 酒馆里正常的回复照常返回', async () => {
    enterTT();
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ id: 'chatcmpl-1', choices: [{ message: { content: '你好' }, finish_reason: 'stop' }] }), { status: 200, headers: JSON_TYPE }));
    await expect(requestCompletion(channel, messages)).resolves.toBe('你好');
    expect(sentBody()).toMatchObject({ type: 'quiet' });
    fetchMock.mockResolvedValueOnce(sseResponse(piece('流') + piece('式') + finish));
    await expect(requestCompletion(streaming, messages)).resolves.toBe('流式');
  });

  it('非流式的假回复按报错处理,不当成模型的回答', async () => {
    enterTT();
    fetchMock.mockResolvedValueOnce(fakeReply('Custom endpoint failed with status 429: Rate limit reached'));
    const error = await failureOf(requestCompletion(channel, messages));
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ kind: 'rate-limit', status: 429 });
    expect(error?.detail).toContain('Rate limit reached');
  });

  it('流式开始前报的 502:照 TT 写的原因说明', async () => {
    enterTT();
    fetchMock.mockResolvedValueOnce(quietError(zhCN(LEADS.dns_failed[0]), 'dns_failed'));
    expect(await failureOf(requestCompletion(streaming, messages))).toMatchObject({ kind: 'network', title: '找不到 API 服务器（域名解析失败）' });
    fetchMock.mockResolvedValueOnce(quietError('model.context_overflow: prompt is too long'));
    expect(await failureOf(requestCompletion(channel, messages))).toMatchObject({ kind: 'context-length', title: '发送的内容超出了模型的上下文长度' });
  });

  it('原版酒馆里同样的 502 仍按原来的方式归类', async () => {
    fetchMock.mockResolvedValueOnce(quietError("Invalid value for 'temperature': must be between 0 and 2"));
    expect(await failureOf(requestCompletion(channel, messages))).toMatchObject({ kind: 'server', status: 502, title: '服务商出错（HTTP 502）' });
    enterTT();
    fetchMock.mockResolvedValueOnce(quietError("Invalid value for 'temperature': must be between 0 and 2"));
    expect(await failureOf(requestCompletion(channel, messages))).toMatchObject({ kind: 'bad-request', status: undefined, title: '服务商拒绝了这次请求' });
  });

  it('流式开始后读取失败(TT 2.5):收到过正文的按中途中断报,保留收到的正文', async () => {
    enterTT();
    fetchMock.mockResolvedValueOnce(failingStream([piece('前半句')], new Error(zhCN(LEADS.body_interrupted[0]))));
    const onDelta = vi.fn();
    const error = await failureOf(requestCompletion(streaming, messages, { onDelta }));
    expect(error).toMatchObject({ kind: 'server', title: '服务商中途中断了回复', partial: '前半句' });
    expect(error?.detail).toContain('读取 API 的回复时连接断开了');
    expect(onDelta).toHaveBeenCalledWith('前半句');
  });

  it('流式开始后、还没有正文就失败:照原因归类', async () => {
    enterTT();
    fetchMock.mockResolvedValueOnce(failingStream([], new Error('Custom endpoint failed with status 503: overloaded')));
    expect(await failureOf(requestCompletion(streaming, messages))).toMatchObject({ kind: 'server', title: '服务商出错（HTTP 503）', partial: '' });
  });

  it('原版酒馆里读取失败照旧抛出原来的错误', async () => {
    const boom = new Error('socket closed');
    fetchMock.mockResolvedValueOnce(failingStream([piece('前半句')], boom));
    await expect(requestCompletion(streaming, messages)).rejects.toBe(boom);
  });

  it('旧版 TT 流式中途发来的假回复数据块:按中途中断报,假回复的文字不进正文', async () => {
    enterTT();
    fetchMock.mockResolvedValueOnce(sseResponse(piece('前半句') + fakeChunk(zhCN(LEADS.body_interrupted[0]))));
    const onDelta = vi.fn();
    const error = await failureOf(requestCompletion(streaming, messages, { onDelta }));
    expect(error).toMatchObject({ kind: 'server', title: '服务商中途中断了回复', partial: '前半句' });
    expect(onDelta.mock.calls.flat().join('')).not.toContain('API 错误');
  });

  it('只有一个假回复数据块(没有带 quiet 的旧版 TT):照原因归类', async () => {
    enterTT();
    fetchMock.mockResolvedValueOnce(sseResponse(fakeChunk(en(LEADS.connect_failed[1]))));
    expect(await failureOf(requestCompletion(streaming, messages))).toMatchObject({ kind: 'network', title: '酒馆连不上 API 服务器' });
  });

  it('在「允许连接到自定义端点？」里点了取消:说明原因,不重试', async () => {
    enterTT();
    fetchMock.mockRejectedValueOnce(new DOMException('The operation was aborted.', 'AbortError'));
    const error = await failureOf(requestCompletion(channel, messages));
    expect(error).toMatchObject({ kind: 'config', title: 'TT 酒馆取消了这次请求', retryable: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('自己取消的照常按取消处理(TT 酒馆和原版酒馆都一样)', async () => {
    enterTT();
    const controller = new AbortController();
    fetchMock.mockImplementationOnce((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')));
    }));
    const pending = failureOf(requestCompletion(channel, messages, { signal: controller.signal }));
    controller.abort();
    expect(await pending).toMatchObject({ name: 'AbortError' });

    delete g.__TAURI_RUNNING__;
    fetchMock.mockRejectedValueOnce(new DOMException('The operation was aborted.', 'AbortError'));
    expect(await failureOf(requestCompletion(channel, messages))).toMatchObject({ name: 'AbortError' });
  });

  it('取消时 TT 正常结束正文流:不把半截正文当成完整的回复', async () => {
    enterTT();
    const controller = new AbortController();
    // TT 的 fetch 补丁在请求的 signal 上挂监听,取消时对正文流调用 controller.close()(先于本插件取消读取器)
    fetchMock.mockImplementationOnce(async (_url: string, init: RequestInit) => new Response(new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(encoder.encode(piece('半截')));
        init.signal?.addEventListener('abort', () => c.close());
      },
    }), { status: 200 }));
    const onDelta = vi.fn();
    const pending = failureOf(requestCompletion(streaming, messages, { signal: controller.signal, onDelta }));
    await vi.waitFor(() => expect(onDelta).toHaveBeenCalledWith('半截'));
    controller.abort();
    expect(await pending).toMatchObject({ name: 'AbortError' });
  });
});

describe('拉取模型列表', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    vi.spyOn(context, 'getContext').mockReturnValue({ getRequestHeaders: () => ({ 'Content-Type': 'application/json' }) } as unknown as STContext);
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  const status = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: JSON_TYPE });

  it('点了取消:说明原因', async () => {
    enterTT();
    fetchMock.mockResolvedValueOnce(status({ cancelled: true, data: [] }));
    expect(await failureOf(fetchModels(channel))).toMatchObject({ kind: 'config', title: 'TT 酒馆取消了这次请求' });
  });

  it('网络问题照 TT 写的原因说明;其余仍是通用的说法,原话放进细节', async () => {
    enterTT();
    fetchMock.mockResolvedValueOnce(status({
      error: true, message: zhCN(LEADS.tls_failed[0]), code: 'network.tls_failed', category: 'network',
      message_key: 'tauritavern.error.network.tls_failed', endpoint: ENDPOINT, data: { data: [] },
    }));
    expect(await failureOf(fetchModels(channel))).toMatchObject({ kind: 'network', title: '连接 API 时证书校验失败' });
    fetchMock.mockResolvedValueOnce(status({ error: true, message: 'Incorrect API key provided', data: { data: [] } }));
    const generic = await failureOf(fetchModels(channel));
    expect(generic).toMatchObject({ kind: 'upstream', title: '服务商没有返回模型列表' });
    expect(generic?.detail).toContain('Incorrect API key provided');
    fetchMock.mockResolvedValueOnce(status({ data: [{ id: 'm1' }, { id: 'm2' }] }));
    await expect(fetchModels(channel)).resolves.toEqual(['m1', 'm2']);
  });

  it('原版酒馆里照旧:取消的记号不认,只有 error: true 的是通用说法', async () => {
    fetchMock.mockResolvedValueOnce(status({ cancelled: true, data: [] }));
    await expect(fetchModels(channel)).resolves.toEqual([]);
    fetchMock.mockResolvedValueOnce(status({ error: true }));
    expect(await failureOf(fetchModels(channel))).toMatchObject({ kind: 'upstream', title: '服务商没有返回模型列表', detail: '' });
  });
});
