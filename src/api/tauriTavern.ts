/**
 * TT 酒馆(TauriTavern)的适配。
 *
 * TT 酒馆把酒馆网页装进桌面和手机应用,没有 Node 服务端:页面里给同源的 fetch 打了补丁,
 * /api/* 请求由页面里的路由处理,发给服务商的请求由应用本体(Rust)发出。和原版酒馆不同、本插件要照顾的有三处:
 *
 * 1. 生成接口(/api/backends/chat-completions/generate)出错时默认不回错误,而是回一条「假回复」:
 *    HTTP 200,正文是「[API 错误]」(按界面语言)一行加原因,id 以 tauritavern-error 开头;流式时是同样内容的一个数据块,
 *    随后 [DONE]。同时弹系统通知。请求体带 type: 'quiet' 时才按错误回:非流式请求和流式开始前回 502 + { error: { message, code?, category? } },
 *    流式开始后让读取正文直接失败(读取抛出 Error(原因))。这里的「流式开始」指 TT 建好数据流、回了 200:流式请求的
 *    服务商报错、连接失败、中途断开都在这之后(TT 2.5.1 实测),之前失败的只有请求本身就无效之类。原版酒馆不看 type,TT 也不把它转给服务商,
 *    所以只在 TT 里带上(见 client.ts 的 buildRequestBody、vector/rewrite.ts 的 backendBody)。
 *    旧版 TT(2.4 及以前)流式开始后出错仍回假回复的数据块,这里一并认出来。
 * 2. 第一次连接某个自定义端点时 TT 会问「允许连接到自定义端点？」。点「取消」时生成请求以 AbortError 失败
 *    (我们自己并没有取消),拉取模型列表则回 { cancelled: true, data: [] }。重试只会再问一次,所以按配置问题报出、不自动重试。
 * 3. 原因是 TT 按界面语言写好的一段话:网络问题是固定的开头(见 NETWORK_LEADS),后面是处理建议和「请求地址: …」;
 *    服务商的报错多为「<服务商> endpoint failed with status N: 原话」,400、401、403 只有原话,用 200 报的错是「<服务商>: 原话」;
 *    上下文超长是「model.context_overflow: 原话」,服务商的回复不是有效 JSON 是「model.upstream_invalid_response: …」。
 *
 * 另有两处与请求无关:
 * - 任何失败的后端命令(限流、取消、冲突除外)都会让 TT 在页面里弹一条红色的「后端错误」,调用方关不掉;
 *   扩展的版本检查也算(见 memory/update.ts 的 rememberedUnreachable)。
 * - 导出:没挂到页面上的 <a download> 的 click() 由 TT 接走另存。2.4 起桌面版和安卓弹「另存为」、iOS 弹分享窗口,
 *   取消就不保存、也不提示;更早的版本直接存进下载目录。保存好后 TT 弹「导出完成」。本插件拿不到结果,只能说明怎么确认(TT_EXPORT_HINT)。
 */

import { ApiError, apiFailure, classifyHttpFailure, invalidResponse, networkFailure, sanitizeDetail } from './errors';

/** 当前页面是否运行在 TT 酒馆里(init.js 设 __TAURI_RUNNING__,bootstrap.js 挂 __TAURITAVERN__)。 */
export function onTauriTavern(): boolean {
  const g = globalThis as { __TAURI_RUNNING__?: unknown; __TAURITAVERN__?: unknown };
  return g.__TAURI_RUNNING__ === true || (!!g.__TAURITAVERN__ && typeof g.__TAURITAVERN__ === 'object');
}

/** TT 酒馆里导出后的说明:文件交给 TT 之后,存没存要看用户在 TT 的窗口里怎么选。 */
export const TT_EXPORT_HINT = '如果弹出了窗口，在窗口里选好保存位置；看到 TT 酒馆的「导出完成」提示就是保存好了。';

/** 发给酒馆自己的请求(站内路径或同源地址)。TT 里这些由页面内的路由处理,发给服务商的直连请求不经过它。 */
export function hostRequestUrl(url: string): boolean {
  if (/^\/(?!\/)/.test(url)) return true;
  try {
    return typeof location !== 'undefined' && new URL(url, location.href).origin === location.origin;
  } catch {
    return false;
  }
}

/** 因取消而失败(DOMException 或 name 为 AbortError 的错误)。 */
export function isAbortError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError';
}

/** TT 的假回复:非流式回复和流式数据块的 id 以 tauritavern-error 开头。 */
export function isTauriErrorReply(id: unknown): boolean {
  return typeof id === 'string' && id.startsWith('tauritavern-error');
}

/** 假回复正文是「[API 错误]」一行加原因:去掉第一行的标签,留下原因。 */
export function tauriErrorMessage(content: string): string {
  return content.replace(/^\s*\[[^\]\n]{1,40}\][ \t]*\r?\n/, '').trim();
}

/** TT 报的一次失败。 */
export interface TauriFailure {
  /** TT 写好的原因(假回复已去掉标签行) */
  message: string;
  /** 网络问题的代码,如 network.timeout(只有 502 正文和模型列表的报错里有) */
  code?: string;
  /** 分类,网络问题是 network */
  category?: string;
}

/** 502 正文 { error: { message, code?, category? } }:TT 对 type: 'quiet' 的请求报错的样子。认不出时返回 null。 */
export function tauriEnvelope(text: string): TauriFailure | null {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  const error = data && typeof data === 'object' ? (data as { error?: unknown }).error : undefined;
  if (!error || typeof error !== 'object' || Array.isArray(error)) return null;
  const { message, code, category } = error as Record<string, unknown>;
  if (typeof message !== 'string') return null;
  return {
    message,
    ...(typeof code === 'string' && code ? { code } : {}),
    ...(typeof category === 'string' && category ? { category } : {}),
  };
}

export type TauriNetworkCode =
  | 'timeout' | 'connect_failed' | 'proxy_failed' | 'dns_failed' | 'tls_failed' | 'body_interrupted' | 'redirect_rejected' | 'request_failed';

/**
 * 网络问题第一行的开头(英文、简体中文、繁体中文界面;其他语言 TT 用英文)。
 * 流式中途失败和假回复只有这段话,没有代码,靠它认。
 */
const NETWORK_LEADS: ReadonlyArray<readonly [TauriNetworkCode, readonly string[]]> = [
  ['timeout', ['The request timed out before the target service responded.', '请求超时：', '請求逾時：']],
  ['connect_failed', ['Could not connect to the target service.', '连接目标服务失败：', '連線到目標服務失敗：']],
  ['proxy_failed', ['Could not connect through the configured proxy.', '代理连接失败：', '代理連線失敗：']],
  ['dns_failed', ['Could not find the target service address.', '找不到目标服务地址：', '找不到目標服務位址：']],
  ['tls_failed', ['Could not establish a secure connection.', '安全连接失败：', '安全連線失敗：']],
  ['body_interrupted', ['The response was interrupted while it was being read.', '响应读取中断：', '回應讀取中斷：']],
  ['redirect_rejected', ['The endpoint redirect was rejected.', '接口重定向已被拒绝。', '接口重新導向已被拒絕。']],
  ['request_failed', ['Network request failed.', '网络请求失败：', '網路請求失敗：']],
];
const NETWORK_CODES = new Set<string>(NETWORK_LEADS.map(([code]) => code));
/** 网络问题后面附的处理建议:是写给 TT 自己的设置的,不放进细节。 */
const NETWORK_ACTIONS = new Set([
  'Check your network, VPN, proxy, or custom endpoint address, then try again.',
  '请检查网络连接、VPN、代理或自定义接口地址，然后重试。',
  '請檢查網路連線、VPN、代理或自訂接口位址，然後重試。',
]);

/** 这次失败是不是网络问题、是哪一种;不是时返回空串。 */
export function tauriNetworkCode(failure: TauriFailure): TauriNetworkCode | '' {
  const coded = /^network\.([a-z_]+)$/.exec(failure.code ?? '')?.[1];
  if (coded && NETWORK_CODES.has(coded)) return coded as TauriNetworkCode;
  if (failure.category === 'network') return 'request_failed';
  const first = failure.message.trimStart().split(/\r?\n/, 1)[0] ?? '';
  return NETWORK_LEADS.find(([, leads]) => leads.some(lead => first.startsWith(lead)))?.[0] ?? '';
}

const STATUS_SAYS = /\bfailed with status (\d{3})\b:?\s*/;
const CONTEXT_OVERFLOW = 'model.context_overflow:';
const INVALID_RESPONSE = 'model.upstream_invalid_response:';
/** TT 没拿到具体原因时的说法。 */
const NO_REASON = /^(?:Generation request failed|Upstream request failed)\.?$/i;

/** 原因里服务商自己说的部分,以及 TT 写明的状态码(「xxx endpoint failed with status N: 原话」)。 */
export function tauriProviderWords(message: string): { status?: number; text: string } {
  const text = message.trim();
  const status = STATUS_SAYS.exec(text);
  if (status) return { status: Number(status[1]), text: text.slice(status.index + status[0].length).trim() };
  for (const prefix of [CONTEXT_OVERFLOW, INVALID_RESPONSE]) {
    if (text.startsWith(prefix)) return { text: text.slice(prefix.length).trim() };
  }
  return { text };
}

/** 网络问题的说明。detail 是去掉处理建议后的原话。 */
function networkWording(code: TauriNetworkCode, detail: string): ApiError {
  switch (code) {
    case 'timeout':
      return apiFailure('network', 'API 服务器没有及时响应', '服务商繁忙或网络不稳；可以稍后重试，经常这样请检查网络或代理。', { detail });
    case 'dns_failed':
      return networkFailure('ENOTFOUND', { detail });
    case 'tls_failed':
      return networkFailure('certificate', { detail });
    case 'proxy_failed':
      return apiFailure('network', '通过代理连接 API 服务器失败', '请检查 TT 酒馆的代理设置，或确认代理还能用。', { detail });
    case 'body_interrupted':
      return apiFailure('network', '读取 API 的回复时连接断开了', '多半是网络不稳，或服务商提前断开了连接；可以重试。', { detail });
    case 'redirect_rejected':
      return apiFailure('config', 'API 地址发生了跳转，TT 酒馆不跟随跳到别的网站', '请把 API 地址改成跳转之后的最终地址。', { detail });
    default:
      return networkFailure('', { detail });
  }
}

/** 状态码是猜的(TT 只转来原话):标题里不写状态码,细节放 TT 转来的原话。 */
function withoutStatus(error: ApiError, message: string): ApiError {
  return apiFailure(error.kind, error.title.replace(/（HTTP \d{3}）$/, ''), error.hint, {
    detail: sanitizeDetail(message), partial: error.partial, retryable: error.retryable,
  });
}

/** 把 TT 报的失败翻译成 ApiError(说法与原版酒馆下的同类错误一致)。 */
export function classifyTauriFailure(failure: TauriFailure): ApiError {
  const code = tauriNetworkCode(failure);
  if (code) {
    const lines = failure.message.split(/\r?\n/).map(line => line.trim()).filter(line => line && !NETWORK_ACTIONS.has(line));
    return networkWording(code, sanitizeDetail([`network.${code}`, ...lines].join(' · ')));
  }
  const message = failure.message.trim();
  if (!message || NO_REASON.test(message)) {
    return apiFailure('upstream', 'TT 酒馆报告请求失败，但没有说明原因', '可以重试；仍然失败时请核对 API 地址、模型名和密钥。', { detail: sanitizeDetail(message) });
  }
  const words = tauriProviderWords(message);
  // 服务商回了错误状态:状态码是真的,照常归类(限流、服务商出错、地址不对等)
  if (words.status) return classifyHttpFailure({ status: words.status, body: words.text, provider: true });
  if (message.startsWith(CONTEXT_OVERFLOW)) {
    return withoutStatus(classifyHttpFailure({ status: 413, body: words.text, provider: true }), message);
  }
  if (message.startsWith(INVALID_RESPONSE)) return invalidResponse(words.text);
  // 只有原话:多是服务商的 400、401、403(看不到是哪个)或用 200 报的错,也可能是 TT 自己的报错。
  // 说的是余额、额度的按额度不足(有的服务商余额不足时回 403);其余按 400 归类,原话说的是密钥问题时按 401
  const unknownStatus = classifyHttpFailure({ body: message, provider: true });
  if (unknownStatus.kind === 'quota') return unknownStatus;
  return withoutStatus(classifyHttpFailure({ status: 400, body: message, provider: true, maskedAuth: true }), message);
}

/** 读取失败的错误里的原因。 */
export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : '';
}

/**
 * 流式开始后出错(TT 让读取失败,或旧版 TT 发来假回复的数据块)。
 * 已经收到正文的按「中途中断」报,把收到的正文放进 partial(和原版酒馆下服务商中断回复时一样);没收到的按原因归类。
 */
export function tauriStreamFailure(message: string, partial: string): ApiError {
  const failure = classifyTauriFailure({ message });
  if (!partial.trim()) return failure;
  return apiFailure('server', '服务商中途中断了回复', '通常是网络不稳或服务商临时出错，稍后重试。', {
    detail: [failure.title, failure.detail].filter(Boolean).join(' · '), partial,
  });
}

/** 在「允许连接到自定义端点？」的提示里点了取消。 */
export function tauriCancelled(): ApiError {
  return apiFailure('config', 'TT 酒馆取消了这次请求',
    '多半是在「允许连接到自定义端点？」的提示里点了取消。要使用这个 API 地址，请重新发起，并在提示里点「信任并连接」。',
    { retryable: false });
}

/** 把读取正文时的失败改写成 TT 在流式开始前报错用的 502 正文,交给按响应处理的调用方(查询重写经酒馆后端转发时)。 */
export function tauriFailureResponse(error: unknown): Response {
  return new Response(JSON.stringify({ error: { message: errorText(error) } }), {
    status: 502,
    headers: { 'Content-Type': 'application/json' },
  });
}
