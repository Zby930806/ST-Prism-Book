/**
 * 摘要失败的诊断：摘要页报错卡里预览、复制的那一份快照。
 *
 * 前几行是白名单里的几项：宝书和酒馆的版本、能确认的模型 ID、主/副 API、是否流式、HTTP 状态、标准结束原因、失败类型。
 * 「定位」几行只说结构：字数和位置（数字）、类别、能确认安全的英文标签名和 JSON 键名、请求里与排查有关的几项设置，
 * 以及把文字换成占位符的「形状」（汉字→字、英文字母→a、数字→0，见 replyAnatomy.ts）。
 * 回复、正文和其他输入只在失败时拿来分析，分析完不留；地址、密钥、请求头、提示词和正文原文、思考原文、原始响应、
 * 报错原文、聊天标识一概不收。快照只放在内存里，不写进设置、聊天或文件，也不发给任何地方；换聊天就清掉。查不到的项写「未知」。
 * 记录只是旁观：不改请求、重试、校验和写入，记录本身出错也只是少一份诊断。
 */
import { shallowRef } from 'vue';
import { ApiError, finishKind, partialReply } from '@/api/errors';
import { mainApiResponseLength, type ChatMsg, type ResponseInfo, type ResponseObserver, type SentInfo } from '@/api/client';
import { apiSettings } from '@/api/settings';
import { getContext } from '@/st/context';
import { PLUGIN_VERSION } from '@/version';
import { extractJsonObject } from './json';
import { builtinStyleFor } from './prompts';
import {
  analyzeReply, formatTags, removedTags, tagTotal, textShape, validationLabel,
  type ObjectZone, type ParseStage, type ReplyAnatomy, type RootShape, type SyntaxInfo, type SyntaxKind, type TagSummary, type TextShape,
} from './replyAnatomy';
import { implausibleSummary } from './summarySanity';
import { SummaryResponseError } from './summaryResponse';

export const UNKNOWN = '未知';

export type SummaryFailureType = '空回复' | '非 JSON' | '缺/空 summary' | '明确截断' | '明确拒答' | '未知';

export interface SummaryDiagnostic {
  plugin: string;
  tavern: string;
  model: string;
  api: '主 API' | '副 API';
  stream: '是' | '否' | '未知';
  status: string;
  finishReason: string;
  failure: SummaryFailureType;
  /** 定位：一行一项，第一行是结论。只有数字、类别、能确认安全的英文名字和占位符形状，不含原文 */
  locate: string[];
}

/** 发请求的一方：主 API 还是副 API 渠道、请求用的模型名（主 API 的在发请求时读取）、发没发内容边界。 */
export interface DiagnosticSender {
  mainApi: boolean;
  readonly model: string;
  readonly contentBoundary?: boolean;
}

/** 这次摘要的材料。只在失败时读取，用来数标签和符号，不保存原文。 */
export interface DiagnosticSource {
  /** 摘要的楼层：逐层摘要一个，合并摘要一组（从小到大） */
  floors: readonly number[];
  /** 逐层摘要发给模型的楼层数：这一楼连同前面还没摘要的用户发言 */
  targets?: number;
  /** 发给模型的楼层正文：楼层原样和清洗后 */
  texts?: () => { raw: readonly string[]; cleaned: readonly string[] };
  /** 角色卡、主角设定、世界书 */
  inputs?: () => { card?: string; persona?: string; worldInfo?: string };
}

/** 各家接口文档里的结束原因（OpenAI 及兼容接口、DeepSeek、Anthropic、Gemini、Mistral、Cohere、智谱），按小写比较。 */
const STANDARD_FINISH_REASONS = new Set([
  'stop', 'length', 'content_filter', 'tool_calls', 'function_call', 'insufficient_system_resource', 'max_output_tokens',
  'end_turn', 'max_tokens', 'stop_sequence', 'tool_use', 'pause_turn', 'refusal', 'model_context_window_exceeded',
  'finish_reason_unspecified', 'safety', 'recitation', 'language', 'other', 'blocklist', 'prohibited_content', 'spii',
  'malformed_function_call', 'image_safety', 'unexpected_tool_call', 'too_many_tool_calls',
  'model_length', 'error', 'complete', 'error_toxic', 'error_limit', 'sensitive', 'network_error',
]);

/** 认得的结束原因原样（小写）给出；没收到写「未知」，收到了但不在上面的列表里也不显示原值。 */
export function standardFinishReason(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return UNKNOWN;
  const value = raw.trim().toLowerCase();
  return STANDARD_FINISH_REASONS.has(value) ? value : `${UNKNOWN}（非标准值）`;
}

/**
 * 只认常见模型名的写法：字母数字开头（Cloudflare 的 @cf/ 也算），由字母、数字和 . _ : / @ + - 组成。
 * 像地址、密钥、云资源名（带账号）或夹着长串随机字符、长串数字的，不显示。
 */
export function safeModelId(raw: unknown): string {
  const id = typeof raw === 'string' ? raw.trim() : '';
  if (!id || id.length > 128) return UNKNOWN;
  if (!/^[A-Za-z0-9@][A-Za-z0-9._:/@+-]*$/.test(id)) return UNKNOWN;
  if (id.includes('//') || /^arn:/i.test(id)) return UNKNOWN;
  if (/(?:^|[^A-Za-z0-9])(?:sk|ak|pk|rk)-/i.test(id)) return UNKNOWN;
  if (/[A-Za-z0-9]{40,}/.test(id) || /\d{10,}/.test(id)) return UNKNOWN;
  return id;
}

/**
 * 酒馆把自己的版本写在设置面板的 #version_display 里（如「SillyTavern 1.15.0 'release' (626b324fe)」），只取版本号。
 * TT 酒馆写的是它自己的版本（「TauriTavern 2.5.1 …」），记成「TT 酒馆 2.5.1」。
 */
export function tavernVersion(): string {
  try {
    if (typeof document === 'undefined') return UNKNOWN;
    const text = document.getElementById('version_display')?.textContent ?? '';
    const m = /^\s*(SillyTavern|TauriTavern)\s+(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)(?:\s|$)/.exec(text);
    if (!m?.[2]) return UNKNOWN;
    return m[1] === 'TauriTavern' ? `TT 酒馆 ${m[2]}` : m[2];
  } catch {
    return UNKNOWN;
  }
}

/** 主 API 是文本补全等接口时，插件拿到的「模型名」其实是连接状态文字，不能确认是模型 ID。 */
function requestModel(sender: DiagnosticSender): string {
  try {
    if (sender.mainApi && getContext()?.mainApi !== 'openai') return UNKNOWN;
    return safeModelId(sender.model);
  } catch {
    return UNKNOWN;
  }
}

/** 回复文本的大类；文本本身不保存。 */
type ReplyShape = 'empty' | 'no-json' | 'no-summary' | 'json';

function replyShape(raw: unknown, kind: 'floor' | 'lite'): ReplyShape {
  if (typeof raw !== 'string' || !raw.trim()) return 'empty';
  const parsed = extractJsonObject<unknown>(raw);
  if (parsed === null) return 'no-json';
  // 合并摘要的根键是 floors，逐层核对要知道请求了哪几层，这里不细分（定位里有）
  if (kind === 'lite') return 'json';
  if (typeof parsed !== 'object' || Array.isArray(parsed)) return 'no-summary';
  const summary = (parsed as Record<string, unknown>).summary;
  return typeof summary === 'string' && summary.trim() ? 'json' : 'no-summary';
}

/** 一次尝试里看到的情况。诊断的前几行和「定位」都说最后一次（也就是报错的那一次），「尝试」一行列出每一次怎么失败的。 */
interface Attempt {
  model: string;
  /** 交给发送的消息（只在内存里，这次摘要结束就随之丢掉） */
  messages: readonly ChatMsg[];
  boundary?: boolean;
  /** 逐层摘要用的模板 */
  template?: 'compact' | 'classic' | 'custom';
  taskMode?: string;
  /** 跟随主 API：末尾的预填充发没发、这次的最大回复；失败时再读一次（被拒后改用 8192 重试成功时会变小） */
  main?: { prefill: boolean; maxTokens: number; maxAfter?: number };
  stream?: boolean;
  status?: number;
  finishReason?: string;
  outputTokens?: number;
  sawReasoning?: boolean;
  streamEnd?: ResponseInfo['streamEnd'];
  sent?: SentInfo;
  /** 解析没通过时收到的回复（只在内存里，生成诊断后随这次摘要一起丢掉） */
  reply?: string;
  /** 这次尝试怎么失败的（一句短话） */
  outcome?: string;
}

/** 结束原因明确说了截断或审核时以它为准；其余按回复文本判断，判断不了写「未知」。 */
function failureTypeOf(attempt: Attempt, error: unknown, shape: ReplyShape | undefined): SummaryFailureType {
  const finish = finishKind(attempt.finishReason);
  if (finish === 'truncated') return '明确截断';
  if (finish === 'filtered') return '明确拒答';
  if (shape === 'empty' || (error instanceof ApiError && error.kind === 'empty')) return '空回复';
  if (shape === 'no-json') return '非 JSON';
  if (shape === 'no-summary') return '缺/空 summary';
  return '未知';
}

function httpStatus(value: unknown): string | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599 ? String(value) : undefined;
}

/* ============ 每次尝试的一句话 ============ */

const KIND_LABEL: Record<string, string> = {
  config: '设置有误，没有发出', network: '连不上', timeout: '超时', auth: '密钥或权限不对', 'not-found': '地址或模型不存在',
  'rate-limit': '请求太频繁', quota: '额度不足', 'context-length': '超出上下文长度', 'bad-request': '请求被拒（参数或内容不被接受）',
  server: '服务商出错', filtered: '被内容审核拦下', truncated: '输出达到上限', empty: '空回复', format: '响应格式不对',
  upstream: '上游报错', unknown: '其他错误',
};

function kindLabel(kind: string): string {
  return KIND_LABEL[kind] ?? KIND_LABEL.unknown;
}

const isAbort = (error: unknown): boolean => typeof DOMException !== 'undefined' && error instanceof DOMException && error.name === 'AbortError';

/** 请求本身失败（没拿到能解析的回复）。 */
function sendOutcome(error: unknown): string {
  if (error instanceof ApiError) {
    const status = httpStatus(error.status);
    return kindLabel(error.kind) + (status ? `（HTTP ${status}）` : '');
  }
  return isAbort(error) ? '被中止' : '其他错误';
}

const THINK_BLOCK = /<think(?:ing)?\b[\s\S]*?<\/think(?:ing)?>/gi;

/** 解析或校验没通过。 */
function parseOutcome(error: unknown, raw: string): string {
  if (!raw.trim()) return '空回复';
  if (error instanceof ApiError && error.kind === 'truncated') {
    return /^<think(?:ing)?\b/i.test(raw.replace(THINK_BLOCK, '').trim()) ? '思考标签没有闭合' : 'JSON 没写完';
  }
  if (error instanceof SummaryResponseError) {
    return extractJsonObject(raw) === null ? '解析不出 JSON' : `没通过校验（${validationLabel(error.message)}）`;
  }
  return '处理结果时出错';
}

/* ============ 定位 ============ */

interface Capture {
  sender: DiagnosticSender;
  kind: 'floor' | 'lite';
  source: DiagnosticSource;
  /** 最近几次尝试（至多 MAX_LISTED 次）和总次数 */
  attempts: Attempt[];
  total: number;
}

const MAX_LISTED = 6;

interface SourceShape { before: TextShape; after: TextShape; removed: TagSummary }

/** 写定位要用到的东西。reply 是最后一次收到的回复（解析没通过的那份，或报错里截断前收到的半截）。 */
interface Ctx {
  c: Capture;
  last: Attempt;
  error: unknown;
  reply?: string;
  partial: boolean;
  a?: ReplyAnatomy;
  src?: SourceShape;
  prefill: boolean;
  validation?: string;
}

const STAGE_TEXT: Record<ParseStage, string> = {
  direct: '原样就',
  cleaned: '换掉中文引号、去掉多余的逗号后',
  escaped: '给字符串里的英文双引号补上转义后',
  'escaped-cleaned': '换引号、去逗号并补转义后',
};

const KIND_TEXT: Record<SyntaxKind, string> = {
  'control-char': '字符串里有直接的控制字符',
  'bad-escape': '反斜杠后面不是 JSON 认的转义',
  'unterminated-string': '这里开始的字符串一直没有结束',
  'unescaped-quote': '英文双引号没有转义，字符串在这里提前结束了',
  'smart-quote': '该用英文双引号的地方用了中文引号',
  'single-quote': '用了英文单引号（JSON 只认双引号）',
  'unquoted-key': '键名没有加双引号',
  comment: '有注释（JSON 里不能有注释）',
  'trailing-comma': '有多余的逗号',
  'missing-comma': '两项之间少了逗号',
  'missing-colon': '键后面少了冒号',
  'tag-in-structure': '字符串外面出现了标签',
  'bad-literal': '用了 JSON 不认的值（如 NaN、undefined、True、None）',
  'bad-number': '数字的写法不对',
  'unexpected-end': 'JSON 没写完就结束了',
  'multiple-roots': '一个 JSON 结束后紧接着又是一个',
  'trailing-content': 'JSON 结束后还有别的内容',
  'unexpected-char': '出现了不该出现的字符',
};

const KIND_SHORT: Partial<Record<SyntaxKind, string>> = {
  'unescaped-quote': '没转义的英文双引号',
  'smart-quote': '中文引号',
  'trailing-comma': '多余的逗号',
};

/** 宝书解析时会自己修的几类（换中文引号、去多余逗号、补转义）。 */
const REPAIRABLE = new Set<SyntaxKind>(['unescaped-quote', 'smart-quote', 'trailing-comma']);

const STREAM_END: Record<NonNullable<ResponseInfo['streamEnd']>, string> = {
  done: '流以 [DONE] 正常结束',
  eof: '流没有收到 [DONE] 就断了',
  json: '要的是流式，收到的是整段 JSON',
};

/** 标签的称呼：英文名字照写，中文名字和不显示名字的只说类别。 */
function tagRef(name: string): string {
  if (/^[a-z]/.test(name)) return ` <${name}> 标签`;
  return name === '中文等标签' ? '中文名字的标签' : '名字不显示的标签';
}

/** 一处语法错误怎么说。tagNote 接在标签后面（如「原文里也有这个标签」）。 */
function syntaxText(s: SyntaxInfo, tagNote = ''): string {
  const where = s.path ? (s.inString ? `${s.path} 的字符串里` : `${s.path} 处`) : s.inString ? '字符串里' : '';
  let what: string;
  switch (s.kind) {
    case 'control-char':
      what = (where ? '' : '字符串里') + (s.detail === '换行' ? '直接换行了（JSON 字符串里的换行要写成 \\n）' : `有直接的${s.detail ?? '控制字符'}`);
      break;
    case 'bad-escape':
      what = `反斜杠后面是${s.detail ?? '别的字符'}，不是 JSON 认的转义`;
      break;
    case 'tag-in-structure':
      what = `字符串外面出现了${s.tag ? tagRef(s.tag.name) + tagNote : '标签'}`;
      break;
    case 'unexpected-char':
      what = `出现了不该出现的${s.char}`;
      break;
    default:
      what = KIND_TEXT[s.kind];
  }
  const tag = s.kind === 'tag-in-structure' || !s.tag ? ''
    : (s.tag.where === 'attr' ? `；在${tagRef(s.tag.name)}的属性里`
      : s.tag.where === 'inside' ? `；在${tagRef(s.tag.name)}里`
        : `；旁边有${tagRef(s.tag.name)}`) + tagNote;
  return `第 ${s.at} 字${where ? `（${where}）` : ''}：${what}${tag}`;
}

/** 哪个语法错误是真正卡住解析的那个：宝书会自己修的几类修完后看剩下的。 */
function blocker(a: ReplyAnatomy): { info: SyntaxInfo; note: string } | undefined {
  const d = a.syntax;
  const r = a.repaired;
  if (!d) return r && { info: r, note: '' };
  if (!r) return { info: d, note: '' };
  if (d.kind === 'unescaped-quote' && r.at > d.at && r.at - d.at <= 80) {
    return { info: d, note: `；宝书的自动补转义没修好（有的引号后面紧跟英文逗号、冒号或括号，被当成了字符串的结尾），补完后卡在第 ${r.at} 字` };
  }
  if (REPAIRABLE.has(d.kind)) return { info: r, note: `（第 ${d.at} 字的${KIND_SHORT[d.kind]}宝书已自动修正）` };
  return { info: d, note: `；自动修正后的版本卡在第 ${r.at} 字` };
}

/** 出错处挨着的标签原文里也有：多半是照抄了原文。 */
function sourceTagNote(x: Ctx, info: SyntaxInfo): string {
  const name = info.tag?.name;
  if (!name || !/^[a-z]/.test(name) || !x.src) return '';
  const inSource = (t: TagSummary) => t.names.some(n => n.name === name);
  if (inSource(x.src.after.tags)) return '（原文里也有这个标签）';
  return inSource(x.src.before.tags) ? '（楼层原文里有这个标签，清洗时去掉了）' : '';
}

function maxTokensOf(last: Attempt): { value?: number; text: string } {
  if (last.sent) {
    return last.sent.maxTokens === undefined
      ? { text: '最大输出没有发送（被排除参数去掉了，由服务商决定）' }
      : { value: last.sent.maxTokens, text: `最大输出 ${last.sent.maxTokens}` };
  }
  if (last.main) {
    const after = last.main.maxAfter;
    return after !== undefined && after < last.main.maxTokens
      ? { value: after, text: `最大回复 ${after}（设置是 ${last.main.maxTokens}，被拒后改用 ${after} 重试）` }
      : { value: last.main.maxTokens, text: `最大回复 ${last.main.maxTokens}` };
  }
  return { text: '' };
}

/** 结束原因不是截断时补一句：主 API 不报告结束原因；副 API 报的是别的原因；流没正常结束。 */
function finishNote(x: Ctx): string {
  const { last } = x;
  if (x.c.sender.mainApi) return '主 API 不报告结束原因';
  const fr = standardFinishReason(last.finishReason);
  const notCut = last.finishReason && !finishKind(last.finishReason) ? `结束原因是 ${fr}，不是输出上限` : '';
  const eof = last.stream && last.streamEnd === 'eof' ? '流没有收到 [DONE] 就断了' : '';
  return [notCut, eof].filter(Boolean).join('，');
}

function openText(x: Ctx): string {
  const o = x.a!.open!;
  let s = `JSON 没写完就结束了：从第 ${o.from} 字开始，停在 ${o.path || '根对象'}${o.inString ? ' 的字符串中间' : ''}`;
  if (x.c.sender.mainApi) s += '；主 API 不报告结束原因，多半是到了「跟随主 API 时的最大回复」';
  else {
    const note = finishNote(x);
    if (note) s += `；但${note}`;
  }
  return s;
}

/** 截断时停在哪里。 */
function stoppedAt(a: ReplyAnatomy, prefill: boolean): string {
  if (a.extract.outcome === 'empty') return '正文还没开始';
  if (a.think.startsUnclosed) return '还在写思考（<thinking> 没有闭合），JSON 还没开始';
  if (a.open) return `JSON 写到 ${a.open.path || '根对象'}${a.open.inString ? ' 的字符串中间' : ''}时停了`;
  if (a.extract.outcome === 'no-braces') {
    if (prefill && !a.think.open && !a.think.close) return '还在接着预填充写思考（没写到 </thinking>），JSON 还没开始';
    return a.think.cut ? '思考写完了，JSON 还没开始' : 'JSON 还没开始';
  }
  if (a.extract.outcome === 'ok') return 'JSON 已经写完，停在 JSON 后面的文字里';
  return '';
}

function keysText(r: RootShape): string {
  if (!r.keys.length) return r.hidden ? `${r.hidden} 个名字不显示的键` : '没有键';
  return `键 ${r.keys.join('、')}${r.hidden ? ` 和另外 ${r.hidden} 个` : ''}`;
}

/** 根上没有 summary 时找到的别处写法：英文的前面空一格。 */
function summaryAtText(at: string): string {
  return `写成了${/^[A-Za-z_]/.test(at) ? ' ' : ''}${at}`;
}

function floorIssues(f: NonNullable<RootShape['floors']>): string {
  return [
    f.missing.length ? `缺了 ${f.missing.slice(0, 12).map(n => `#${n}`).join('、')}${f.missing.length > 12 ? ' 等' : ''}` : '',
    f.extra ? `${f.extra} 条不是这一组的楼层（或不是对象）` : '',
    f.repeated ? `${f.repeated} 条是重复的楼层` : '',
    f.empty ? `${f.empty} 层的 summary 是空的` : '',
  ].filter(Boolean).join('，');
}

const sameRange = (o: { from: number; to: number }, b?: { from: number; to: number }) => !!b && o.from === b.from && o.to === b.to;

/** 提取到的、范围缩小后能解析的那一段以外，回复里另有的含 summary 的完整 JSON。 */
function otherComplete(a: ReplyAnatomy): Array<{ from: number; to: number; zone: ObjectZone }> {
  const body = a.extract.outcome === 'ok' ? a.extract.body : undefined;
  return a.complete.withSummary.filter(o => !sameRange(o, body) && !sameRange(o, a.narrower));
}

/** 完整 JSON 在回复的哪一块；被截思考的闭合标签截开的说清是哪个标签。inline 时接在逗号后面，带「在」。 */
function objectZone(a: ReplyAnatomy, zone: ObjectZone, inline = false): string {
  if (zone === '跨过截断处') return `被第 ${a.think.cutAt ?? '?'} 字的闭合标签截成了两半`;
  return inline ? `在${zone}` : zone;
}

function okText(x: Ctx): string {
  const a = x.a!;
  const r = a.root!;
  if (r.type !== '对象') return `JSON 能解析，但根是${r.type}，不是对象`;
  const other = otherComplete(a)[0];
  const body = a.extract.body;
  const elsewhere = other && body ? `；回复里另有含 summary 的完整 JSON（第 ${other.from}–${other.to} 字，${objectZone(a, other.zone, true)}），提取到的却是第 ${body.from}–${body.to} 字这一段` : '';
  if (x.c.kind === 'floor') {
    switch (r.summary) {
      case 'missing': return `JSON 能解析，但根对象里没有 summary（${r.summaryAt ? summaryAtText(r.summaryAt) : `根对象：${keysText(r)}`}）${elsewhere}`;
      case 'empty': return `JSON 能解析，但 summary 是空的${elsewhere}`;
      case 'not-string': return `JSON 能解析，但 summary 是${r.summaryType}，不是文字${elsewhere}`;
      default: return x.validation ? `JSON 和 summary 都在，但没通过校验：${x.validation}` : 'JSON 和 summary 都没问题，失败出在宝书处理结果的时候（看报错卡上的说明）';
    }
  }
  const f = r.floors;
  if (!f || f.type === '没有') return `JSON 能解析，但根对象里没有 floors（根对象：${keysText(r)}）`;
  if (f.type !== '数组') return `JSON 能解析，但 floors 是${f.type}，不是数组`;
  const issues = floorIssues(f);
  if (issues) return `JSON 能解析，floors 有 ${f.count} 条，但${issues}`;
  return x.validation ? `JSON 能解析，但没通过校验：${x.validation}` : 'JSON 能解析，floors 也对得上，失败出在宝书处理结果的时候（看报错卡上的说明）';
}

function narrowerText(x: Ctx): string {
  const a = x.a!;
  const n = a.narrower!;
  const b = a.extract.body;
  const has = n.summary ? '，里面有 summary' : '';
  const noClose = x.prefill && !a.think.close ? '（发了预填充，回复里却没有 </thinking>，思考和 JSON 没分开）' : '';
  if (n.side === 'fence') return `宝书只读了第一个代码块，要的 JSON 不在那里；不读代码块、看整段就能解析（第 ${n.from}–${n.to} 字${has}）`;
  if (n.side === 'start') {
    return `提取从第 ${b?.from ?? '?'} 字的 { 开始，这个 { 在 JSON 前面的文字里${noClose}；从第 ${n.from} 字的 { 开始就能解析（到第 ${n.to} 字${has}）`;
  }
  return `提取到第 ${b?.to ?? '?'} 字的 } 为止，这个 } 在 JSON 后面的文字里；到第 ${n.to} 字的 } 为止就能解析（从第 ${n.from} 字开始${has}）`;
}

/** 没有 JSON 的回复像不像拒答：只看思考之后的文字，用摘要校验里同一套很窄的规则，结果只给一句判断。 */
function looksLikeRefusal(reply: string): boolean {
  let text = reply.replace(/<think(?:ing)?\b[\s\S]*?(?:<\/think(?:ing)?>|$)/gi, '');
  const lower = text.toLowerCase();
  const close = Math.max(lower.lastIndexOf('</think>'), lower.lastIndexOf('</thinking>'));
  if (close >= 0) text = text.slice(close).replace(/^<\/think(?:ing)?>/i, '');
  text = text.trim();
  return !!text && implausibleSummary(text, 0, 'floor').includes('拒答');
}

function noBracesText(x: Ctx): string {
  const a = x.a!;
  if (a.narrower?.side === 'fence') return narrowerText(x);
  if (a.open) return openText(x);
  const inThink = a.complete.withSummary.find(o => o.zone === '思考里');
  if (inThink) return `含 summary 的 JSON 写在了思考里（第 ${inThink.from}–${inThink.to} 字），思考结束后${a.rest ? '没有 JSON' : '什么都没写'}`;
  if (a.think.cut && !a.rest) return `思考之后什么都没写（第 ${a.think.cutAt} 字是最后一个闭合标签）`;
  const zone = a.zones.find(z => z.zone === '正文里')?.tags;
  let s = `回复里没有 JSON（${a.think.cut ? '截掉思考后' : ''}找不到成对的 { }）`;
  if (a.fences.used) s = '宝书只读了第一个代码块，那里面没有成对的 { }';
  if (zone && tagTotal(zone)) {
    s += `，正文是带标签的文字（${formatTags(zone)}）`;
    const src = x.src;
    const shared = src ? zone.names.filter(n => [src.after.tags, src.before.tags].some(t => t.names.some(m => m.name === n.name))) : [];
    if (shared.length) s += `；原文里也有 ${shared.slice(0, 4).map(n => `<${n.name}>`).join('、')} 标签`;
  }
  if (x.reply && looksLikeRefusal(x.reply)) s += '；这段文字像拒答或在复述输出要求';
  return s;
}

function parseFailedText(x: Ctx): string[] {
  const a = x.a!;
  const out: string[] = [];
  if (a.escaped === 'entity') out.push('JSON 里的英文双引号写成了 HTML 转义 &quot;，JSON 读不了');
  else if (a.escaped === 'backslash') out.push('JSON 整个被转义了一层（引号前都带反斜杠，像是把 JSON 当成字符串又写了一遍）');
  else if (a.narrower) out.push(narrowerText(x));
  else if (a.open) out.push(openText(x));
  else {
    const b = blocker(a);
    out.push(b ? `JSON ${syntaxText(b.info, sourceTagNote(x, b.info))}${b.note}` : 'JSON 解析失败，没找到具体位置');
  }
  const inThink = a.complete.withSummary.find(o => o.zone === '思考里');
  if (inThink) out.push(`思考里还有一个含 summary 的完整 JSON（第 ${inThink.from}–${inThink.to} 字）`);
  return out;
}

/** 结论：第一句是主要原因，之后（至多两句）是另外值得看的。 */
function conclusions(x: Ctx): string[] {
  const { last, error, a } = x;
  const api = error instanceof ApiError ? error : undefined;
  const finish = finishKind(last.finishReason);
  const fr = standardFinishReason(last.finishReason);
  const status = httpStatus(api?.status) ?? httpStatus(last.status);
  const max = maxTokensOf(last);
  const out: string[] = [];

  if (finish === 'truncated') {
    const where = a ? stoppedAt(a, x.prefill) : last.sawReasoning ? '只收到思考内容，正文还没开始' : '';
    out.push(`输出达到上限被截断（结束原因 ${fr}${max.text ? `，${max.text}` : ''}）${where ? `：${where}` : ''}`);
    if (a?.extract.outcome === 'ok' && a.root) out.push(okText(x));
  } else if (finish === 'filtered') {
    out.push(`服务商的内容审核拦下了这次回复（结束原因 ${fr}）${a?.chars ? `，拦下前已写了 ${a.chars} 字` : ''}`);
  } else if (finish === 'interrupted') {
    out.push(`服务商中途出错停了（结束原因 ${fr}）${a?.chars ? `，已写了 ${a.chars} 字` : ''}`);
  } else if (api?.kind === 'empty' || a?.extract.outcome === 'empty') {
    const reasoning = last.sawReasoning ? '：服务商只返回了思考内容，正文是空的' : '';
    out.push(`回复是空的${reasoning}${last.outputTokens !== undefined ? `（输出 ${last.outputTokens} tokens）` : ''}`);
  } else if (!a) {
    if (api?.kind === 'config') out.push('设置有误，请求没有发出（看报错卡上的说明）');
    else if (status && Number(status) >= 400) out.push(`服务商返回 HTTP ${status}（${kindLabel(api?.kind ?? 'unknown')}），没有拿到回复`);
    else if (api?.kind === 'timeout') out.push(last.status ? '服务商已经开始响应，读回复时超时了，没有收到正文' : '等服务商响应超时了，没有拿到回复');
    else if (api) out.push(`请求失败（${kindLabel(api.kind)}），没有拿到回复`);
    else out.push(isAbort(error) ? '请求被中止' : '请求失败，没有拿到回复（看报错卡上的说明）');
  } else {
    if (api?.kind === 'timeout' && x.partial) out.push(`读回复时超时了（已收到 ${a.chars} 字）`);
    else if (api?.kind === 'server' && x.partial) out.push(`服务商中途出错（已收到 ${a.chars} 字）`);
    if (a.think.cutInJson && a.think.cutAt) {
      const name = a.think.names.includes('thinking') ? 'thinking' : 'think';
      out.push(`JSON 里面出现了 </${name}>（第 ${a.think.cutAt} 字），宝书按最后一个闭合的思考标签截掉了它前面的全部内容，把 JSON 截坏了`);
    } else {
      switch (a.extract.outcome) {
        case 'unclosed-think': {
          const name = a.think.names[0] ?? 'thinking';
          const found = a.complete.withSummary[0];
          const note = finishNote(x);
          out.push(`回复以 <${name}> 开头，后面却没有闭合标签，宝书把整条回复当成没写完的思考，没有往下找 JSON`
            + (found ? `；其实第 ${found.from}–${found.to} 字有含 summary 的完整 JSON` : '') + (note ? `（${note}）` : ''));
          break;
        }
        case 'no-braces': out.push(noBracesText(x)); break;
        case 'parse-failed': out.push(...parseFailedText(x)); break;
        case 'ok': if (a.root) out.push(okText(x)); break;
      }
    }
  }

  // 另外：输出用满了最大输出却没报截断；流没收到 [DONE]
  if (finish !== 'truncated' && last.outputTokens !== undefined && max.value !== undefined && last.outputTokens >= max.value) {
    out.push(`输出 ${last.outputTokens} tokens 已经到了最大输出 ${max.value}，可能其实被截断了`);
  }
  if (last.stream && last.streamEnd === 'eof' && !out.some(s => s.includes('[DONE]'))) out.push('流没有收到 [DONE] 就断了，回复可能不完整');
  if (!out.length) out.push('没有找到明确原因（看下面各项）');
  return out.slice(0, 3);
}

/* ---- 各行 ---- */

function floorLine(c: Capture): string {
  const f = c.source.floors;
  if (!f.length) return `楼层：${UNKNOWN}`;
  if (c.kind === 'floor') {
    const more = (c.source.targets ?? 1) - 1;
    return `楼层：#${f[0]}${f[0] === 0 ? '（开场白）' : ''}${more > 0 ? `，连同前面 ${more} 条用户发言` : ''}`;
  }
  const greeting = f.includes(0) ? '，含开场白' : '';
  return f.length > 1 ? `楼层：#${f[0]}–#${f[f.length - 1]}（合并摘要 ${f.length} 层${greeting}）` : `楼层：#${f[0]}（合并摘要${greeting}）`;
}

function attemptLine(c: Capture): string {
  const skipped = c.total - c.attempts.length;
  const items = c.attempts.map((x, i) => `第 ${skipped + i + 1} 次${x.outcome ?? '情况不明'}`);
  return `尝试：共 ${c.total} 次${skipped ? `（只列最后 ${c.attempts.length} 次）` : ''}：${items.join('；')}`;
}

function thinkText(a: ReplyAnatomy, prefill: boolean): string {
  const t = a.think;
  if (!t.open && !t.close) return prefill ? '无（发了以 <thinking> 开头的预填充，回复里却没有 </thinking>）' : '无';
  const parts = [`${t.names.map(n => `<${n}>`).join('、')} 开 ${t.open} 个、闭 ${t.close} 个`];
  if (t.startsUnclosed) parts.push('开头那个没有闭合');
  if (t.cut) parts.push(`按第 ${t.cutAt} 字的最后一个闭合标签截掉了前 ${t.cutChars} 字`);
  if (t.cutInJson) parts.push('这个闭合标签在一个完整的 JSON 里面');
  if (t.inJson) parts.push('有一对思考标签在 JSON 里面（宝书整段去掉了）');
  return parts.join('；');
}

function zoneTags(a: ReplyAnatomy): string {
  const parts = a.zones.filter(z => tagTotal(z.tags)).map(z => `${z.zone} ${formatTags(z.tags)}`);
  return parts.length ? parts.join('；') : '无';
}

function extractText(a: ReplyAnatomy): string {
  const e = a.extract;
  const range = e.body ? `第 ${e.body.from}–${e.body.to} 字` : '';
  switch (e.outcome) {
    case 'empty': return '回复是空的';
    case 'unclosed-think': return '开头的思考标签没有闭合，宝书没有往下找 JSON';
    case 'no-braces': return a.fences.used ? '第一个代码块里没有成对的 { }' : `${a.think.cut ? '截掉思考后' : ''}没有成对的 { }`;
    case 'parse-failed': return `${range}解析失败（原样、换引号去逗号、补转义都试过）`;
    case 'ok': return `${range}${STAGE_TEXT[e.stage ?? 'direct']}能解析`;
  }
}

function rootText(a: ReplyAnatomy, kind: 'floor' | 'lite'): string {
  const r = a.root!;
  if (r.type !== '对象') return `根：${r.type}`;
  if (kind === 'floor') {
    const summary = r.summary === 'ok' ? `${r.summaryChars} 字`
      : r.summary === 'missing' ? `没有${r.summaryAt ? `（${summaryAtText(r.summaryAt)}）` : ''}`
        : r.summary === 'empty' ? '是空的' : `是${r.summaryType}`;
    return `根对象：${keysText(r)}；summary ${summary}`;
  }
  const f = r.floors!;
  const floors = f.type === '没有' ? '没有' : f.type !== '数组' ? `是${f.type}` : `${f.count} 条${floorIssues(f) ? `（${floorIssues(f)}）` : ''}`;
  return `根对象：${keysText(r)}；floors ${floors}`;
}

function replyLines(x: Ctx, a: ReplyAnatomy): string[] {
  const { last } = x;
  const parts = [`${x.partial ? '出错前已收到 ' : ''}${a.chars} 字${a.chars ? `、${a.lines} 行` : ''}`];
  if (last.outputTokens !== undefined) {
    const max = maxTokensOf(last).value;
    parts.push(`输出 ${last.outputTokens} tokens${max !== undefined ? `（最大 ${max}）` : ''}`);
  }
  if (last.sawReasoning) parts.push('服务商另外返回了思考内容（不在正文里）');
  if (last.stream && last.streamEnd) parts.push(STREAM_END[last.streamEnd]);
  const out = [`回复：${parts.join('；')}`];
  if (!a.chars) return out;
  if (a.whole !== undefined) out.push(`形状：${a.whole}`);
  else out.push(`开头：${a.head}`, `结尾：${a.tail}`);
  out.push(`思考标签：${thinkText(a, x.prefill)}`, `其他标签：${zoneTags(a)}`);
  if (a.entities.length) out.push(`HTML 转义：${a.entities.map(e => `${e.name}×${e.count}`).join('、')}`);
  if (a.fences.count) out.push(`代码块：${a.fences.count} 个${a.fences.used ? '，宝书只读第一个' : ''}`);
  out.push(`JSON 提取：${extractText(a)}`);
  if (a.syntax) out.push(`语法错误：${syntaxText(a.syntax)}`, `出错处：${a.syntax.shape}`);
  if (a.repaired) {
    out.push(`自动修正后：${syntaxText(a.repaired)}`);
    if (a.repaired.shape !== a.syntax?.shape) out.push(`修正后出错处：${a.repaired.shape}`);
  }
  if (a.open) out.push(`没写完：JSON 从第 ${a.open.from} 字开始，停在 ${a.open.path || '根对象'}${a.open.inString ? ' 的字符串中间' : ''}`);
  if (a.narrower) out.push(`范围：${narrowerText(x)}`);
  const others = otherComplete(a);
  if (others.length) {
    out.push(`含 summary 的完整 JSON：${others.slice(0, 4).map(o => `第 ${o.from}–${o.to} 字（${objectZone(a, o.zone)}）`).join('、')}${a.complete.capped ? '（只找了前几处）' : ''}`);
  }
  if (a.root) out.push(rootText(a, x.c.kind));
  return out;
}

/** 自定义请求体和排除参数里认得的参数名照写，其余只计数（名字是用户填的）。 */
const STANDARD_PARAMS = new Set([
  'temperature', 'top_p', 'top_k', 'top_a', 'min_p', 'max_tokens', 'max_completion_tokens', 'max_output_tokens',
  'presence_penalty', 'frequency_penalty', 'repetition_penalty', 'seed', 'stop', 'n', 'logit_bias', 'logprobs', 'top_logprobs',
  'response_format', 'reasoning_effort', 'reasoning', 'thinking', 'enable_thinking', 'thinking_budget', 'include_reasoning',
  'tool_choice', 'tools', 'parallel_tool_calls', 'stream_options', 'safe_prompt', 'safety_settings', 'prefix', 'verbosity',
  'service_tier', 'transforms', 'provider', 'models', 'route', 'messages', 'model', 'stream',
]);

function paramList(names: readonly string[]): string {
  const known = names.filter(n => STANDARD_PARAMS.has(n));
  const other = names.length - known.length;
  return [...known, ...(other ? [`另 ${other} 项`] : [])].join('、') || '无';
}

const EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

function effortValue(value: string): string {
  return EFFORTS.has(value.toLowerCase()) ? value.toLowerCase() : '其他值';
}

function effortText(sent: SentInfo): string {
  const { effort, effortSent } = sent;
  if (!effort && !effortSent) return '自动（没设）';
  if (!effortSent) return `${effortValue(effort)}（被排除，没有发出）`;
  if (!effort) return `${effortValue(effortSent)}（写在自定义请求体里）`;
  if (effortSent === effort) return effortValue(effort);
  return `${effortValue(effortSent)}（自定义请求体里写的，盖过了设置的 ${effortValue(effort)}）`;
}

function roleCounts(messages: readonly ChatMsg[]): string {
  const n = (role: ChatMsg['role']) => messages.filter(m => m.role === role).length;
  return [`系统 ${n('system')}`, `用户 ${n('user')}`, ...(n('assistant') ? [`助手 ${n('assistant')}`] : [])].join('、');
}

function requestLine(x: Ctx): string {
  const { last } = x;
  const tail = last.messages[last.messages.length - 1]?.role === 'assistant';
  const dropped = tail && !x.prefill;
  const messages = dropped ? last.messages.slice(0, -1) : last.messages;
  const chars = messages.reduce((n, m) => n + Array.from(String(m.content ?? '')).length, 0);
  const parts = [`${x.c.sender.mainApi ? '跟随主 API；' : ''}消息 ${messages.length} 条（${roleCounts(messages)}）`];
  parts.push(x.prefill ? '末尾带预填充' : tail ? '预填充没有发送' : '没有预填充');
  parts.push(`提示词约 ${chars} 字`);
  if (last.sent) {
    parts.push(maxTokensOf(last).text, `思考强度 ${effortText(last.sent)}`);
    const params = last.sent.params;
    if (params.length) parts.push(`自定义参数 ${paramList(params)}`);
    if (last.sent.excluded.length) parts.push(`排除参数 ${paramList(last.sent.excluded)}`);
  } else if (last.main) {
    parts.push(maxTokensOf(last).text);
  } else {
    parts.push('请求没有发出');
  }
  const mode = apiSettings.contentBoundary === 'always' ? '始终发送' : apiSettings.contentBoundary === 'never' ? '不发送' : '自动，DeepSeek 不发';
  parts.push(`内容边界${last.boundary === undefined ? UNKNOWN : last.boundary ? '发了' : '没发'}（设置：${mode}）`);
  return `请求：${parts.join('；')}`;
}

function sourceShapes(source: DiagnosticSource): SourceShape | undefined {
  if (!source.texts) return undefined;
  const { raw, cleaned } = source.texts();
  const before = textShape(raw.join('\n'));
  const after = textShape(cleaned.join('\n'));
  return { before, after, removed: removedTags(before.tags, after.tags) };
}

function sourceLine(src: SourceShape): string {
  const t = src.after;
  const parts = [`发给模型 ${t.chars} 字（楼层原文 ${src.before.chars} 字）`, `标签 ${formatTags(t.tags)}`];
  if (tagTotal(src.removed)) parts.push(`清洗时去掉了 ${formatTags(src.removed)}`);
  parts.push(`花括号 ${t.braces}、英文双引号 ${t.quotes}、反斜杠 ${t.backslashes}${t.fences ? `、代码块 ${t.fences}` : ''}`);
  if (src.before.timeTags) parts.push('有时间标签');
  return `原文：${parts.join('；')}`;
}

function inputPart(name: string, text: string | undefined): string {
  if (!text?.trim()) return `${name}无`;
  const s = textShape(text);
  return `${name} ${s.chars} 字${tagTotal(s.tags) ? `（标签 ${formatTags(s.tags, 6)}）` : ''}`;
}

function inputLine(c: Capture, last: Attempt): string {
  const parts: string[] = [];
  const inputs = attemptOr(() => c.source.inputs?.(), undefined);
  if (inputs) {
    parts.push(inputPart('角色卡', inputs.card), inputPart('主角设定', inputs.persona));
    if (c.kind === 'floor') parts.push(inputPart('世界书', inputs.worldInfo));
  }
  const mode = last.taskMode;
  parts.push(mode === 'disabled' ? '任务说明关闭' : mode === 'custom' ? inputPart('任务说明（自定义）', apiSettings.prompts.jailbreak) : mode === 'default' ? '任务说明默认' : `任务说明${UNKNOWN}`);
  return `其他输入：${parts.join('；')}`;
}

function templateLine(last: Attempt): string {
  if (last.template === 'compact') return '模板：内置精简版';
  if (last.template === 'classic') return '模板：内置旧版';
  if (last.template !== 'custom') return `模板：${UNKNOWN}`;
  const s = textShape(apiSettings.prompts.summary ?? '');
  return `模板：自定义 ${s.chars} 字${tagTotal(s.tags) ? `（标签 ${formatTags(s.tags, 6)}）` : ''}`;
}

/** 读材料出错时少这一项，不影响别的。 */
function attemptOr<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

function locateLines(c: Capture, last: Attempt, error: unknown): string[] {
  const partial = last.reply === undefined ? partialReply(error) : '';
  const reply = last.reply ?? (partial || undefined);
  const a = reply !== undefined ? analyzeReply(reply, { kind: c.kind, floors: c.source.floors }) : undefined;
  const tail = last.messages[last.messages.length - 1]?.role === 'assistant';
  const x: Ctx = {
    c, last, error, reply, a,
    partial: !!partial,
    src: attemptOr(() => sourceShapes(c.source), undefined),
    prefill: last.sent ? last.sent.prefill : last.main ? last.main.prefill : tail,
    // 提取不出 JSON 时宝书报的总是同一句「根对象缺少 summary」，这时写出来只会误导
    validation: error instanceof SummaryResponseError && (!a || a.extract.outcome === 'ok') ? validationLabel(error.message) : undefined,
  };
  const [main, ...also] = conclusions(x);
  const lines = [`结论：${main}`, ...also.map(s => `另外：${s}`), floorLine(c)];
  if (c.total > 1) lines.push(attemptLine(c));
  if (x.validation) lines.push(`校验：${x.validation}`);
  if (a) lines.push(...replyLines(x, a));
  lines.push(requestLine(x));
  if (x.src) lines.push(sourceLine(x.src));
  lines.push(inputLine(c, last));
  if (c.kind === 'floor') lines.push(templateLine(last));
  return lines;
}

function snapshotOf(c: Capture, last: Attempt, error: unknown): SummaryDiagnostic {
  const shape = last.reply === undefined ? undefined : replyShape(last.reply, c.kind);
  let locate: string[];
  try {
    locate = locateLines(c, last, error);
  } catch {
    locate = ['结论：整理定位信息时出错，只有上面几项'];
  }
  return {
    plugin: PLUGIN_VERSION.trim() || UNKNOWN,
    tavern: tavernVersion(),
    model: last.model,
    api: c.sender.mainApi ? '主 API' : '副 API',
    stream: last.stream === undefined ? UNKNOWN : last.stream ? '是' : '否',
    // 报错里的状态码是插件归类用的（酒馆把上游 401 改成 400 时按状态说明还原），没有时用收到的响应状态
    status: httpStatus(error instanceof ApiError ? error.status : undefined) ?? httpStatus(last.status) ?? UNKNOWN,
    finishReason: standardFinishReason(last.finishReason),
    failure: failureTypeOf(last, error, shape),
    locate,
  };
}

/* ============ 当前这份诊断 ============ */

// 换聊天时加一；请求开始后换过聊天的失败不留诊断
let chatEpoch = 0;
const attached = new WeakMap<object, { epoch: number; snapshot: SummaryDiagnostic }>();
const current = shallowRef<{ message: string; snapshot: SummaryDiagnostic } | null>(null);

/** 记下一次失败：错误上挂着本聊天的诊断就换成它，否则清掉（报错换成了别的，旧诊断不能留着）。 */
export function rememberSummaryDiagnostic(error: unknown, message: string): void {
  const entry = error !== null && typeof error === 'object' ? attached.get(error) : undefined;
  current.value = entry && message && entry.epoch === chatEpoch ? { message, snapshot: entry.snapshot } : null;
}

/** 换聊天：清掉诊断，还在请求中的摘要之后失败也不再记。 */
export function resetSummaryDiagnostics(): void {
  chatEpoch += 1;
  current.value = null;
}

/** 摘要页报错卡用：只有报错仍是记下诊断时的那一条才给出。 */
export function summaryDiagnosticFor(message: string): SummaryDiagnostic | null {
  const entry = current.value;
  return entry && message && entry.message === message ? entry.snapshot : null;
}

export function formatSummaryDiagnostic(d: SummaryDiagnostic): string {
  const lines = [
    '棱镜宝书摘要诊断',
    `宝书版本：${d.plugin}`,
    `酒馆版本：${d.tavern}`,
    `模型 ID：${d.model}`,
    `API：${d.api}`,
    `流式：${d.stream}`,
    `HTTP 状态：${d.status}`,
    `结束原因：${d.finishReason}`,
    `失败类型：${d.failure}`,
  ];
  if (d.locate?.length) lines.push('—— 定位 ——', ...d.locate);
  return lines.join('\n');
}

/* ============ 一次摘要请求的记录 ============ */

export interface SummaryDiagnosticCapture {
  /** 每次尝试开头调用（在发请求前的核对之前）：核对没通过、没发请求时，这次失败不留诊断。 */
  begin(): void;
  /** 真正发请求时调用，传入这次要发的消息，返回交给请求的观察器。 */
  request(messages: readonly ChatMsg[]): ResponseObserver;
  /** 包住发送：请求本身失败时记下这次怎么失败的，照原样把结果或错误交回去。 */
  sent<T>(reply: Promise<T>): Promise<T>;
  /** 包一层解析函数：照原样解析，没通过时记下这份回复（只在内存里）和这次怎么失败的。 */
  parse<T>(parse: (raw: string, finalAttempt: boolean) => T): (raw: string, finalAttempt: boolean) => T;
  /** 失败时把诊断挂到最终抛出的错误上，原样返回这个错误。 */
  attach<E>(error: E): E;
}

/** kind：floor 是逐层摘要（根对象里的 summary），lite 是较早楼层的合并摘要（根键 floors）。 */
export function startSummaryDiagnostic(sender: DiagnosticSender, kind: 'floor' | 'lite', source: DiagnosticSource = { floors: [] }): SummaryDiagnosticCapture {
  const epoch = chatEpoch;
  const capture: Capture = { sender, kind, source, attempts: [], total: 0 };
  let attempt: Attempt | null = null;
  const mainMaxAfter = (mine: Attempt) => {
    if (mine.main) mine.main.maxAfter = mainApiResponseLength();
  };
  return {
    begin() {
      attempt = null;
    },
    request(messages) {
      const mine: Attempt = { model: requestModel(sender), messages };
      try {
        mine.boundary = sender.contentBoundary;
        if (sender.mainApi) {
          mine.main = { prefill: apiSettings.mainApiPrefill !== false && messages[messages.length - 1]?.role === 'assistant', maxTokens: mainApiResponseLength() };
        }
        if (kind === 'floor') mine.template = builtinStyleFor('summary') ?? 'custom';
        mine.taskMode = apiSettings.taskContextMode;
      } catch {
        /* 少几项，不影响请求 */
      }
      attempt = mine;
      capture.total += 1;
      capture.attempts.push(mine);
      if (capture.attempts.length > MAX_LISTED) capture.attempts.shift();
      return info => {
        mine.stream = info.stream;
        if (info.status !== undefined) mine.status = info.status;
        if (info.finishReason !== undefined) mine.finishReason = info.finishReason;
        if (info.outputTokens !== undefined) mine.outputTokens = info.outputTokens;
        if (info.sawReasoning !== undefined) mine.sawReasoning = info.sawReasoning;
        if (info.streamEnd !== undefined) mine.streamEnd = info.streamEnd;
        if (info.sent) mine.sent = info.sent;
      };
    },
    sent(reply) {
      const mine = attempt;
      if (!mine) return reply;
      return reply.then(undefined, (error: unknown) => {
        try {
          mine.outcome = sendOutcome(error);
          mainMaxAfter(mine);
        } catch {
          /* 少一句说明 */
        }
        throw error;
      });
    },
    parse(parse) {
      return (raw, finalAttempt) => {
        try {
          return parse(raw, finalAttempt);
        } catch (error) {
          const mine = attempt;
          if (mine) {
            try {
              mine.reply = raw;
              const what = parseOutcome(error, raw);
              mine.outcome = mine.outcome ? `${mine.outcome}，已收到的部分${what}` : what;
              mainMaxAfter(mine);
            } catch {
              /* 少一句说明 */
            }
          }
          throw error;
        }
      };
    },
    attach(error) {
      const mine = attempt;
      if (!mine || error === null || typeof error !== 'object') return error;
      try {
        attached.set(error, { epoch, snapshot: snapshotOf(capture, mine, error) });
      } catch {
        /* 少一份诊断，不影响报错 */
      }
      return error;
    },
  };
}
