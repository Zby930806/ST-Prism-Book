import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { STContext } from '@/st/context';

// 查询重写在 TT 酒馆(TauriTavern)里经「酒馆后端转发」时:TT 没有 Node 服务端,/api/* 由页面里的路由处理,
// 出错的样子和原版酒馆不同(见 api/tauriTavern.ts)。模拟数据照 TT 2.5.1 的源码写,不连网络。
// 下面的 mock 与 rewriteQuery.test.ts 相同。

const mocks = vi.hoisted(() => ({
  ctx: null as unknown as STContext,
  settings: {
    vector: {
      embedding: { url: 'https://example.test/v1', key: 'k', model: 'emb', timeoutSec: 10, retries: 1 },
      rerank: { url: '', key: '', model: 'rr', timeoutSec: 20, retries: 1 },
      queryRewrite: { url: '', key: '', model: 'chat-model', timeoutSec: 90, retries: 0 },
      queryRewriteMaxTokens: 8192,
      queryRewriteJailbreak: false,
      queryRewriteRoute: 'backend' as 'backend' | 'direct' | undefined,
    },
  },
}));
vi.mock('@/st/context', () => ({ getContext: () => mocks.ctx }));
vi.mock('@/api/settings', () => ({
  apiSettings: mocks.settings,
  resolveVectorModel: (role: 'embedding' | 'rerank' | 'queryRewrite') => {
    const v = mocks.settings.vector;
    const cfg = v[role];
    return { url: cfg.url || v.embedding.url, key: cfg.key || v.embedding.key, model: cfg.model, timeoutSec: cfg.timeoutSec, retries: cfg.retries };
  },
}));
vi.mock('../apply', () => ({
  deriveMemory: () => ({ protagonist: {}, items: [], npcs: [], plans: [] }),
  getLeaf: () => null,
  leafValid: () => false,
}));
vi.mock('../engine', () => ({ resolveKeepStart: () => 0 }));
vi.mock('../inject', () => ({ renderHistoryNodes: () => '', selectHistoryNodesBefore: () => [] }));
vi.mock('../prompts', () => ({
  fmtItems: () => '', fmtNpcs: () => '', fmtPlans: () => '', fmtProtagonist: () => '',
  QUERY_REWRITE_SYSTEM: '系统提示', QUERY_REWRITE_TAIL: '收尾提示',
}));
vi.mock('../store', () => ({ memory: { summaries: [] } }));
vi.mock('../timeTag', () => ({ cleanBody: (s: string) => s, withoutRegeneratingTail: (chat: unknown[]) => chat }));
vi.mock('@/memory/taskContext', () => ({ taskContextPrompt: () => '' }));

import { assembleReply, resetRewriteParamMemory, rewriteQuery } from './rewrite';

const BACKEND = '/api/backends/chat-completions/generate';
const DIRECT = 'https://example.test/v1/chat/completions';
const HOST_HEADERS = { 'Content-Type': 'application/json', 'X-CSRF-Token': 'token' };
const JSON_TYPE = { 'Content-Type': 'application/json' };
const encoder = new TextEncoder();

const g = globalThis as Record<string, unknown>;
const enterTT = () => { g.__TAURI_RUNNING__ = true; };

/** 网络问题的原因:开头一句、处理建议、请求地址(TT 的 ai-error-presenter.js,简体中文界面)。 */
const zhCN = (lead: string) => `${lead}\n\n请检查网络连接、VPN、代理或自定义接口地址，然后重试。\n\n请求地址: ${DIRECT}`;
const CONNECT_FAILED = '连接目标服务失败：当前网络、VPN、代理或接口地址可能暂时不可用。';
const BODY_INTERRUPTED = '响应读取中断：网络连接可能不稳定，或目标服务提前断开了连接。';

const reply = (content: string) =>
  new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] }), { status: 200, headers: JSON_TYPE });
/** 流式回复(TT 把服务商的数据原样交回)。 */
const sse = (pieces: string[]) => new Response([
  ...pieces.map(content => `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`),
  `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
  'data: [DONE]\n\n',
].join(''), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
/** TT 对 quiet 请求在流式开始前报的错(HTTP 502)。 */
const quietError = (message: string, code?: string) => new Response(JSON.stringify({
  error: { message, ...(code ? { code: `network.${code}`, category: 'network', message_key: `tauritavern.error.network.${code}`, endpoint: DIRECT } : {}) },
}), { status: 502, headers: JSON_TYPE });
/** 旧版 TT(或没有带 quiet 的请求)流式出错时的假回复数据块。 */
const fakeChunk = (reason: string) => `data: ${JSON.stringify({
  id: 'tauritavern-error-chunk-1765000000', object: 'chat.completion.chunk', created: 1765000000, model: 'chat-model',
  choices: [{ index: 0, delta: { content: `[API 错误]\n${reason}` }, finish_reason: null }],
})}\n\ndata: [DONE]\n\n`;
/** 非流式的假回复。 */
const fakeReply = (reason: string) => JSON.stringify({
  id: 'tauritavern-error-1765000000', object: 'chat.completion', created: 1765000000, model: 'chat-model',
  choices: [{ index: 0, message: { role: 'assistant', content: `[API 错误]\n${reason}` }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
});
/** 发出这些数据之后让读取失败:TT 2.5 对 quiet 流式请求在流式开始后出错时这样做。 */
const failingStream = (pieces: string[], error: Error) => {
  let next = 0;
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (next < pieces.length) controller.enqueue(encoder.encode(pieces[next++]));
      else controller.error(error);
    },
  }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
};

describe('认出 TT 酒馆的假回复', () => {
  it('流式的假回复数据块和非流式的假回复都按报错交回,原因去掉了标签', () => {
    expect(assembleReply(fakeChunk(zhCN(CONNECT_FAILED)))).toEqual({ error: { error: { message: zhCN(CONNECT_FAILED) } }, raw: zhCN(CONNECT_FAILED), tauri: true });
    expect(assembleReply(fakeReply('Custom endpoint failed with status 429: Rate limit reached'))).toMatchObject({
      raw: 'Custom endpoint failed with status 429: Rate limit reached', tauri: true,
    });
  });

  it('正常的数据块不受影响', () => {
    expect(assembleReply(`data: ${JSON.stringify({ id: 'chatcmpl-1', choices: [{ delta: { content: 'Q: 查询' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`))
      .toMatchObject({ reply: { choices: [{ message: { content: 'Q: 查询' }, finish_reason: 'stop' }] } });
  });
});

describe('查询重写经 TT 酒馆后端转发', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    resetRewriteParamMemory();
    mocks.ctx = { chat: [{ name: 'User', is_user: true, is_system: false, mes: '还记得那个约定吗？' }], getRequestHeaders: () => HOST_HEADERS } as unknown as STContext;
    Object.assign(mocks.settings.vector.queryRewrite, { url: '', key: '', model: 'chat-model', timeoutSec: 90, retries: 0 });
    mocks.settings.vector.queryRewriteRoute = 'backend';
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    enterTT();
  });
  afterEach(() => {
    delete g.__TAURI_RUNNING__;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const sentUrls = () => fetchMock.mock.calls.map(call => String(call[0]));
  const sentBody = (call: number) => JSON.parse(String((fetchMock.mock.calls[call][1] as RequestInit).body)) as Record<string, unknown>;
  const failureOf = () => rewriteQuery().then(() => null, (e: Error) => e);
  /** 后端依次返回 backend 里的响应,直连依次返回 direct 里的;用完之后再有请求就报错。 */
  const routed = (backend: Array<() => Response>, direct: Array<(() => Response) | Error> = []) => {
    let b = 0, d = 0;
    fetchMock.mockImplementation(async (url: string) => {
      const step = String(url) === BACKEND ? backend[b++] : direct[d++];
      if (!step) throw new Error(`没有预料到的请求：${String(url)}`);
      if (step instanceof Error) throw step;
      return step();
    });
  };

  it('发给酒馆的请求带 type: quiet;浏览器直连发给服务商的不带;原版酒馆里也不带', async () => {
    fetchMock.mockResolvedValueOnce(sse(['INTENT: 意图\n', 'Q: 查询']));
    await expect(rewriteQuery()).resolves.toMatchObject({ intent: '意图', queries: ['查询'] });
    expect(sentUrls()).toEqual([BACKEND]);
    expect(sentBody(0)).toMatchObject({ type: 'quiet', chat_completion_source: 'custom', stream: true });

    mocks.settings.vector.queryRewriteRoute = 'direct';
    fetchMock.mockResolvedValueOnce(reply('Q: 查询'));
    await rewriteQuery();
    expect(sentUrls()[1]).toBe(DIRECT);
    expect(sentBody(1)).not.toHaveProperty('type');

    delete g.__TAURI_RUNNING__;
    mocks.settings.vector.queryRewriteRoute = 'backend';
    fetchMock.mockResolvedValueOnce(sse(['Q: 查询']));
    await rewriteQuery();
    expect(sentUrls()[2]).toBe(BACKEND);
    expect(sentBody(2)).not.toHaveProperty('type');
  });

  it('TT 连不上服务商:改由浏览器直连取得结果', async () => {
    routed([() => quietError(zhCN(CONNECT_FAILED), 'connect_failed')], [() => reply('Q: 直连的查询')]);
    const result = await rewriteQuery();
    expect(result.queries).toEqual(['直连的查询']);
    expect(result.stats).toMatchObject({ route: 'direct', fellBack: true });
    expect(sentUrls()).toEqual([BACKEND, DIRECT]);
  });

  it('两条路都连不上:报 TT 写的原因,注明直连也没有成功', async () => {
    routed([() => quietError(zhCN(CONNECT_FAILED), 'connect_failed')], [new TypeError('Failed to fetch')]);
    const failure = await failureOf();
    expect(failure?.message).toMatch(/Query 重写：酒馆连不上 API 服务器[\s\S]*改由浏览器直连也没有成功[\s\S]*network\.connect_failed/);
    expect(sentUrls()).toEqual([BACKEND, DIRECT]);
  });

  it('旧版 TT 的假回复说连不上:同样改由浏览器直连', async () => {
    routed([() => new Response(fakeChunk(zhCN(CONNECT_FAILED)), { status: 200 })], [() => reply('Q: 直连的查询')]);
    const result = await rewriteQuery();
    expect(result.queries).toEqual(['直连的查询']);
    expect(sentUrls()).toEqual([BACKEND, DIRECT]);
  });

  it('服务商出错(写明了状态码):照状态码说明,按重试次数重试', async () => {
    routed([() => quietError('Custom endpoint failed with status 503: The model is overloaded')]);
    expect((await failureOf())?.message).toMatch(/Query 重写：服务商出错（HTTP 503）[\s\S]*The model is overloaded/);
    expect(sentUrls()).toEqual([BACKEND]);

    vi.useFakeTimers();
    fetchMock.mockReset();
    mocks.settings.vector.queryRewrite.retries = 1;
    routed([() => quietError('Custom endpoint failed with status 503: The model is overloaded'), () => sse(['Q: 第二次'])]);
    const pending = rewriteQuery();
    await vi.advanceTimersByTimeAsync(1000);
    await expect(pending).resolves.toMatchObject({ queries: ['第二次'] });
    expect(sentUrls()).toEqual([BACKEND, BACKEND]);
  });

  it('原版酒馆里同样的 502 按酒馆转来的服务商回复处理', async () => {
    delete g.__TAURI_RUNNING__;
    routed([() => quietError('Custom endpoint failed with status 503: The model is overloaded')]);
    expect((await failureOf())?.message).toMatch(/服务商出错（HTTP 502）/);
  });

  it('服务商拒收 enable_thinking(TT 只转来原话):去掉它再发', async () => {
    routed([() => quietError('Unrecognized request argument supplied: enable_thinking'), () => sse(['Q: 查询'])]);
    await expect(rewriteQuery()).resolves.toMatchObject({ queries: ['查询'] });
    expect(sentUrls()).toEqual([BACKEND, BACKEND]);
    expect(sentBody(0)).toHaveProperty('custom_include_body');
    expect(sentBody(1)).not.toHaveProperty('custom_include_body');
    expect(sentBody(1)).toMatchObject({ type: 'quiet', top_p: 0.8 });
  });

  it('密钥不对(TT 只转来原话):按密钥问题报,不改由直连再试', async () => {
    routed([() => quietError('Incorrect API key provided: sk-abc***xyz')]);
    const failure = await failureOf();
    expect(failure?.message).toMatch(/Query 重写：API 密钥无效或没有权限/);
    expect(sentUrls()).toEqual([BACKEND]);
  });

  it('读回复读到一半断开(TT 2.5 让读取失败):说明原因,按重试次数重试', async () => {
    routed([() => failingStream(['data: {"choices":[{"delta":{"content":"Q: 半截"}}]}\n\n'], new Error(zhCN(BODY_INTERRUPTED)))]);
    const failure = await failureOf();
    expect(failure?.message).toMatch(/Query 重写：读取 API 的回复时连接断开了[\s\S]*network\.body_interrupted/);
    expect(sentUrls()).toEqual([BACKEND]);

    vi.useFakeTimers();
    fetchMock.mockReset();
    mocks.settings.vector.queryRewrite.retries = 1;
    routed([() => failingStream([], new Error(zhCN(BODY_INTERRUPTED))), () => sse(['Q: 第二次'])]);
    const pending = rewriteQuery();
    await vi.advanceTimersByTimeAsync(1000);
    await expect(pending).resolves.toMatchObject({ queries: ['第二次'] });
    expect(sentUrls()).toEqual([BACKEND, BACKEND]);
  });

  it('在「允许连接到自定义端点？」里点了取消:说明原因,不重试,也不改由直连', async () => {
    mocks.settings.vector.queryRewrite.retries = 2;
    routed([() => { throw new DOMException('The operation was aborted.', 'AbortError'); }], [() => reply('Q: 不该用到')]);
    const failure = await failureOf();
    expect(failure?.message).toMatch(/Query 重写：TT 酒馆取消了这次请求[\s\S]*信任并连接/);
    expect(sentUrls()).toEqual([BACKEND]);
  });

  it('用户停止生成时照常按取消处理', async () => {
    const controller = new AbortController();
    fetchMock.mockImplementation((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')));
    }));
    const pending = rewriteQuery(controller.signal).then(() => null, (e: Error & { kind?: string }) => e);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    controller.abort();
    expect(await pending).toMatchObject({ kind: 'cancelled' });
    expect(sentUrls()).toEqual([BACKEND]);
  });
});
