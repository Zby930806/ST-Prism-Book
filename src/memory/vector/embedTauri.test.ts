import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// fetchWithTimeoutRetry 在 TT 酒馆(TauriTavern)里发给酒馆自己的请求(查询重写经后端转发):
// 「允许连接到自定义端点？」点了取消、流式开始后读取失败、取消时 TT 正常结束正文流,见 api/tauriTavern.ts 和 embed.ts。
vi.mock('@/api/settings', () => ({ resolveVectorModel: () => ({ url: '', key: '', model: '', timeoutSec: 10, retries: 0 }) }));

import { EmbedError, fetchWithTimeoutRetry } from './embed';

const HOST = '/api/backends/chat-completions/generate';
const PROVIDER = 'https://example.test/v1/embeddings';
const encoder = new TextEncoder();
const g = globalThis as Record<string, unknown>;
const enterTT = () => { g.__TAURI_RUNNING__ = true; };
const aborted = () => new DOMException('The operation was aborted.', 'AbortError');
const failureOf = (promise: Promise<unknown>) => promise.then(() => null, (e: unknown) => e as EmbedError);
/** 发出这些数据之后让读取失败:TT 2.5 对 quiet 流式请求在流式开始后出错时这样做。 */
const failingStream = (pieces: string[], error: Error) => {
  let next = 0;
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (next < pieces.length) controller.enqueue(encoder.encode(pieces[next++]));
      else controller.error(error);
    },
  }), { status: 200 });
};
/** 先发一段正文,之后在请求的 signal 上挂监听:取消时对正文流调用 controller.close()(TT 的 fetch 补丁就是这样做的)。 */
const closesOnAbort = async (_url: string, init: RequestInit) => new Response(new ReadableStream<Uint8Array>({
  start(controller) {
    controller.enqueue(encoder.encode('data: 半截'));
    init.signal?.addEventListener('abort', () => controller.close());
  },
}), { status: 200 });

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  delete g.__TAURI_RUNNING__;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('TT 酒馆里发给酒馆自己的请求', () => {
  it('在「允许连接到自定义端点？」里点了取消:说明原因,不重试', async () => {
    enterTT();
    fetchMock.mockRejectedValue(aborted());
    const error = await failureOf(fetchWithTimeoutRetry(HOST, {}, { timeoutSec: 10, retries: 2, label: 'Query 重写' }));
    expect(error).toBeInstanceOf(EmbedError);
    expect(error).toMatchObject({ kind: 'config' });
    expect(error?.message).toMatch(/^Query 重写：TT 酒馆取消了这次请求[\s\S]*信任并连接/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('我们自己的超时和用户的取消不算 TT 取消', async () => {
    vi.useFakeTimers();
    enterTT();
    fetchMock.mockImplementation((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(aborted()));
    }));
    const timedOut = failureOf(fetchWithTimeoutRetry(HOST, {}, { timeoutSec: 1, retries: 0, label: 'Query 重写' }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(await timedOut).toMatchObject({ kind: 'timeout' });

    const controller = new AbortController();
    const cancelled = failureOf(fetchWithTimeoutRetry(HOST, {}, { timeoutSec: 10, retries: 2, label: 'Query 重写', externalSignal: controller.signal }));
    controller.abort();
    expect(await cancelled).toMatchObject({ kind: 'cancelled' });
  });

  it('流式开始后读取失败:改写成 502 正文,保留 TT 写的原因,交给调用方处理', async () => {
    enterTT();
    const reason = '响应读取中断：网络连接可能不稳定，或目标服务提前断开了连接。\n\n请求地址: https://example.test/v1/chat/completions';
    fetchMock.mockResolvedValueOnce(failingStream(['data: {"choices":[{"delta":{"content":"半"}}]}\n\n'], new Error(reason)));
    const resp = await fetchWithTimeoutRetry(HOST, {}, { timeoutSec: 10, retries: 2, label: 'Query 重写' });
    expect(resp.status).toBe(502);
    expect(await resp.json()).toEqual({ error: { message: reason } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('正常读完:正文原样交回,分段到达的多字节字符不乱码,没有 Content-Type 的仍然没有', async () => {
    enterTT();
    const bytes = encoder.encode('data: 中文正文\n\n');
    const parts = [bytes.slice(0, 7), bytes.slice(7, 10), bytes.slice(10)];
    fetchMock.mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        const part = parts.shift();
        if (part) controller.enqueue(part);
        else controller.close();
      },
    }), { status: 200 }));
    const resp = await fetchWithTimeoutRetry(HOST, {}, { timeoutSec: 10, retries: 0, label: 'Query 重写' });
    expect(resp.status).toBe(200);
    expect(resp.headers.has('content-type')).toBe(false);
    expect(await resp.text()).toBe('data: 中文正文\n\n');
  });

  it('超时时 TT 正常结束了正文流:按超时报,不把半截正文当成完整的回复', async () => {
    vi.useFakeTimers();
    enterTT();
    fetchMock.mockImplementation(closesOnAbort);
    const pending = failureOf(fetchWithTimeoutRetry(HOST, {}, { timeoutSec: 1, retries: 0, label: 'Query 重写', retryOnTimeout: false }));
    await vi.advanceTimersByTimeAsync(1000);
    const error = await pending;
    expect(error).toMatchObject({ kind: 'timeout' });
    expect(error?.message).toMatch(/超时/);
  });

  it('用户取消时 TT 正常结束了正文流:按取消处理', async () => {
    enterTT();
    fetchMock.mockImplementation(closesOnAbort);
    const controller = new AbortController();
    const pending = failureOf(fetchWithTimeoutRetry(HOST, {}, { timeoutSec: 10, retries: 2, label: 'Query 重写', externalSignal: controller.signal }));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    controller.abort();
    expect(await pending).toMatchObject({ kind: 'cancelled' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('别的请求照旧', () => {
  it('TT 酒馆里浏览器直连服务商的请求:以 AbortError 失败仍按连不上处理并重试', async () => {
    vi.useFakeTimers();
    enterTT();
    fetchMock.mockRejectedValue(aborted());
    const pending = failureOf(fetchWithTimeoutRetry(PROVIDER, {}, { timeoutSec: 10, retries: 1, label: 'Embedding' }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toMatchObject({ kind: 'network' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('原版酒馆里发给酒馆的请求:以 AbortError 失败按连不上处理并重试;读正文失败也一样', async () => {
    vi.useFakeTimers();
    fetchMock.mockRejectedValue(aborted());
    const pending = failureOf(fetchWithTimeoutRetry(HOST, {}, { timeoutSec: 10, retries: 1, label: 'Query 重写' }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toMatchObject({ kind: 'network' });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(failingStream(['data: 半'], new Error('socket closed')));
    expect(await failureOf(fetchWithTimeoutRetry(HOST, {}, { timeoutSec: 10, retries: 0, label: 'Query 重写' }))).toMatchObject({ kind: 'network' });
  });
});
