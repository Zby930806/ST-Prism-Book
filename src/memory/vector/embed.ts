/**
 * 向量化 / 重排的前端调用层。
 *
 * embedding 与 rerank 直接前端 fetch 上游(渠道 url/key 用户自填,与副 API 渠道独立)。
 * 走前端而非 ST 服务端代理:ST 的 /api/vector 端点绑定它自己的 source 配置,无法用我们
 * 独立配置的向量渠道;Horae 同样前端直连,已验证可行(代价是上游需允许跨域)。
 *
 * 兼容两种 embedding 端点:OpenAI /embeddings 与 Gemini batchEmbedContents(借鉴 Horae)。
 * 向量在前后端之间用 base64(float32 小端)传输。
 */

import type { VectorEndpoint } from '@/api/settings';
import { resolveVectorModel } from '@/api/settings';
import { classifyHttpFailure, describeFailure, networkFailure, timeoutFailure, type ApiError } from '@/api/errors';
import { hostRequestUrl, isAbortError, onTauriTavern, tauriCancelled, tauriFailureResponse } from '@/api/tauriTavern';
import { runtimeEndpoint } from './params';

/**
 * 向量接口的错误。message 是给用户看的完整说明;kind/status 来自错误分类,
 * 供调用方判断要不要逐条重试、要不要在本次会话内跳过重排等。
 * kind 除了 api/errors 的分类,还有 'config'(没有填写地址或模型)和 'unsupported'(本会话已判定接口不支持重排)。
 */
export class EmbedError extends Error {
  kind?: string;
  status?: number;
  constructor(message: string, info: { kind?: string; status?: number } = {}) {
    super(message);
    this.name = 'EmbedError';
    if (info.kind) this.kind = info.kind;
    if (typeof info.status === 'number') this.status = info.status;
  }
}

/** 向量接口由浏览器直连,出错时写成一句完整说明,附上脱敏后的细节,供召回调试和索引提示直接显示。 */
export function vectorFailure(label: string, error: ApiError): EmbedError {
  const view = describeFailure(error, '', '设置 → 向量记忆');
  return new EmbedError(`${label}：${view.message}${view.detail ? `（${view.detail}）` : ''}`, { kind: error.kind, status: error.status });
}

/** 读取失败响应并分类;向量接口是浏览器直连,网络类错误要提示跨域。 */
export async function vectorHttpFailure(label: string, resp: Response): Promise<EmbedError> {
  const body = await resp.text().catch(() => '');
  return vectorFailure(label, classifyHttpFailure({ status: resp.status, statusText: resp.statusText, body, direct: true }));
}

/* ============ 超时 + 自动重试 ============ */

/** 重试前的固定退避(毫秒)。 */
export const RETRY_BACKOFF_MS = 800;

/**
 * TT 酒馆里读酒馆自己的回复(见 api/tauriTavern.ts)。用读取器逐段读:正文流出错时 Chromium 的 text() 只报 Failed to fetch,
 * 读取器拿得到 TT 写的原因。取消请求时 TT 正常结束正文流而不是报错,读完后再看一眼是否已经取消,
 * 免得把半截正文当成完整的回复。
 */
async function readHostBody(resp: Response, signal: AbortSignal): Promise<string> {
  let text = '';
  if (resp.body) {
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } finally {
      reader.releaseLock();
    }
  }
  signal.throwIfAborted();
  return text;
}

/**
 * 带超时 + 自动重试的 fetch。向量上游常挂住不返回,裸 fetch 会一直干等——
 * 每次尝试都套一个 AbortController + 定时器,超时即中断;读取响应正文也计入同一次超时。
 * 失败按类型决定是否重试:
 *  - 内部超时 / 网络异常 / 服务端 5xx / 限流 429 → 重试(还有次数时);
 *    retryOnTimeout=false 时超时不再重试(查询重写在生成前阻塞,超时多半是服务商卡住,重试只会让正文再等一轮);
 *  - 4xx(鉴权/格式错等)→ 直接返回 resp,由调用方走既有 !resp.ok 抛错分支(重试无意义);
 *  - 外部 signal(用户取消生成)触发的中断 → 立即抛出,绝不重试(重试是浪费额度与时间)。
 * 返回 Response(正文已读完,可能 4xx,交调用方处理);重试耗尽仍失败则抛最后一次错误。
 * network:连不上时怎么说明;不给时按浏览器直连上游来写(提示跨域)。查询重写经酒馆后端转发时请求发给酒馆,要换一种说法。
 */
export async function fetchWithTimeoutRetry(
  url: string,
  init: RequestInit,
  opts: { timeoutSec: number; retries: number; label: string; externalSignal?: AbortSignal; retryOnTimeout?: boolean; network?: (message: string) => ApiError },
): Promise<Response> {
  const { label, externalSignal } = opts;
  const network = opts.network ?? ((message: string) => networkFailure(message, { direct: true }));
  // 设置页的输入框可能暂时为空或越界:超时按至少 1 秒,重试按非负整数
  const timeoutSec = typeof opts.timeoutSec === 'number' && Number.isFinite(opts.timeoutSec) && opts.timeoutSec > 0 ? opts.timeoutSec : 10;
  const retries = typeof opts.retries === 'number' && Number.isFinite(opts.retries) ? Math.max(0, Math.floor(opts.retries)) : 0;
  const retryOnTimeout = opts.retryOnTimeout !== false;
  const maxAttempts = 1 + retries;
  // TT 酒馆里发给酒馆自己的请求(查询重写经后端转发):正文的读法和出错时的处理不同,见 readHostBody 和下面的 catch
  const tauriHost = onTauriTavern() && hostRequestUrl(url);
  let lastErr: unknown;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    // 外部已取消:不再尝试,直接抛(用户主动取消生成)
    if (externalSignal?.aborted) throw new EmbedError(`${label}已取消`, { kind: 'cancelled' });

    const ctrl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, Math.max(1000, timeoutSec * 1000));
    // 外部取消转发到内部 controller(fetch 只认一个 signal)
    const onExternalAbort = () => ctrl.abort();
    externalSignal?.addEventListener('abort', onExternalAbort);

    let resp: Response | undefined;
    try {
      resp = await fetch(url, { ...init, signal: ctrl.signal });
      // 5xx / 429 且还有重试机会 → 重试;其余(含 4xx)交调用方处理
      if ((resp.status >= 500 || resp.status === 429) && attempt < maxAttempts - 1) {
        lastErr = vectorFailure(label, classifyHttpFailure({ status: resp.status, statusText: resp.statusText, direct: true }));
      } else {
        // 正文在超时计时内读完:服务商发了响应头却迟迟不发正文时,同样按超时处理
        const body = tauriHost ? await readHostBody(resp, ctrl.signal) : await resp.text();
        const nullBody = resp.status === 204 || resp.status === 205 || resp.status === 304;
        const rebuilt = new Response(nullBody ? null : body, { status: resp.status, statusText: resp.statusText, headers: resp.headers });
        // 原响应没有 Content-Type 时保持没有(用字符串重建会被自动补上 text/plain):查询重写要靠有没有它
        // 来分辨酒馆自己的响应和酒馆原样转来的服务商回复(见 rewrite.ts 的 readBackendResponse)
        if (!resp.headers.has('content-type')) rebuilt.headers.delete('content-type');
        return rebuilt;
      }
    } catch (e) {
      // 外部取消触发的 abort:立即抛,不重试
      if (externalSignal?.aborted && !timedOut) throw new EmbedError(`${label}已取消`, { kind: 'cancelled' });
      // TT 酒馆里发给酒馆自己的请求(查询重写经后端转发),见 api/tauriTavern.ts:
      //  - 我们没有取消、请求却以 AbortError 失败:是在「允许连接到自定义端点？」的提示里点了取消,重试只会再问一次;
      //  - 已经有了响应、读正文时失败:TT 在流式开始后出错,原因在错误里。改写成它在流式开始前报错用的 502 正文,交调用方照常处理
      if (!timedOut && tauriHost) {
        if (!resp && isAbortError(e)) throw vectorFailure(label, tauriCancelled());
        if (resp) return tauriFailureResponse(e);
      }
      lastErr = timedOut
        ? vectorFailure(label, timeoutFailure('请求', timeoutSec))
        : vectorFailure(label, network(e instanceof Error ? e.message : String(e)));
      if (timedOut && !retryOnTimeout) throw lastErr;
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }

    // 到这说明本次要重试:还有次数则退避后再来
    if (attempt < maxAttempts - 1) {
      await new Promise(r => setTimeout(r, RETRY_BACKOFF_MS));
    }
  }
  throw lastErr instanceof Error ? lastErr : new EmbedError(`${label}请求失败`);
}

/* ============ float32 ↔ base64 ============ */

/** Float32Array(或 number[]) → base64(小端字节序),用于上传后端存 BLOB */
export function encodeFloat32Base64(vec: number[] | Float32Array): string {
  const f32 = vec instanceof Float32Array ? vec : Float32Array.from(vec);
  const bytes = new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
  let bin = '';
  // 分块拼,避免超长 apply 爆栈
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

/** base64(小端 float32) → Float32Array */
export function decodeFloat32Base64(b64: string): Float32Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Float32Array(bytes.buffer);
}

/* ============ endpoint 适配 ============ */

function isGeminiEndpoint(url: string, model: string): boolean {
  return /gemini|googleapis|generativelanguage|v1beta/i.test(`${url} ${model}`);
}

function isGoogleUrl(url: string): boolean {
  return /googleapis\.com|generativelanguage/i.test(url || '');
}

/** 去掉 url 尾部的 /chat/completions、/embeddings、/v1 等,得到 base */
function embeddingBase(url: string): string {
  return String(url || '')
    .replace(/\/+$/, '')
    .replace(/\/chat\/completions$/i, '')
    .replace(/\/embeddings$/i, '');
}

interface EmbeddingRequest {
  endpoint: string;
  headers: Record<string, string>;
  body: string;
  parse: (json: any) => number[][];
}

function buildEmbeddingRequest(ep: VectorEndpoint, model: string, texts: string[]): EmbeddingRequest {
  const url = ep.url;
  const key = ep.key || '';

  if (!isGeminiEndpoint(url, model)) {
    const base = embeddingBase(url);
    return {
      endpoint: `${base}/embeddings`,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ model, input: texts }),
      parse: (json) => {
        if (!json?.data || !Array.isArray(json.data)) throw new EmbedError('Embedding 接口返回的数据里没有向量（缺少 data），请确认地址和模型是 embedding 接口。');
        return json.data.slice().sort((a: any, b: any) => a.index - b.index).map((d: any) => d.embedding);
      },
    };
  }

  // Gemini batchEmbedContents
  const base = embeddingBase(url).replace(/\/v\d+(beta\d*|alpha\d*)?(?:\/.*)?$/i, '');
  const modelName = model.startsWith('models/') ? model : `models/${model}`;
  const google = isGoogleUrl(base);
  const endpoint = `${base}/v1beta/${modelName}:batchEmbedContents${google ? `?key=${encodeURIComponent(key)}` : ''}`;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (!google) headers.Authorization = `Bearer ${key}`;
  return {
    endpoint,
    headers,
    body: JSON.stringify({ requests: texts.map((text) => ({ model: modelName, content: { parts: [{ text }] } })) }),
    parse: (json) => {
      if (!json?.embeddings || !Array.isArray(json.embeddings)) throw new EmbedError('Gemini Embedding 接口返回的数据里没有向量（缺少 embeddings），请确认地址和模型。');
      return json.embeddings.map((e: any) => e.values);
    },
  };
}

/* ============ 对外:embed / rerank ============ */

/** 单次 embedding 请求最多塞几条文本(多数上游 batch 上限 ≤64,取保守值分批)。索引按这个大小逐批写入。 */
export const EMBED_BATCH = 64;

/** 发一批(≤EMBED_BATCH)文本的 embedding 请求,返回向量数组(顺序对应)。 */
async function embedBatch(ep: VectorEndpoint, model: string, texts: string[], signal?: AbortSignal): Promise<Float32Array[]> {
  const req = buildEmbeddingRequest(ep, model, texts);
  const resp = await fetchWithTimeoutRetry(
    req.endpoint,
    { method: 'POST', headers: req.headers, body: req.body },
    { timeoutSec: ep.timeoutSec, retries: ep.retries, label: 'Embedding', externalSignal: signal },
  );
  if (!resp.ok) {
    throw await vectorHttpFailure('Embedding', resp);
  }
  const json = await resp.json().catch(() => {
    throw new EmbedError('Embedding 接口返回的不是有效数据，请确认地址指向 embedding 接口（OpenAI 兼容接口的地址通常以 /v1 结尾）。', { kind: 'format' });
  });
  const vectors = req.parse(json);
  if (!Array.isArray(vectors) || vectors.some((v) => !Array.isArray(v))) {
    throw new EmbedError('Embedding 接口返回的向量格式不对，请确认地址和模型是 embedding 接口。', { kind: 'format' });
  }
  if (vectors.length !== texts.length) {
    throw new EmbedError(`Embedding 接口返回了 ${vectors.length} 个向量，请求的是 ${texts.length} 条文本，请确认地址和模型是 embedding 接口。`, { kind: 'format' });
  }
  return vectors.map((v) => Float32Array.from(v));
}

/**
 * 向量化一批文本,返回 Float32Array[](顺序与输入对应)。渠道未配齐则抛错。
 * 超过 EMBED_BATCH 条自动切片分批串行请求(上游单次 batch 有上限,补建几百条时必走多批)。
 */
export async function embedTexts(texts: string[], signal?: AbortSignal): Promise<Float32Array[]> {
  if (!texts.length) return [];
  const ep = runtimeEndpoint(resolveVectorModel('embedding'), 'embedding');
  if (!ep.url) throw new EmbedError('向量记忆还没有填写 Embedding 地址，请到「设置 → 向量记忆」里补全。', { kind: 'config' });
  if (!ep.model) throw new EmbedError('向量记忆还没有填写 Embedding 模型，请到「设置 → 向量记忆」里补全。', { kind: 'config' });

  if (texts.length <= EMBED_BATCH) return embedBatch(ep, ep.model, texts, signal);

  const out: Float32Array[] = [];
  for (let i = 0; i < texts.length; i += EMBED_BATCH) {
    const part = await embedBatch(ep, ep.model, texts.slice(i, i + EMBED_BATCH), signal);
    out.push(...part);
  }
  return out;
}

/** 向量化单条文本 → base64,索引/检索时用。 */
export async function embedToBase64(text: string, signal?: AbortSignal): Promise<string> {
  const [v] = await embedTexts([text], signal);
  if (!v) throw new EmbedError('Embedding 接口没有返回向量。', { kind: 'format' });
  return encodeFloat32Base64(v);
}

export interface RerankResult {
  index: number;
  score: number;
}

/* ============ rerank token 估算 / 分批(借鉴 Horae,全文精排时单请求会超上游上下文) ============ */

/** rerank 上游单请求的上下文上限(token);多数 rerank 模型 32k 起,取保守值。 */
const RERANK_CONTEXT_LIMIT = 32768;
const RERANK_SAFE_RATIO = 0.68; // 仅用预算的 68%,给 prompt 模板/响应留余量
const RERANK_STATIC_RESERVE = 1800; // 固定保留(模型框架开销)
const RERANK_PER_DOC_OVERHEAD = 24; // 每条文档的分隔/包裹开销

/** 粗估文本 token:CJK ≈1.35、其它 ≈0.45,再加安全系数(对齐 Horae,宁可高估)。 */
function estimateRerankTokens(text: string): number {
  if (!text) return 0;
  const str = String(text);
  let cjk = 0;
  for (const ch of str) {
    const cp = ch.codePointAt(0)!;
    if (
      (cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0x4e00 && cp <= 0x9fff) ||
      (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0x3040 && cp <= 0x30ff) ||
      (cp >= 0xac00 && cp <= 0xd7af)
    ) cjk++;
  }
  const other = Math.max(0, str.length - cjk);
  return Math.ceil((cjk * 1.35 + other * 0.45 + 8) * 1.18);
}

/** 二分截断到 token 上限内(保留前缀)。 */
function truncateByTokens(text: string, tokenLimit: number): string {
  if (!text || tokenLimit <= 0) return '';
  if (estimateRerankTokens(text) <= tokenLimit) return text;
  let lo = 0, hi = text.length, best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (estimateRerankTokens(text.slice(0, mid)) <= tokenLimit) { best = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return text.slice(0, best).trimEnd();
}

/** rerank 分批并发上限(批次再多也只同时打这么多请求)。 */
const RERANK_BATCH_CONCURRENCY = 4;

interface RerankBatch {
  indices: number[]; // 该批每条文档的全局下标
  documents: string[];
}

/** 按 token 预算把文档切成多批,超长单条先截断。 */
function buildRerankBatches(query: string, documents: string[]): RerankBatch[] {
  const queryTokens = estimateRerankTokens(query);
  const docBudget = Math.max(1024, Math.floor(RERANK_CONTEXT_LIMIT * RERANK_SAFE_RATIO) - RERANK_STATIC_RESERVE - queryTokens);
  const maxSingleDocTokens = Math.max(768, docBudget - 256);

  const batches: RerankBatch[] = [];
  let curIdx: number[] = [], curDocs: string[] = [], curTokens = 0;
  const flush = () => {
    if (!curIdx.length) return;
    batches.push({ indices: curIdx, documents: curDocs });
    curIdx = []; curDocs = []; curTokens = 0;
  };

  for (let i = 0; i < documents.length; i++) {
    let text = documents[i] ?? '';
    let est = estimateRerankTokens(text) + RERANK_PER_DOC_OVERHEAD;
    if (est > maxSingleDocTokens) {
      text = truncateByTokens(text, Math.max(512, maxSingleDocTokens - RERANK_PER_DOC_OVERHEAD));
      est = estimateRerankTokens(text) + RERANK_PER_DOC_OVERHEAD;
    }
    if (curIdx.length && curTokens + est > docBudget) flush();
    curIdx.push(i);
    curDocs.push(text);
    curTokens += est;
  }
  flush();
  return batches;
}

/** 单批 rerank 请求,返回该批内 {index(局部), score}。 */
async function rerankBatch(
  endpoint: string, model: string, key: string, query: string, documents: string[],
  timeoutSec: number, retries: number, signal?: AbortSignal,
): Promise<RerankResult[]> {
  const resp = await fetchWithTimeoutRetry(
    endpoint,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ model, query, documents, top_n: documents.length }),
    },
    { timeoutSec, retries, label: 'Rerank', externalSignal: signal },
  );
  if (!resp.ok) {
    throw await vectorHttpFailure('Rerank', resp);
  }
  const json = await resp.json().catch(() => {
    throw new EmbedError('Rerank 接口返回的不是有效数据，请确认地址和模型是 rerank 接口。', { kind: 'format' });
  });
  const results = json?.results ?? json?.data;
  if (!Array.isArray(results)) throw new EmbedError('Rerank 接口返回的数据里没有打分结果（缺少 results），请确认地址和模型是 rerank 接口。', { kind: 'format' });
  return results.map((r: any) => ({ index: r.index, score: r.relevance_score ?? r.score ?? 0 }));
}

/* ============ 重排不可用时的会话记忆 ============ */

/**
 * 重排接口返回 400/404/405/422/501 这类「接口不支持或拒绝」的错误时,同样的设置每轮再请求也只会失败。
 * 记下这一组设置(地址、模型、密钥),本次会话内不再请求;改动其中任一项后会重新尝试。
 */
const RERANK_UNSUPPORTED_STATUS = new Set([400, 404, 405, 422, 501]);
let rerankUnsupported: { sig: string; reason: string } | null = null;

function rerankSignature(endpoint: string, model: string, key: string): string {
  return `${endpoint}\n${model}\n${key}`;
}

/** 清掉「接口不支持重排」的记忆(测试用;正常情况下改设置即自动失效)。 */
export function resetRerankSupport(): void {
  rerankUnsupported = null;
}

/**
 * 重排:把候选文档(全文精排时即楼层原文)按与 query 的相关度打分。
 * 返回按 score 降序的 {index, score}(index = 输入 documents 的全局下标)。
 * 文档总量超 rerank 上下文预算时自动按 token 分批、超长单条截断,各批结果按全局下标合并。
 * rerank 渠道未配齐时抛 kind='config' 的错误;本会话已判定接口不支持时抛 kind='unsupported' 的错误
 * (由调用方降级为按 embedding 相似度分档)。
 */
export async function rerankDocuments(
  query: string,
  documents: string[],
  _topN: number,
  signal?: AbortSignal,
): Promise<RerankResult[]> {
  if (!documents.length) return [];
  const ep = runtimeEndpoint(resolveVectorModel('rerank'), 'rerank');
  if (!ep.url) throw new EmbedError('未填写 Rerank 地址（也没有可沿用的 Embedding 地址）', { kind: 'config' });
  if (!ep.model) throw new EmbedError('未填写 Rerank 模型', { kind: 'config' });

  const endpoint = `${embeddingBase(ep.url)}/rerank`;
  const key = ep.key || '';
  const model = ep.model;
  const sig = rerankSignature(endpoint, model, key);
  if (rerankUnsupported?.sig === sig) throw new EmbedError(rerankUnsupported.reason, { kind: 'unsupported' });
  const batches = buildRerankBatches(query, documents);

  // worker 池并发:批次再多也只同时打 RERANK_BATCH_CONCURRENCY 个请求,各批结果按全局下标合并。
  const merged: RerankResult[] = [];
  let next = 0;
  const worker = async () => {
    while (true) {
      const bi = next++;
      if (bi >= batches.length) break;
      const batch = batches[bi];
      const local = await rerankBatch(endpoint, model, key, query, batch.documents, ep.timeoutSec, ep.retries, signal);
      for (const r of local) {
        const globalIndex = batch.indices[r.index];
        if (globalIndex === undefined) continue;
        merged.push({ index: globalIndex, score: r.score });
      }
    }
  };
  const poolSize = Math.min(RERANK_BATCH_CONCURRENCY, batches.length);
  try {
    await Promise.all(Array.from({ length: poolSize }, () => worker()));
  } catch (e) {
    if (e instanceof EmbedError && typeof e.status === 'number' && RERANK_UNSUPPORTED_STATUS.has(e.status)) {
      rerankUnsupported = {
        sig,
        reason: `${e.message.replace(/[\s。.]+$/, '')}。本次会话内不再请求重排；修改 Rerank 的地址、密钥或模型后会重新尝试。`,
      };
    }
    throw e;
  }

  return merged.sort((a, b) => b.score - a.score);
}
