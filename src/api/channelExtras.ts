import { parse } from 'yaml';

/**
 * 渠道「附加参数」：与酒馆 API 连接设置里的同名项对应。
 *
 * 设置里存 YAML 文本（空串 = 不附加），发送前在这里解析成对象。用 `yaml` 包而不是手写解析：
 * 酒馆服务端就是用同一个包解析 custom_include_headers / custom_include_body 的，
 * 两边对同一段文本的理解一致；格式写错时由本模块明确报错，不会像酒馆那样静默忽略。
 */
export type ExtraField = 'extraHeaders' | 'extraBody' | 'excludeParams';

/** 报错时用的界面名称，与渠道弹窗里的标签一致。 */
export const EXTRA_FIELD_LABEL: Record<ExtraField, string> = {
  extraHeaders: '包含请求标头',
  extraBody: '包括主体参数',
  excludeParams: '排除主体参数',
};

/** 附加参数格式错误：field 指明是哪一项，message 是可直接展示的细节。 */
export class ChannelExtrasError extends Error {
  readonly field: ExtraField;

  constructor(field: ExtraField, message: string) {
    super(message);
    this.name = 'ChannelExtrasError';
    this.field = field;
  }
}

/** HTTP 头名称允许的字符（RFC 7230 token）；中文、空格、冒号都会在这里被拦下。 */
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseYaml(text: string, field: ExtraField): unknown {
  try {
    return parse(text);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ChannelExtrasError(field, `YAML 解析失败：${reason}`);
  }
}

function scalarText(value: unknown, field: ExtraField, what: string): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  throw new ChannelExtrasError(field, `${what}必须是字符串或数字，不能是对象或数组。`);
}

/**
 * 解析「包含请求标头」。
 * 支持 YAML 对象；值统一转成字符串（YAML 会把 3 解析成数字）。同名（不分大小写）后者覆盖前者。
 * 空文本 / 空对象返回 null，表示不附加。
 */
export function parseExtraHeaders(text?: string): Record<string, string> | null {
  const source = text?.trim();
  if (!source) return null;
  const doc = parseYaml(source, 'extraHeaders');
  if (doc == null) return null;
  if (!isRecord(doc)) {
    throw new ChannelExtrasError('extraHeaders', '应当是「键: 值」形式的 YAML 对象，例如 x-opencode-client: cli。');
  }
  // 头名大小写不敏感：先按小写归并，保留最后一次写法的原名与值
  const merged = new Map<string, [string, string]>();
  for (const [rawName, rawValue] of Object.entries(doc)) {
    const name = rawName.trim();
    if (!name || !HEADER_NAME.test(name)) {
      throw new ChannelExtrasError('extraHeaders', `请求头名称「${rawName}」不合法：不能包含空格、冒号或中文。`);
    }
    const value = rawValue == null ? '' : scalarText(rawValue, 'extraHeaders', `请求头「${name}」的值`);
    if (/[\r\n]/.test(value)) {
      throw new ChannelExtrasError('extraHeaders', `请求头「${name}」的值不能换行。`);
    }
    merged.set(name.toLowerCase(), [name, value]);
  }
  return merged.size ? Object.fromEntries(merged.values()) : null;
}

/**
 * 解析「包括主体参数」。
 * 只要求顶层是 YAML 对象，值可以是任意结构（数字/布尔/嵌套对象/数组），原样透传给服务端。
 * 空文本 / 空对象返回 null。
 */
export function parseExtraBody(text?: string): Record<string, unknown> | null {
  const source = text?.trim();
  if (!source) return null;
  const doc = parseYaml(source, 'extraBody');
  if (doc == null) return null;
  if (!isRecord(doc)) {
    throw new ChannelExtrasError('extraBody', '应当是「键: 值」形式的 YAML 对象，例如 top_k: 20。');
  }
  const body: Record<string, unknown> = {};
  for (const [rawKey, value] of Object.entries(doc)) {
    const key = rawKey.trim();
    if (!key) throw new ChannelExtrasError('extraBody', '参数名不能为空。');
    body[key] = value;
  }
  return Object.keys(body).length ? body : null;
}

/** 一次解析渠道的两项附加参数（供请求层使用）。 */
export interface ParsedChannelExtras {
  headers: Record<string, string> | null;
  body: Record<string, unknown> | null;
}

/**
 * 按头名不分大小写合并：extra 里的同名头覆盖 base（保留 extra 的写法）。
 * 必须这么做：HTTP 头名大小写不敏感，若同时出现 Authorization 与 authorization，
 * 服务端转成 Headers 时会把两个值用逗号拼起来，结果谁都不认。
 */
export function mergeHeaderRecords(
  base: Record<string, string>,
  extra: Record<string, string> | null,
): Record<string, string> {
  const out: Record<string, string> = { ...base };
  const actual = new Map(Object.keys(out).map(key => [key.toLowerCase(), key]));
  for (const [name, value] of Object.entries(extra ?? {})) {
    const lower = name.toLowerCase();
    const previous = actual.get(lower);
    if (previous !== undefined && previous !== name) delete out[previous];
    out[name] = value;
    actual.set(lower, name);
  }
  return out;
}

/** 一次解析渠道的两项附加参数（供请求层使用）。 */
export function parseChannelExtras(channel: { extraHeaders?: string; extraBody?: string }): ParsedChannelExtras {
  return {
    headers: parseExtraHeaders(channel.extraHeaders),
    body: parseExtraBody(channel.extraBody),
  };
}

/** 把「排除主体参数」数组序列化成 YAML 数组文本（编辑框显示用）。 */
export function formatExcludeParams(list: readonly string[]): string {
  return list.map(key => `- ${key}`).join('\n');
}

/**
 * 解析「排除主体参数」：接受 YAML 数组（- temperature 每行一项），
 * 也兼容旧版单行逗号分隔（temperature, max_tokens）。
 */
export function parseExcludeParams(text: string): string[] {
  const source = text.trim();
  if (!source) return [];
  const doc = parseYaml(source, 'excludeParams');
  let values: string[];
  if (doc == null) values = [];
  else if (Array.isArray(doc)) values = doc.map(item => scalarText(item, 'excludeParams', '数组里的参数名'));
  else if (typeof doc === 'string') values = doc.split(',');
  else if (typeof doc === 'number' || typeof doc === 'boolean') values = [String(doc)];
  else {
    throw new ChannelExtrasError('excludeParams', '应当是 YAML 数组（每行「- 参数名」），也可以直接写逗号分隔的参数名。');
  }
  return Array.from(new Set(values.map(value => value.trim()).filter(Boolean)));
}
