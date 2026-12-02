/**
 * API 设置里的「自定义请求头」「自定义请求体」:把填写的文字读成对象,并检查不能设置的名称。
 *
 * 两种写法都认:
 *  - 整段是一个 JSON 对象(以 { 开头);
 *  - 每行一个「名称: 值」。空行和以 # 开头的行不算;行首可以带「- 」(酒馆「附加参数」里的列表写法),
 *    冒号用全角的也认,名称可以带双引号、行末可以带逗号(从 JSON 里整行粘贴过来时)。
 * 请求体的值先按 JSON 读(数字、true/false/null、带双引号的文字、写在一行里的对象或数组),读不成的当作普通文字;
 * 请求头的值一律是文字。
 *
 * 在浏览器里读,是因为酒馆后端按 YAML 读 custom_include_headers、custom_include_body,读不成时不报错、直接不加
 * (src/util.js 的 mergeObjectWithYaml)。这里先读成对象,有问题就说明;发给酒馆的字符串由 client.ts 用 JSON.stringify 生成。
 */

export interface CustomRequest {
  /** 要附加的请求头。Authorization、Content-Type 的写法已统一成酒馆用的大小写 */
  headers: Record<string, string>;
  /** 要并进请求体的参数 */
  body: Record<string, unknown>;
}

export type CustomResult<T> = { ok: true; value: T } | { ok: false; error: string };

/** 填写有误时:是哪一段,原因是什么(句末不带句号)。 */
export interface CustomRequestIssue {
  field: '自定义请求头' | '自定义请求体';
  error: string;
}

/** 两段文字所在的设置:副 API 渠道,或札记、世界书、规划的专用 API。 */
export interface CustomRequestSource {
  customHeaders?: string;
  customBody?: string;
}

const ok = <T>(value: T): CustomResult<T> => ({ ok: true, value });
const fail = (error: string): CustomResult<never> => ({ ok: false, error });
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** 请求体里由插件决定的参数:不能在这里设置,说明该去哪里改。(用 Map:名称是用户填的,不能去查普通对象上继承来的属性) */
const RESERVED_BODY = new Map([
  ['messages', '不能设置 messages，它是插件生成的提示词'],
  ['model', '不能设置 model，模型名请填在「模型」里'],
  ['stream', '不能设置 stream，是否流式由流式开关决定'],
]);
/** 由发请求的一方自动填写的请求头,改了请求会发不出去。 */
const RESERVED_HEADERS = new Set(['content-length', 'host', 'connection', 'transfer-encoding']);
/** 酒馆自己会带的两个请求头:名称统一成它用的写法,同名才是替换,不会多出一个只差大小写的。 */
const CANONICAL_HEADERS = new Map([['authorization', 'Authorization'], ['content-type', 'Content-Type']]);
/** 会改到对象原型的名称,请求头和请求体都不收。 */
const UNSAFE_NAMES = new Set(['__proto__', 'constructor', 'prototype']);
const NOT_AN_ARRAY = '不能填 JSON 数组，请填一个 JSON 对象（以 { 开头），或每行写一个「名称: 值」';

/** JSON 写错时尽量指出在第几行(各浏览器的报错写法不同,认不出就不写)。 */
function jsonErrorPlace(text: string, error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  const line = /\bline (\d+) column/.exec(message)?.[1];
  if (line) return `（第 ${line} 行附近）`;
  const position = /\bposition (\d+)/.exec(message)?.[1];
  return position ? `（第 ${text.slice(0, Number(position)).split('\n').length} 行附近）` : '';
}

function readJsonObject(text: string): CustomResult<Record<string, unknown>> {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    return fail(`不是合法的 JSON${jsonErrorPlace(text, error)}，请检查括号、逗号和英文双引号`);
  }
  return isRecord(data) ? ok(data) : fail('要填一个 JSON 对象（以 { 开头、以 } 结尾）');
}

interface Entry {
  line: number;
  name: string;
  value: string;
}

/** 按行拆成「名称: 值」。label 是报错里对冒号前面那一段的叫法;请求头的名称另有更严的检查,这里不重复(looseName)。 */
function readEntries(text: string, label: string, looseName = false): CustomResult<Entry[]> {
  const entries: Entry[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim().replace(/^-\s+/, '');
    if (!line || line.startsWith('#')) continue;
    const no = i + 1;
    let name: string;
    let rest: string;
    // "名称": 值 —— 名称带双引号时里面可以有冒号
    const quoted = /^("(?:[^"\\]|\\.)*")\s*[:：]/.exec(line);
    if (quoted) {
      try {
        name = String(JSON.parse(quoted[1]));
      } catch {
        return fail(`第 ${no} 行：${label}的引号里有认不出的写法`);
      }
      rest = line.slice(quoted[0].length);
    } else {
      const at = line.search(/[:：]/);
      if (at < 0) return fail(`第 ${no} 行没有写成「${label}: 值」`);
      name = line.slice(0, at).trim().replace(/^'(.*)'$/, '$1');
      rest = line.slice(at + 1);
    }
    name = name.trim();
    if (!name) return fail(`第 ${no} 行：冒号前面没有写${label}`);
    // 没加引号的名称里出现括号、引号、逗号或空格,多半是把别的写法(JSON 数组、缩进的多层写法)贴了进来
    if (!looseName && !quoted && /[\s{}[\]",]/.test(name)) return fail(`第 ${no} 行：冒号前面的「${name}」不像${label}，请检查这一行的写法`);
    entries.push({ line: no, name, value: rest.trim() });
  }
  return ok(entries);
}

function readBodyValue(entry: Entry): CustomResult<unknown> {
  // 行末的逗号不算(从 JSON 里整行粘贴过来时会带着)
  const text = entry.value.endsWith(',') ? entry.value.slice(0, -1).trimEnd() : entry.value;
  if (!text) {
    return fail(`第 ${entry.line} 行：${entry.name} 后面没有写值。值是对象或数组时写成一行 JSON，如 thinking: {"type": "disabled"}`);
  }
  try {
    return ok(JSON.parse(text));
  } catch {
    /* 不是 JSON:下面按普通文字读 */
  }
  if (/^[{["]/.test(text)) return fail(`第 ${entry.line} 行：${entry.name} 的值不是合法的 JSON，对象的键和文字都要用英文双引号`);
  const single = /^'(.*)'$/.exec(text);
  if (single) return ok(single[1]);
  if (/^(?:true|false)$/i.test(text)) return ok(text.toLowerCase() === 'true');
  if (/^null$/i.test(text)) return ok(null);
  if (/^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(text)) return ok(Number(text));
  // 「a: 1, b: 2」这样一行写了几个参数:照普通文字读会把后面的都算进第一个参数的值里。确实要这段文字时加英文双引号
  if (/,\s*["']?[\w.-]+["']?\s*[:：]/.test(text)) return fail(`第 ${entry.line} 行：一行只能写一个参数，请把逗号后面的内容另起一行`);
  return ok(text);
}

/** 读「自定义请求体」。留空返回空对象。 */
export function parseCustomBody(text: string | undefined): CustomResult<Record<string, unknown>> {
  const source = text ?? '';
  if (!source.trim()) return ok({});
  const pairs: Array<[string, unknown]> = [];
  if (source.trimStart().startsWith('[')) return fail(NOT_AN_ARRAY);
  if (source.trimStart().startsWith('{')) {
    const parsed = readJsonObject(source);
    if (!parsed.ok) return parsed;
    pairs.push(...Object.entries(parsed.value));
  } else {
    const entries = readEntries(source, '参数');
    if (!entries.ok) return entries;
    const seen = new Set<string>();
    for (const entry of entries.value) {
      if (seen.has(entry.name)) return fail(`第 ${entry.line} 行：参数 ${entry.name} 写了两次`);
      seen.add(entry.name);
      const value = readBodyValue(entry);
      if (!value.ok) return value;
      pairs.push([entry.name, value.value]);
    }
  }
  for (const [name] of pairs) {
    const reserved = RESERVED_BODY.get(name);
    if (reserved) return fail(reserved);
    if (UNSAFE_NAMES.has(name)) return fail(`参数名 ${name} 不能使用`);
  }
  return ok(Object.fromEntries(pairs));
}

/** 读「自定义请求头」。留空返回空对象。 */
export function parseCustomHeaders(text: string | undefined): CustomResult<Record<string, string>> {
  const source = text ?? '';
  if (!source.trim()) return ok({});
  const found: Array<{ where: string; name: string; value: string }> = [];
  if (source.trimStart().startsWith('[')) return fail(NOT_AN_ARRAY);
  if (source.trimStart().startsWith('{')) {
    const parsed = readJsonObject(source);
    if (!parsed.ok) return parsed;
    for (const [name, value] of Object.entries(parsed.value)) {
      if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') return fail(`请求头 ${name} 的值要是一段文字`);
      found.push({ where: '', name: name.trim(), value: String(value).trim() });
    }
  } else {
    const entries = readEntries(source, '名称', true);
    if (!entries.ok) return entries;
    for (const entry of entries.value) {
      let value = entry.value;
      // "名称": "值", —— JSON 的写法:去掉行末的逗号和两头的引号
      const json = /^("(?:[^"\\]|\\.)*")\s*,?$/.exec(value);
      if (json) {
        try {
          value = String(JSON.parse(json[1]));
        } catch {
          return fail(`第 ${entry.line} 行：请求头 ${entry.name} 的值的引号里有认不出的写法`);
        }
      } else {
        value = value.replace(/^'(.*)'$/, '$1');
      }
      found.push({ where: `第 ${entry.line} 行：`, name: entry.name, value: value.trim() });
    }
  }
  const pairs: Array<[string, string]> = [];
  const seen = new Set<string>();
  for (const { where, name, value } of found) {
    const lower = name.toLowerCase();
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name) || UNSAFE_NAMES.has(lower)) {
      return fail(`${where}请求头名称「${name}」不能使用，名称只能由英文字母、数字和 - 这类半角符号组成，中间不能有空格`);
    }
    if (RESERVED_HEADERS.has(lower)) return fail(`${where}请求头 ${name} 由酒馆自动填写，不能自定义`);
    if (seen.has(lower)) return fail(`${where}请求头 ${name} 写了两次`);
    if (!value) return fail(`${where}请求头 ${name} 没有写值`);
    if (!/^[\x20-\x7E]+$/.test(value)) return fail(`${where}请求头 ${name} 的值里有不能使用的字符，只能用英文字母、数字和半角符号`);
    seen.add(lower);
    pairs.push([CANONICAL_HEADERS.get(lower) ?? name, value]);
  }
  return ok(Object.fromEntries(pairs));
}

/** 两段都读;任一段有问题时返回是哪一段和原因。 */
export function parseCustomRequest(source: CustomRequestSource): { ok: true; value: CustomRequest } | ({ ok: false } & CustomRequestIssue) {
  const headers = parseCustomHeaders(source.customHeaders);
  if (!headers.ok) return { ok: false, field: '自定义请求头', error: headers.error };
  const body = parseCustomBody(source.customBody);
  if (!body.ok) return { ok: false, field: '自定义请求体', error: body.error };
  return { ok: true, value: { headers: headers.value, body: body.value } };
}

/** 保存设置前的检查:有问题时返回一句说明,没有问题返回空串。 */
export function customRequestIssue(source: CustomRequestSource): string {
  const parsed = parseCustomRequest(source);
  return parsed.ok ? '' : `${parsed.field}：${parsed.error}。`;
}

/** 两段是否都没有填。 */
export function customRequestEmpty(source: CustomRequestSource): boolean {
  return !(source.customHeaders ?? '').trim() && !(source.customBody ?? '').trim();
}

/** 界面上的一句概况:各填了几项,或哪一段填写有误。 */
export function describeCustomRequest(source: CustomRequestSource): string {
  if (customRequestEmpty(source)) return '未填写';
  const parsed = parseCustomRequest(source);
  if (!parsed.ok) return `${parsed.field}填写有误`;
  const headers = Object.keys(parsed.value.headers).length;
  const body = Object.keys(parsed.value.body).length;
  return [headers ? `请求头 ${headers} 项` : '', body ? `请求体 ${body} 项` : ''].filter(Boolean).join(' · ') || '未填写';
}
