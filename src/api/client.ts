import { getContext, type STContext } from '@/st/context';
import { reactive, watch } from 'vue';
import {
  apiSettings, MAIN_API_FALLBACK_TOKENS, normalizeChannelMaxTokens, normalizeChannelTemperature, normalizeMainApiMaxTokens,
  type ApiChannel,
} from './settings';
import {
  ApiError, apiFailure, classifyHttpFailure, describeFailure, emptyReply, filteredReply, finishKind, interruptedReply,
  invalidResponse, networkFailure, parseUpstreamError, sanitizeDetail, statusFromText, timeoutFailure,
  truncatedReply, type ReplyMeta, type TimeoutInfo,
} from './errors';
import { normalizeApiUrl as normalizeUrl } from './url';
import { parseCustomHeaders, parseCustomRequest, type CustomRequest, type CustomRequestSource } from './customRequest';
import {
  classifyTauriFailure, errorText, isAbortError, isTauriErrorReply, onTauriTavern, tauriCancelled, tauriEnvelope, tauriErrorMessage,
  tauriStreamFailure,
} from './tauriTavern';

export { ApiError } from './errors';

/**
 * 通过 SillyTavern 的服务端代理调用任意 OpenAI 兼容端点。
 *
 * 关键:以 chat_completion_source='openai' + reverse_proxy(base url)+ proxy_password(key)
 * 走 /api/backends/chat-completions/generate。请求由 ST 服务端转发,
 * 因此没有浏览器 CORS 问题,也无需把密钥存进 ST 的 secrets。
 */

export const GENERATE_URL = '/api/backends/chat-completions/generate';
const DEFAULT_TIMEOUT_SEC = 180;
/** 流式请求的总上限:超时设置的 3 倍,至少这么多秒(超时设置在流式请求里按空闲时长计算)。 */
const STREAM_TOTAL_MIN_SEC = 600;

export interface ChatMsg {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** 测试渠道时备用的 /v1 形式。只在首个地址明确返回 404/405 时才会尝试。 */
function alternateUrl(url: string): string {
  return /\/v1$/i.test(url) ? url.replace(/\/v1$/i, '') : `${url}/v1`;
}

export interface RequestOptions {
  signal?: AbortSignal;
  /** 仅流式请求:每次非空文本增量后传入累计原文(未 trim),而非单个片段。 */
  onDelta?: (text: string) => void;
  /** 只读观察(摘要失败诊断用):发出前、收到响应、读完回复时各通知一次;观察器出错不影响请求。 */
  onResponse?: ResponseObserver;
}

/** 一次请求的基本情况:是否流式、酒馆返回的 HTTP 状态、回复里的结束原因等。不含地址、密钥、请求头和内容。 */
export interface ResponseInfo {
  stream: boolean;
  status?: number;
  finishReason?: string;
  /** 发出前:实际发出的请求里与排查有关的几项 */
  sent?: SentInfo;
  /** 读完回复后:服务商报告的输出 token 数、有没有收到思考内容、正文长度 */
  outputTokens?: number;
  sawReasoning?: boolean;
  textChars?: number;
  /** 流式回复怎么结束的:收到 [DONE]、连接直接结束、不是 SSE 而是整段 JSON */
  streamEnd?: SseEnd;
}
export type ResponseObserver = (info: ResponseInfo) => void;

/** 发出的请求:消息条数、末尾的预填充发没发、最大输出、自定义请求体里的参数名、「排除参数」、思考强度。 */
export interface SentInfo {
  messages: number;
  prefill: boolean;
  maxTokens?: number;
  /** 自定义请求体里实际发出的参数名(不含思考强度下拉生成的 reasoning_effort) */
  params: string[];
  excluded: string[];
  /** 思考强度下拉的设置值,没设是空串 */
  effort: string;
  /** 实际发出的 reasoning_effort(来自下拉或自定义请求体,同名时自定义的为准);没发出是空串 */
  effortSent: string;
}

type SseEnd = 'done' | 'eof' | 'json';

function validTimeoutSec(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : DEFAULT_TIMEOUT_SEC;
}

/** 交给请求任务的超时控制。 */
interface TimeoutControl {
  signal: AbortSignal;
  /** 流式请求每读到一段数据(含 SSE 注释、心跳和思考增量)调用一次:重新计算空闲时长。非流式请求为空操作。 */
  touch: () => void;
  /** 流式请求已收到的正文;超时时放进错误的 partial。 */
  partial: string;
}

/**
 * 给请求套超时。外部 signal 仍可提前取消;只有本函数的定时器触发时才转换成明确的超时报错。
 * - 非流式(默认):超时覆盖整次请求,包括 fetch 建连和读取 JSON。
 * - 流式(idle=true):超时按「多久没有收到数据」计算,每次 touch() 重新计时,正常吐字的长回复不会被切断;
 *   另设总上限(超时的 3 倍,至少 600 秒),防止服务商一直只发心跳。超时时把已收到的正文放进 partial。
 */
async function withTimeout<T>(
  timeoutSec: number,
  externalSignal: AbortSignal | undefined,
  label: string,
  task: (control: TimeoutControl) => Promise<T>,
  idle = false,
): Promise<T> {
  const ctrl = new AbortController();
  // 定时器在回调里改写状态,放在对象里,免得类型收窄把它当成一直为 null
  const state: { timedOut: NonNullable<TimeoutInfo['mode']> | null; received: boolean } = { timedOut: null, received: false };
  const onExternalAbort = () => ctrl.abort();
  if (externalSignal?.aborted) onExternalAbort();
  else externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

  const fire = (mode: NonNullable<TimeoutInfo['mode']>) => () => {
    state.timedOut = mode;
    ctrl.abort();
  };
  const waitMs = Math.max(1000, timeoutSec * 1000);
  let timer = setTimeout(fire(idle ? 'idle' : 'total'), waitMs);
  const totalSec = idle ? Math.max(timeoutSec * 3, STREAM_TOTAL_MIN_SEC) : 0;
  const totalTimer = idle ? setTimeout(fire('stream-total'), totalSec * 1000) : undefined;
  const control: TimeoutControl = {
    signal: ctrl.signal,
    touch: () => {
      if (!idle || state.timedOut) return;
      state.received = true;
      clearTimeout(timer);
      timer = setTimeout(fire('idle'), waitMs);
    },
    partial: '',
  };

  try {
    return await task(control);
  } catch (e) {
    const mode = state.timedOut;
    if (mode) {
      throw timeoutFailure(label, mode === 'stream-total' ? totalSec : timeoutSec, { mode, received: state.received, partial: control.partial });
    }
    throw e;
  } finally {
    clearTimeout(timer);
    if (totalTimer) clearTimeout(totalTimer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

/**
 * fetch 本身抛出的 TypeError 只可能是浏览器连不上酒馆;取消与超时原样交给上层。
 * TT 酒馆里我们没有取消、fetch 却以 AbortError 失败:是在「允许连接到自定义端点？」的提示里点了取消(见 tauriTavern.ts)。
 */
async function fetchHost(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (e) {
    if (e instanceof TypeError && !init.signal?.aborted) throw networkFailure(e.message, { toHost: true });
    if (isAbortError(e) && !init.signal?.aborted && onTauriTavern()) throw tauriCancelled();
    throw e;
  }
}

/** TT 酒馆对 type: 'quiet' 的非流式请求、以及流式开始前报的错:502 + { error: { message, code?, category? } }。 */
function tauriHostFailure(resp: Response, text: string): ApiError | null {
  if (resp.status !== 502 || !onTauriTavern()) return null;
  const failure = tauriEnvelope(text);
  return failure ? classifyTauriFailure(failure) : null;
}

/** TT 酒馆的假回复(非流式回复或整段 JSON):正文是「[API 错误]」加原因。 */
function tauriReplyFailure(data: any): ApiError | null {
  if (!isTauriErrorReply(data?.id)) return null;
  const choice = data?.choices?.[0];
  return classifyTauriFailure({ message: tauriErrorMessage(textOf(choice?.message?.content) || textOf(choice?.delta?.content)) });
}

/**
 * 发起一次补全请求,返回文本内容。
 */
export async function requestCompletion(
  channel: ApiChannel,
  messages: ChatMsg[],
  opts: RequestOptions = {},
): Promise<string> {
  return requestCompletionAtUrl(channel, messages, normalizeUrl(channel.url), opts);
}

/** 自定义请求头或请求体填写有误:写明是哪个 API 的哪一段、错在哪里。带着读不出来的设置不发请求。 */
function customRequestFailure(name: string | undefined, field: string, error: string): ApiError {
  return apiFailure('config', `「${name || '未命名渠道'}」的${field}填写有误`, `${error}。请在该 API 的设置里改正后重试。`);
}

/** 渠道的自定义请求头、请求体(读成对象);填写有误时抛出说明。 */
function customRequestOf(channel: CustomRequestSource & { name?: string }): CustomRequest {
  const parsed = parseCustomRequest(channel);
  if (!parsed.ok) throw customRequestFailure(channel.name, parsed.field, parsed.error);
  return parsed.value;
}

/**
 * 构造发给 ST 代理的请求体(纯函数,便于测两条分支的产物)。
 *
 * 两条分支,按渠道有没有设思考强度、有没有填自定义请求头或请求体二选一:
 *
 * ① 都没有(reasoningEffort 为空 = auto,自定义两项留空):走 `chat_completion_source: 'openai'`,
 *    与加这些功能之前**逐字节一致**——存量用户零变化。
 *
 * ② 设了其中任何一项(思考强度被「排除参数」去掉的不算):走 `'custom'`。因为 ST 代理对 openai 源的 reasoning_effort 卡**模型名白名单**
 *    (src/constants.js 的 OPENAI_REASONING_EFFORT_MODELS,精确匹配 o1/o3/gpt-5 那批),
 *    模型名对不上就静默丢弃、还照样返回 200(实测确认),用户设了却无效且看不出来;
 *    openai 源也没有地方带别的请求头和请求体参数。
 *    custom 源的 custom_include_headers、custom_include_body 由服务端 mergeObjectWithYaml 直接并进上游的请求头和请求体,
 *    不过任何白名单,任意字段/嵌套对象都能透传(1.12.13 和 1.15.0 的 src/endpoints/backends/chat-completions.js 都是这样)。
 *
 * 两条路都仍然走 ST 服务端转发(同一个 /generate 端点),没有浏览器直连,
 * 因此 CORS、密钥不落浏览器、SSE 转发等性质完全不变。
 *
 * custom 源的两个坑(都已规避):
 * - 它**不读 proxy_password**,只读 ST 自己存的 Custom 密钥,所以 key 必须靠
 *   custom_include_headers 注入 Authorization(服务端 `...headers` 排在默认
 *   Authorization 之后,覆盖成立);
 * - custom_include_* 是 YAML 字符串且**解析失败会静默忽略**(util.js 的 catch 是空的)。
 *   key 里带 `:` `#` `{` 或以 `*` 开头都会让 YAML 解析炸 → header 没注入 →
 *   退回用 ST 的 Custom 密钥,可能把用户另一个服务商的 key 发到本端点。
 *   故一律用 JSON.stringify 生成(YAML 是 JSON 的超集),转义交给它,不手拼;
 *   用户填的自定义请求头、请求体也先在浏览器里读成对象(api/customRequest.ts),填写有误时报错、不发请求。
 *
 * 自定义两项的先后:
 * - 请求头:先放按密钥生成的 Authorization,再放用户填的;用户自己写了 Authorization 就用用户的。
 * - 请求体:服务端把 custom_include_body 铺在 model、temperature、max_tokens 等之后,同名时以用户填的为准;
 *   思考强度下拉生成的 reasoning_effort 也会被用户填的同名参数盖掉。
 * - 「排除参数」在合并之后生效:列出的名称不论来自思考强度下拉还是自定义请求体,都不发(与酒馆「附加参数」的先加后删一致)。
 *
 * 另:请求体固定带 `tool_choice: 'none'`,这是给第三方 fetch 拦截器的声明式放行握手。
 * 酒馆助手预设脚本(如 Kemini Dramatron 面板)可能 monkey-patch `window.parent.fetch`,
 * 拦截所有 `/api/backends/…/generate` 请求并塞入合成工具 + 控制消息,把摘要劫持成
 * 工具调用(实测拖慢数倍)。这类拦截器普遍支持「调用方自带 tool_choice 就放行」
 * (Dramatron 的 callerControlsTools 对 'none' 明确 bypass),所以我们主动声明不用工具。
 * 对上游无影响:ST 服务端只在 tools 为非空数组时才转发 tool_choice
 * (src/endpoints/backends/chat-completions.js),本函数从不发 tools,该字段到不了服务商。
 *
 * 在 TT 酒馆里另带 `type: 'quiet'`:没有它,TT 出错时回一条「[API 错误]」开头的假回复(HTTP 200),
 * 会被当成模型的回答;带上后按错误返回(见 tauriTavern.ts)。原版酒馆不带,请求与以前相同。
 * 它在「排除参数」之后加上,排除不掉;TT 不把它转给服务商。
 *
 * (思考强度、tool_choice 两部分与柏宝绘 src/api/client.ts 的同名函数同源;自定义请求头、请求体是本插件加的。)
 */
export function buildRequestBody(
  channel: ApiChannel,
  messages: ChatMsg[],
  reverseProxy: string,
  stream: boolean,
  custom: CustomRequest = customRequestOf(channel),
): Record<string, unknown> {
  const effort = channel.reasoningEffort?.trim() ?? '';
  const excluded = new Set((channel.excludeParams ?? []).map(p => p.trim()).filter(Boolean));
  // 先合并再排除:思考强度生成的 reasoning_effort 在前、自定义请求体在后(同名以它为准),合并完再去掉「排除参数」里的名称
  const merged = { ...(effort ? { reasoning_effort: effort } : {}), ...custom.body };
  const includeBody = Object.fromEntries(Object.entries(merged).filter(([name]) => !excluded.has(name)));
  // 排除之后什么都不剩、也没填请求头时走 openai 源,与没设思考强度时的请求相同
  const viaCustom = Object.keys(custom.headers).length > 0 || Object.keys(includeBody).length > 0;
  const common = {
    model: channel.model,
    messages,
    // 渠道弹窗里清空温度或最大输出时会存成空串;只发有效数值,非法时用默认值(1.0、65535)
    temperature: normalizeChannelTemperature(channel.temperature),
    max_tokens: normalizeChannelMaxTokens(channel.maxTokens),
    stream,
    // 不用工具:见函数头注释,防第三方 fetch 拦截器把摘要改写成工具调用
    tool_choice: 'none',
    // 静默:不影响主对话状态
    presence_penalty: 0,
    frequency_penalty: 0,
  };

  const body: Record<string, unknown> = viaCustom
    ? {
        chat_completion_source: 'custom',
        custom_url: reverseProxy,
        custom_include_headers: JSON.stringify({ Authorization: `Bearer ${channel.key || ''}`, ...custom.headers }),
        ...(Object.keys(includeBody).length ? { custom_include_body: JSON.stringify(includeBody) } : {}),
        ...common,
      }
    : {
        chat_completion_source: 'openai',
        reverse_proxy: reverseProxy,
        proxy_password: channel.key || '',
        ...common,
      };

  // 排除参数:把用户指定的字段从 body 删掉,规避不接受这些参数的兼容端点报错。
  // 注:固定路由字段(chat_completion_source/reverse_proxy 等)不应被删,但全凭用户填写,
  // 这里只做忠实剔除——文案会提示填采样参数名(temperature/max_tokens/...)。
  for (const key of excluded) delete body[key];
  if (onTauriTavern()) body.type = 'quiet';
  return body;
}

/**
 * 本次请求实际发送的最大输出;被「排除参数」去掉时由服务商自行决定。
 * 自定义请求体里写了 max_tokens 时,发给服务商的是那个数(见 buildRequestBody)。
 */
function sentMaxTokens(channel: ApiChannel, custom: CustomRequest): number | undefined {
  if ((channel.excludeParams ?? []).some(p => p.trim() === 'max_tokens')) return undefined;
  const override = custom.body.max_tokens;
  return typeof override === 'number' && Number.isFinite(override) ? override : normalizeChannelMaxTokens(channel.maxTokens);
}

async function requestCompletionAtUrl(
  channel: ApiChannel,
  messages: ChatMsg[],
  reverseProxy: string,
  opts: RequestOptions = {},
): Promise<string> {
  const ctx = getContext();
  if (!ctx) throw apiFailure('config', '酒馆上下文还没准备好', '请等页面加载完成后重试。');
  if (!channel.url?.trim() || !channel.model) {
    throw apiFailure('config', `「${channel.name || '未命名渠道'}」还没有填写${!channel.url?.trim() ? ' API 地址' : '模型名'}`, '请先在对应的 API 设置里补全。');
  }
  // 整理后为空的地址不能交给酒馆转发,直接报错
  if (!reverseProxy) {
    throw apiFailure('config', `「${channel.name || '未命名渠道'}」的 API 地址不完整`, '请填写以 http:// 或 https:// 开头的完整地址，如 https://api.example.com/v1。');
  }

  const stream = channel.stream ?? false;
  // 预填充开关(渠道默认关;值为 false 时丢掉末尾那条 assistant 预填充消息)。
  // 摘要/批量请求会在末尾追加一条 assistant 预填充引导思维链;对不支持预填充(不续写)的端点
  // 形同浪费、个别端点还要求「最后一条须为 user」。关掉只是不发它,思维链引导仍由 system 清单承担。
  const outMessages =
    channel.prefill === false && messages[messages.length - 1]?.role === 'assistant'
      ? messages.slice(0, -1)
      : messages;
  const custom = customRequestOf(channel);
  const body = buildRequestBody(channel, outMessages, reverseProxy, stream, custom);
  const maxTokens = sentMaxTokens(channel, custom);

  const timeoutSec = validTimeoutSec(channel.timeoutSec);
  // 诊断信息只在有观察器时才整理;整理或观察器出错都吞掉,不影响请求
  const observe = (make: () => ResponseInfo) => {
    if (!opts.onResponse) return;
    try { opts.onResponse(make()); } catch { /* 诊断出错不能影响请求 */ }
  };
  const sentInfo = (): SentInfo => {
    let sentBody: Record<string, unknown> = {};
    if (typeof body.custom_include_body === 'string') {
      try { sentBody = JSON.parse(body.custom_include_body) as Record<string, unknown>; } catch { /* 自己生成的 JSON,读不出就不列 */ }
    }
    const effortSent = sentBody.reasoning_effort;
    return {
      messages: outMessages.length,
      prefill: outMessages[outMessages.length - 1]?.role === 'assistant',
      maxTokens,
      params: Object.keys(sentBody).filter(name => Object.prototype.hasOwnProperty.call(custom.body, name)),
      excluded: (channel.excludeParams ?? []).map(p => p.trim()).filter(Boolean),
      effort: channel.reasoningEffort?.trim() ?? '',
      effortSent: effortSent === undefined ? '' : typeof effortSent === 'string' ? effortSent.trim() : String(effortSent),
    };
  };
  // 流式请求按空闲时长计时(见 withTimeout),非流式按整次请求计时
  return withTimeout(timeoutSec, opts.signal, 'API 请求', async control => {
    const { signal } = control;
    observe(() => ({ stream, sent: sentInfo() }));
    const resp = await fetchHost(GENERATE_URL, {
      method: 'POST',
      headers: ctx.getRequestHeaders(),
      body: JSON.stringify(body),
      signal,
    });
    observe(() => ({ stream, status: resp.status }));

    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      throw tauriHostFailure(resp, text) ?? classifyHttpFailure({ status: resp.status, statusText: resp.statusText, body: text });
    }

    // 流式:按 SSE 增量拼接;非流式:直接解析 JSON。
    if (stream) {
      control.touch(); // 服务商已开始响应
      const reply = await readSseContent(resp, signal, opts.onDelta, control);
      observe(() => ({ stream, status: resp.status, ...replyInfo(reply), streamEnd: reply.end }));
      return finishReply(reply.text, { ...reply.meta, maxTokens });
    }

    let data: any;
    try {
      data = await resp.json();
    } catch (e) {
      if (e instanceof SyntaxError) throw invalidResponse(e.message);
      throw e;
    }
    const tauri = tauriReplyFailure(data);
    if (tauri) throw tauri;
    if (data?.error) throw envelopeFailure(data);
    const reply = parseCompletion(data);
    observe(() => ({ stream, status: resp.status, ...replyInfo(reply) }));
    return finishReply(reply.text, { ...reply.meta, maxTokens });
  }, stream);
}

/** 读完的回复里给诊断的几项(不含正文)。 */
function replyInfo(reply: { text: string; meta: ReplyMeta }): Pick<ResponseInfo, 'finishReason' | 'outputTokens' | 'sawReasoning' | 'textChars'> {
  return { finishReason: reply.meta.finishReason, outputTokens: reply.meta.outputTokens, sawReasoning: !!reply.meta.sawReasoning, textChars: reply.text.length };
}

/**
 * 截断、内容审核、服务端中断都要明确报出来:模型写到一半的 JSON 不能当成完整结果,
 * 也不能被笼统地说成「格式错误」。半截回复放进 ApiError.partial,由调用方决定是否保留。
 */
function finishReply(text: string, meta: ReplyMeta): string {
  switch (finishKind(meta.finishReason)) {
    case 'truncated': throw truncatedReply(meta, text);
    case 'filtered': throw filteredReply(meta, text);
    case 'interrupted': throw interruptedReply(meta, text);
  }
  if (!text) throw emptyReply(meta);
  return text;
}

/** 酒馆非流式代理把上游错误改写为 200 + { error: { message: statusText }, quota_error }。 */
export function envelopeFailure(data: any): ApiError {
  const message = data?.error && typeof data.error === 'object' ? String(data.error.message ?? '') : typeof data?.error === 'string' ? data.error : '';
  return classifyHttpFailure({ status: statusFromText(message), body: data, quotaFlag: data?.quota_error === true });
}

/** content 既可能是字符串,也可能是 [{ type:'text', text }] 分段。 */
function textOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map(part => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : '')).join('');
  }
  return '';
}

/** 优先取能识别的结束原因(OpenRouter 的 native_finish_reason、Anthropic 的 stop_reason 等)。 */
function finishReasonOf(json: any): string | undefined {
  const choice = json?.choices?.[0];
  const values = [choice?.finish_reason, choice?.native_finish_reason, choice?.stop_reason, json?.stop_reason, json?.delta?.stop_reason]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
  return values.find(v => finishKind(v)) ?? values[0];
}

function outputTokensOf(json: any): number | undefined {
  const value = json?.usage?.completion_tokens ?? json?.usage?.output_tokens;
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** 从标准 OpenAI(及兼容 Anthropic 结构)的完整响应体提取文本与结束信息。 */
function parseCompletion(data: any): { text: string; meta: ReplyMeta } {
  const choice = data?.choices?.[0];
  const text = (textOf(choice?.message?.content) || textOf(choice?.text) || textOf(data?.content)).trim();
  const reasoning = textOf(choice?.message?.reasoning_content) || textOf(choice?.message?.reasoning);
  return { text, meta: { finishReason: finishReasonOf(data), outputTokens: outputTokensOf(data), sawReasoning: !!reasoning.trim() } };
}

/**
 * 读取 SSE 流(text/event-stream),拼接 delta.content,同时记下结束原因。
 * ST 的 generate 端点在 stream=true 时透传上游 SSE:每行 `data: {json}`,以 `data: [DONE]` 结束。
 * 有的中转无视 stream 直接回整段 JSON,或把错误写成普通 JSON;没有任何 data 行时按整体 JSON 处理。
 * progress:每读到一段数据就通知超时控制重新计时,并记下已拼好的正文(超时时作为 partial)。
 * end 只给诊断看:收到 [DONE]、连接直接结束,还是根本不是 SSE(整段 JSON)。
 */
async function readSseContent(
  resp: Response,
  signal: AbortSignal,
  onDelta?: (text: string) => void,
  progress?: Pick<TimeoutControl, 'touch' | 'partial'>,
): Promise<{ text: string; meta: ReplyMeta; end: SseEnd }> {
  const reader = resp.body?.getReader();
  if (!reader) {
    // 无法流式读取(理论上不会):退回当作整体 JSON 处理
    const data = await resp.json().catch(() => null);
    signal.throwIfAborted();
    const tauri = tauriReplyFailure(data);
    if (tauri) throw tauri;
    if (data?.error) throw envelopeFailure(data);
    const reply = data ? parseCompletion(data) : { text: '', meta: {} };
    if (reply.text) onDelta?.(reply.text);
    signal.throwIfAborted();
    return { ...reply, end: 'json' };
  }
  const decoder = new TextDecoder();
  let buf = '';
  let out = '';
  let reachedEof = false;
  let sawData = false;
  let plain = '';
  const meta: ReplyMeta = {};
  // 主动打断 reader.read,不只依赖 fetch 实现对 signal 的转发。
  // 不等待底层 cancel 完成,避免上游清理阻塞取消/超时错误的返回。
  const cancelReader = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancelReader, { once: true });

  const readLine = (line: string): boolean => {
    signal.throwIfAborted();
    const t = line.trim();
    if (!t) return false;
    if (!t.startsWith('data:')) {
      // 注释、event/id/retry 字段是 SSE 协议本身;其余文本留作「整段 JSON」兜底。
      if (!sawData && !/^(?::|event:|id:|retry:)/.test(t) && plain.length < 65536) plain += line + '\n';
      return false;
    }
    const payload = t.slice(5).trim();
    if (payload === '[DONE]') return true;
    let json;
    try {
      json = JSON.parse(payload);
    } catch {
      // 单行 JSON 解析失败忽略;回调异常及上游错误不能在此吞掉。
      return false;
    }
    sawData = true;
    if (json?.error) throw classifyHttpFailure({ body: json });
    const choice = json?.choices?.[0];
    // 旧版 TT 酒馆流式开始后出错时发来的假回复数据块(见 tauriTavern.ts)
    if (isTauriErrorReply(json?.id)) {
      throw tauriStreamFailure(tauriErrorMessage(textOf(choice?.delta?.content) || textOf(choice?.message?.content)), out);
    }
    const delta = textOf(choice?.delta?.content) || textOf(choice?.message?.content) || textOf(choice?.text)
      || (json?.type === 'content_block_delta' ? textOf(json?.delta?.text) : '');
    if (textOf(choice?.delta?.reasoning_content) || textOf(choice?.delta?.reasoning)) meta.sawReasoning = true;
    const finish = finishReasonOf(json);
    if (finish) meta.finishReason = finish;
    const tokens = outputTokensOf(json);
    if (tokens !== undefined) meta.outputTokens = tokens;
    if (delta.length > 0) {
      out += delta;
      if (progress) progress.partial = out;
      onDelta?.(out);
      signal.throwIfAborted();
    }
    return false;
  };

  const finish = (end: SseEnd): { text: string; meta: ReplyMeta; end: SseEnd } => {
    if (!sawData && plain.trim()) {
      let data: any = null;
      try { data = JSON.parse(plain); } catch { /* 不是 JSON:当作空流处理 */ }
      const tauri = tauriReplyFailure(data);
      if (tauri) throw tauri;
      if (data?.error) throw envelopeFailure(data);
      if (data) {
        const reply = parseCompletion(data);
        if (reply.text) onDelta?.(reply.text);
        return { ...reply, end: 'json' };
      }
    }
    return { text: out.trim(), meta, end };
  };

  try {
    signal.throwIfAborted();
    for (; ;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (e) {
        signal.throwIfAborted();
        // TT 酒馆对 type: 'quiet' 的流式请求在流式开始后出错时,让读取直接失败,原因在错误信息里
        if (onTauriTavern()) throw tauriStreamFailure(errorText(e), out);
        throw e;
      }
      const { done, value } = chunk;
      signal.throwIfAborted();
      if (done) {
        reachedEof = true;
        // flush 解码器并消费尾行,即使上游在 EOF 前没有发送换行。
        buf += decoder.decode();
        if (buf && readLine(buf)) return finish('done');
        return finish('eof');
      }
      // 收到任何数据(正文、思考增量、SSE 注释或心跳)都说明连接还活着,重新计算空闲时长
      if (value?.length) progress?.touch();
      buf += decoder.decode(value, { stream: true });
      // 按行解析,保留最后一段不完整的行到下次。
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (readLine(line)) return finish('done');
      }
    }
  } finally {
    signal.removeEventListener('abort', cancelReader);
    if (!reachedEof) cancelReader();
    reader.releaseLock();
  }
}

/* ============ 跟随主 API(主界面当前在用的 API 设置) ============ */

/** 「跟随主 API 时的最大回复」在界面上的位置(报错里指向它)。 */
export const MAIN_API_TOKENS_SETTING = '设置 → 摘要设置 → 跟随主 API 时的最大回复';

/**
 * 跟随主 API 时的最大回复:酒馆的 generateRaw 会把它原样作为 max_tokens 发给服务商,
 * 超过模型输出上限的值会被直接拒绝。首次失败且设置值大于 8192 时改用 8192 重试一次;
 * 重试成功后,本次会话之后的请求直接用 8192(fallback),修改这项设置后清除、重新按设置值请求。
 */
export const mainApiTokenState = reactive({ fallback: 0 });
watch(() => apiSettings.mainApiMaxTokens, () => { mainApiTokenState.fallback = 0; });

/** 跟随主 API 时这次请求实际使用的最大回复。 */
export function mainApiResponseLength(): number {
  const configured = normalizeMainApiMaxTokens(apiSettings.mainApiMaxTokens);
  const fallback = mainApiTokenState.fallback;
  return fallback > 0 && fallback < configured ? fallback : configured;
}

/** 仅供测试:清除本次会话记住的 8192。 */
export function resetMainApiTokenFallback(): void {
  mainApiTokenState.fallback = 0;
}

/**
 * 是否具备「跟随主 API」的条件:ST 暴露了 generateRaw(稳定 API)即可。
 * 不再依赖连接管理/连接档——直接借用主界面当前正在用的 API。
 */
export function mainApiAvailable(): boolean {
  return typeof getContext()?.generateRaw === 'function';
}

/** generateRaw 抛出的请求失败(不含取消和空回复);raw 是酒馆给的原话。 */
class MainApiRejected extends Error {
  constructor(readonly raw: string, readonly kind: 'upstream' | 'bad-request') {
    super(raw);
  }
}

/** 酒馆原话里能看出服务商拒绝了请求(400/422,或提到最大输出)时算 bad-request,其余算 upstream。 */
function mainApiRejectKind(raw: string): 'upstream' | 'bad-request' {
  const status = Number(/\bstatus(?:\s*code)?\s*[:=]?\s*(\d{3})\b/i.exec(raw)?.[1]);
  if (status === 400 || status === 422) return 'bad-request';
  return classifyHttpFailure({ body: raw }).kind === 'bad-request' ? 'bad-request' : 'upstream';
}

async function generateViaMainApi(ctx: STContext, prompt: ChatMsg[], tokens: number): Promise<string> {
  let content: string | undefined;
  try {
    content = (await ctx.generateRaw!({ prompt, responseLength: tokens }))?.trim();
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') throw e;
    // 酒馆的 generateRaw 有时抛 Error(对象),message 只剩 [object Object];真实原因在酒馆自己的报错弹窗里。
    const raw = e instanceof Error ? e.message : parseUpstreamError(e).message;
    if (/no message generated/i.test(raw)) {
      throw apiFailure('empty', '主 API 没有返回内容', '可能被内容审核拦截或输出为空；可以重试，或在设置 → 副 API 里给这个任务单独指派渠道。');
    }
    if (/cancel|abort/i.test(raw)) throw apiFailure('unknown', '主 API 请求被中止', '正文生成被停止时会一并中止，重新发起即可。');
    throw new MainApiRejected(raw, mainApiRejectKind(raw));
  }
  if (!content) throw apiFailure('empty', '主 API 返回了空内容', '可以重试，或在设置 → 副 API 里给这个任务单独指派渠道。');
  return content;
}

/** 主 API 请求失败的说明:写明插件临时设的最大回复是多少、在哪里调整。 */
function mainApiFailure(e: MainApiRejected, tokens: number, retriedFrom?: number): ApiError {
  const sent = retriedFrom
    ? `插件请求时会把主 API 的最大回复临时设为 ${retriedFrom} tokens，失败后改为 ${tokens} 重试，仍然失败。`
    : `插件请求时会把主 API 的最大回复临时设为 ${tokens} tokens。`;
  return apiFailure(e.kind, '主 API 请求失败',
    `${sent}具体原因请看酒馆弹出的报错提示；模型的单次输出上限较低时，可在「${MAIN_API_TOKENS_SETTING}」中调小，也可以在设置 → 副 API 里给这个任务单独指派渠道。`,
    {
      detail: e.raw && e.raw !== '[object Object]' ? sanitizeDetail(e.raw) : '',
      // 已经换成 8192 重试过一次,不再由调用方整套重发
      retryable: retriedFrom ? false : undefined,
    });
}

/**
 * 用「当前主 API」(主界面正在用的聊天补全/文本补全设置)发一次补全。
 * 走 ST 的 generateRaw:只发我们给的这几条消息,不带聊天历史/角色卡;无需连接档。
 * quiet 类型内部强制非流式,返回清洗后的整段文本;失败抛 ApiError。
 * 最大回复用「跟随主 API 时的最大回复」(默认 32000);关闭「跟随主 API 时发送预填充」时去掉末尾的 assistant 消息。
 * 借用主 API 的请求排队一个一个发,酒馆在生成正文时先等它结束(见 enqueueMainApi)。
 *
 * ⚠️ 这条路径的请求体由 ST 构造,带不上 `tool_choice: 'none'`,第三方 fetch 拦截器
 * (如防截断脚本)仍可能改写它。摘要/重摘要尽量指派副 API 渠道,走 buildRequestBody 那条路。
 */
export function requestViaMainApi(messages: ChatMsg[], _opts: RequestOptions = {}): Promise<string> {
  return enqueueMainApi(() => sendViaMainApi(messages));
}

async function sendViaMainApi(messages: ChatMsg[]): Promise<string> {
  const ctx = getContext();
  if (typeof ctx?.generateRaw !== 'function') {
    throw apiFailure('config', '当前酒馆版本不支持「跟随主 API」', '请在设置 → 副 API 里给这个任务指派一个渠道。');
  }
  const prompt = apiSettings.mainApiPrefill === false && messages[messages.length - 1]?.role === 'assistant'
    ? messages.slice(0, -1)
    : messages;
  const configured = normalizeMainApiMaxTokens(apiSettings.mainApiMaxTokens);
  const tokens = mainApiResponseLength();
  try {
    return await generateViaMainApi(ctx, prompt, tokens);
  } catch (e) {
    if (!(e instanceof MainApiRejected)) throw e;
    if (tokens <= MAIN_API_FALLBACK_TOKENS) throw mainApiFailure(e, tokens);
    // 很多模型的单次输出上限低于设置值,服务商会直接拒绝;酒馆通常只转来状态码或 [object Object],
    // 无法从原话判断,所以首次失败时一律改用 8192 再试一次。
    console.warn(`[棱镜宝书] 跟随主 API 的请求失败(最大回复 ${tokens}),改用 ${MAIN_API_FALLBACK_TOKENS} 重试:`, e.raw);
    let content: string;
    try {
      content = await generateViaMainApi(ctx, prompt, MAIN_API_FALLBACK_TOKENS);
    } catch (retryError) {
      if (retryError instanceof MainApiRejected) throw mainApiFailure(retryError, MAIN_API_FALLBACK_TOKENS, tokens);
      throw retryError;
    }
    // 重试成功:本次会话之后直接用 8192(请求期间设置被改过就不记)
    if (normalizeMainApiMaxTokens(apiSettings.mainApiMaxTokens) === configured) mainApiTokenState.fallback = MAIN_API_FALLBACK_TOKENS;
    return content;
  }
}

/* ============ 借用主 API 的请求:排队,并避开正文生成 ============ */

/*
 * 酒馆的 generateRaw 在请求期间把全局「最大回复」临时改成我们给的值,请求结束才还原:
 *  - 正文这时组装提示词,会按这个临时值少带聊天记录(可用 = 上下文 − 最大回复),还把它当 max_tokens 发给服务商,
 *    输出上限低的模型会直接拒绝这次正文;
 *  - 两个借用请求交叠时,后开始的那个记下的「原值」是前一个的临时值,还原后用户的设置就停在临时值上。
 * 所以借用主 API 的请求一个一个发,酒馆在生成(发送、重抽、安静生成等)时先等它结束;
 * 本插件的生成拦截器运行期间正文还没组装提示词,拦截器自己等的借用请求照常发,放行正文前等它们发完(见 index.ts)。
 */
let mainApiTail: Promise<unknown> = Promise.resolve();
let mainApiPending = 0;
let interceptorHolds = 0;
/** 酒馆还在生成时,每隔这么久再看一次。 */
export const MAIN_API_GATE_POLL_MS = 500;
/** 最多等这么久:酒馆卡在生成状态时不让摘要一直等下去。 */
export const MAIN_API_GATE_MAX_WAIT_MS = 5 * 60_000;

/** 酒馆是否正在生成:开始生成时给 body 加上 data-generating,结束(含出错、停止)时去掉。 */
export function hostGenerating(): boolean {
  return typeof document !== 'undefined' && document.body?.dataset?.generating === 'true';
}

/** 生成拦截器开始时调用,返回结束时调用的函数:拦截器运行期间放行借用主 API 的请求。 */
export function holdGenerationForMainApi(): () => void {
  interceptorHolds++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    interceptorHolds--;
  };
}

/** 还有借用主 API 的请求在发或在排队。 */
export function mainApiBusy(): boolean {
  return mainApiPending > 0;
}

/** 等借用主 API 的请求全部发完(排队中的也算)。 */
export async function whenMainApiIdle(): Promise<void> {
  while (mainApiPending > 0) await mainApiTail;
}

async function waitForMainApiTurn(): Promise<void> {
  const deadline = Date.now() + MAIN_API_GATE_MAX_WAIT_MS;
  while (hostGenerating() && interceptorHolds === 0) {
    if (Date.now() >= deadline) {
      console.warn('[棱镜宝书] 酒馆长时间处于生成状态,不再等待,直接发出借用主 API 的请求');
      return;
    }
    await new Promise(resolve => setTimeout(resolve, MAIN_API_GATE_POLL_MS));
  }
}

/** 借用主 API 的请求排队:前一个结束后才开始,开始前等酒馆生成结束。 */
function enqueueMainApi<T>(task: () => Promise<T>): Promise<T> {
  mainApiPending++;
  const run = mainApiTail.then(async () => {
    await waitForMainApiTurn();
    return task();
  });
  mainApiTail = run.then(() => undefined, () => undefined);
  return run.finally(() => { mainApiPending--; });
}

const TEST_PROMPT: ChatMsg[] = [{ role: 'user', content: '回复"ok"两个字符即可。' }];

/** 能连通、只是回复本身有问题时,连接测试应当报「连得上」并说明问题。 */
function testWarning(e: unknown): string {
  if (!(e instanceof ApiError)) return '';
  if (e.kind === 'truncated') return `连接正常，但测试回复被截断：${e.hint}`;
  if (e.kind === 'filtered') return '连接正常，但测试回复被服务商的内容审核拦截了。';
  if (e.kind === 'empty') return `连接正常，但${/^[A-Za-z0-9]/.test(e.title) ? ' ' : ''}${e.title}。`;
  return '';
}

/** 连通性测试:发一条极短请求 */
export async function testChannel(channel: ApiChannel): Promise<{ ok: boolean; warning?: boolean; message: string; detail?: string }> {
  const primaryUrl = normalizeUrl(channel.url);
  try {
    const reply = await requestCompletionAtUrl(channel, TEST_PROMPT, primaryUrl);
    const changed = channel.url.trim().replace(/\/+$/, '') !== primaryUrl;
    if (changed) channel.url = primaryUrl;
    return {
      ok: true,
      message: `连接正常${changed ? `，地址已规范为 ${primaryUrl}` : ''}。模型回复：${reply.slice(0, 40)}`,
    };
  } catch (e) {
    const warning = testWarning(e);
    if (warning) return { ok: true, warning: true, message: warning, detail: (e as ApiError).detail };
    if (!(e instanceof ApiError) || (e.status !== 404 && e.status !== 405)) {
      const view = describeFailure(e, '测试没有完成');
      return { ok: false, message: view.message, detail: view.detail };
    }

    const fallbackUrl = alternateUrl(primaryUrl);
    if (!fallbackUrl || fallbackUrl === primaryUrl) {
      const view = describeFailure(e);
      return { ok: false, message: view.message, detail: view.detail };
    }
    try {
      const reply = await requestCompletionAtUrl(channel, TEST_PROMPT, fallbackUrl);
      channel.url = fallbackUrl;
      return {
        ok: true,
        message: `连接正常，已自动改用 ${fallbackUrl}。模型回复：${reply.slice(0, 40)}`,
      };
    } catch (fallbackError) {
      const fallbackWarning = testWarning(fallbackError);
      if (fallbackWarning) {
        channel.url = fallbackUrl;
        return { ok: true, warning: true, message: `已自动改用 ${fallbackUrl}。${fallbackWarning}`, detail: (fallbackError as ApiError).detail };
      }
      // 备用地址也失败时保留首个错误,避免把模型名等真实问题掩盖成路径错误。
      const view = describeFailure(e);
      return { ok: false, message: view.message, detail: view.detail };
    }
  }
}

const STATUS_URL = '/api/backends/chat-completions/status';

/**
 * 拉取渠道可用的模型列表(走 ST 的 /status 代理,标准 /v1/models)。
 * 只需 url + key,不需要先填 model。
 * 填了自定义请求头时改走 custom 源把它们带上(有的服务靠请求头认证,不带就拉不到列表);
 * 没填时与以前相同。自定义请求体只用于补全请求,这里不看。
 */
export async function fetchModels(
  channel: Pick<ApiChannel, 'url' | 'key'> & Partial<Pick<ApiChannel, 'timeoutSec' | 'customHeaders' | 'name'>>,
  opts: Pick<RequestOptions, 'signal'> = {},
): Promise<string[]> {
  const ctx = getContext();
  if (!ctx) throw apiFailure('config', '酒馆上下文还没准备好', '请等页面加载完成后重试。');
  if (!channel.url?.trim()) throw apiFailure('config', '请先填写 API 地址');
  const url = normalizeUrl(channel.url);
  // 同 requestCompletionAtUrl:整理后为空的地址不交给酒馆
  if (!url) throw apiFailure('config', 'API 地址不完整', '请填写以 http:// 或 https:// 开头的完整地址，如 https://api.example.com/v1。');

  const headers = parseCustomHeaders(channel.customHeaders);
  if (!headers.ok) throw customRequestFailure(channel.name, '自定义请求头', headers.error);
  const body = Object.keys(headers.value).length
    ? {
        chat_completion_source: 'custom',
        custom_url: url,
        // 与 buildRequestBody 相同:custom 源不读 proxy_password,密钥靠 Authorization 盖掉酒馆自己保存的 Custom 密钥
        custom_include_headers: JSON.stringify({ Authorization: `Bearer ${channel.key || ''}`, ...headers.value }),
      }
    : {
        chat_completion_source: 'openai',
        reverse_proxy: url,
        proxy_password: channel.key || '',
      };

  const timeoutSec = validTimeoutSec(channel.timeoutSec);
  return withTimeout(timeoutSec, opts.signal, '拉取模型', async ({ signal }) => {
    const resp = await fetchHost(STATUS_URL, {
      method: 'POST',
      headers: ctx.getRequestHeaders(),
      body: JSON.stringify(body),
      signal,
    });

    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      throw classifyHttpFailure({ status: resp.status, statusText: resp.statusText, body: text });
    }

    let data: any;
    try {
      data = await resp.json();
    } catch (e) {
      if (e instanceof SyntaxError) throw invalidResponse(e.message);
      throw e;
    }
    // TT 酒馆:在「允许连接到自定义端点？」的提示里点了取消
    if (data?.cancelled === true && onTauriTavern()) throw tauriCancelled();
    // 酒馆的模型列表代理失败时只回 { error: true },不带状态码和原因。
    // TT 酒馆另带 message(和 code、category):网络问题和地址跳转照它说明,其余仍按下面的通用说法,原因放进细节。
    if (data?.error && !Array.isArray(data?.data)) {
      if (onTauriTavern() && typeof data?.message === 'string' && data.message.trim()) {
        const tauri = classifyTauriFailure({
          message: data.message,
          code: typeof data.code === 'string' ? data.code : undefined,
          category: typeof data.category === 'string' ? data.category : undefined,
        });
        if (tauri.kind === 'network' || tauri.kind === 'config') throw tauri;
      }
      throw apiFailure('upstream', '服务商没有返回模型列表', '常见原因是地址不对、密钥无效，或这个服务不提供模型列表；可以直接手动填写模型名。', {
        detail: typeof data?.message === 'string' ? sanitizeDetail(data.message) : '',
      });
    }

    const list: unknown = data?.data ?? data?.models ?? [];
    if (!Array.isArray(list)) return [];
    return list
      .map((m: any) => (typeof m === 'string' ? m : m?.id))
      .filter((x: unknown): x is string => typeof x === 'string' && x.length > 0)
      .sort();
  });
}
