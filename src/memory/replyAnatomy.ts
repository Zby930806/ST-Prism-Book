/**
 * 摘要回复的结构分析，只给失败诊断用。
 *
 * 返回的都是结构：字数和位置（数字）、类别、能确认安全的 ASCII 标签名和 JSON 键名，以及把文字换成占位符后的「形状」
 * （汉字→字、英文字母→a、数字→0，只留标点、换行、标签名和键名）。不返回任何一段原文。
 *
 * 提取步骤与 json.ts 的 extractJsonObject 一一对应，另外记下每一步落在原回复的什么位置：
 * 去掉闭合的思考块 → 开头是没闭合的思考标签时放弃 → 截掉最后一个 </think(ing)> 及之前 → 只取第一个代码块 →
 * 第一个 { 到最后一个 } → 原样、修引号逗号、补转义、修完再补转义，共四次解析。
 * 改 extractJsonObject 时这里要一起改；replyAnatomy.test.ts 里有逐条对拍。
 */

/* ============ 名字：只认短的 ASCII 标识符 ============ */

const SECRET_LIKE = /^(?:sk|ak|pk|rk)[-_]|[A-Za-z0-9]{24,}|\d{6,}/i;

/** 标签名（小写）：字母开头的短 ASCII 标识符；非 ASCII、过长、像密钥或长串随机字符的返回 null。 */
export function safeTagName(name: string): string | null {
  const lower = name.toLowerCase();
  return lower.length <= 32 && /^[a-z][a-z0-9_:.-]*$/.test(lower) && !SECRET_LIKE.test(lower) ? lower : null;
}

/** JSON 键名：同上，只允许字母、数字和下划线。 */
export function safeKeyName(name: string): string | null {
  return name.length <= 32 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !SECRET_LIKE.test(name) ? name : null;
}

/** 摘要键常见的中文写法：只认这几个词，原样显示。 */
const CHINESE_SUMMARY_KEYS = ['摘要', '本楼摘要', '楼层摘要', '剧情摘要', '总结', '内容'];

/* ============ 位置与字符类别 ============ */

/** text 第 index 个 UTF-16 单元处是第几个字（按码点数，从 1 数）。 */
export function charPos(text: string, index: number): number {
  let n = 1;
  const end = Math.min(Math.max(index, 0), text.length);
  for (let i = 0; i < end; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < end) {
      const d = text.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) i++;
    }
    n++;
  }
  return n;
}

export function charCount(text: string): number {
  return charPos(text, text.length) - 1;
}

function isCjk(code: number): boolean {
  return (code >= 0x3400 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff) || (code >= 0x20000 && code <= 0x3134f)
    || (code >= 0x3040 && code <= 0x30ff) || (code >= 0xac00 && code <= 0xd7af);
}

const CJK_PUNCT = '，。、；：？！“”‘’（）【】《》「」『』…—～·';

/** 一个字符的类别（给用户看的中文名），不带字符本身。 */
export function charClass(ch: string | undefined): string {
  if (ch === undefined || ch === '') return '结尾';
  const code = ch.codePointAt(0)!;
  if (ch === '"') return '英文双引号';
  if (ch === "'") return '英文单引号';
  if ('“”‘’'.includes(ch)) return '中文引号';
  if (ch === '<' || ch === '>') return '尖括号';
  if (ch === '{' || ch === '}') return '花括号';
  if (ch === '[' || ch === ']') return '方括号';
  if (ch === ',') return '英文逗号';
  if (ch === ':') return '英文冒号';
  if (ch === '\\') return '反斜杠';
  if (ch === '\n' || ch === '\r') return '换行';
  if (ch === '\t') return '制表符';
  if (code < 0x20 || code === 0x7f) return '控制字符';
  if (ch === ' ') return '空格';
  if (/[0-9０-９]/.test(ch)) return '数字';
  if (/[A-Za-z]/.test(ch)) return '英文字母';
  if (isCjk(code)) return '汉字';
  if (/\s/.test(ch)) return '空白';
  if (CJK_PUNCT.includes(ch)) return '中文标点';
  if (/\p{L}/u.test(ch)) return '其他文字';
  return '其他符号';
}

/* ============ 标签 ============ */

/** HTML/XML 风格的标签和注释。名字以 ASCII 字母或非 ASCII 字符开头；「a < b」「<3」这类不算。 */
const TAG_SOURCE = String.raw`<!--[\s\S]*?-->|<(\/?)([A-Za-z][A-Za-z0-9_:.-]*|[^\x00-\x7F<>\s\/][^\s<>\/]*)(\s[^<>]*)?\/?>`;

export interface TagHit {
  /** 原文里的 UTF-16 下标 [start, end) */
  start: number;
  end: number;
  /** 安全的 ASCII 名字（小写）；非 ASCII 或不安全的为 null */
  name: string | null;
  /** 名字是不是 ASCII 字母开头 */
  ascii: boolean;
  close: boolean;
  comment: boolean;
  /** 带属性（有等号） */
  attrs: boolean;
}

export function findTags(text: string, max = 5000): TagHit[] {
  const out: TagHit[] = [];
  for (const m of text.matchAll(new RegExp(TAG_SOURCE, 'g'))) {
    if (out.length >= max) break;
    const start = m.index!;
    const end = start + m[0].length;
    if (m[0].startsWith('<!--')) {
      out.push({ start, end, name: null, ascii: true, close: false, comment: true, attrs: false });
      continue;
    }
    const ascii = /^[A-Za-z]/.test(m[2]);
    out.push({ start, end, name: ascii ? safeTagName(m[2]) : null, ascii, close: m[1] === '/', comment: false, attrs: !!m[3]?.includes('=') });
  }
  return out;
}

const isThinkName = (name: string | null): boolean => name === 'think' || name === 'thinking';
const isTimeTag = (name: string | null): boolean => name === 'bbs_start' || name === 'bbs_end';

export interface TagSummary {
  names: Array<{ name: string; count: number }>;
  /** 中文等非 ASCII 名字的标签 */
  nonAscii: number;
  /** ASCII 但过长或像密钥、不显示名字的标签 */
  hidden: number;
  comments: number;
}

/** 按名字计数：同名的开标签和闭标签取较多的那个（成对的 <span>…</span> 算 1 个）。 */
export function summarizeTags(hits: readonly TagHit[]): TagSummary {
  const open = new Map<string, number>();
  const close = new Map<string, number>();
  const bump = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + 1);
  let comments = 0;
  for (const h of hits) {
    if (h.comment) { comments++; continue; }
    const key = h.name ?? (h.ascii ? '\u0000hidden' : '\u0000nonAscii');
    bump(h.close ? close : open, key);
  }
  const count = (key: string) => Math.max(open.get(key) ?? 0, close.get(key) ?? 0);
  const names = [...new Set([...open.keys(), ...close.keys()])]
    .filter(k => !k.startsWith('\u0000'))
    .map(name => ({ name, count: count(name) }))
    .sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { names, nonAscii: count('\u0000nonAscii'), hidden: count('\u0000hidden'), comments };
}

export function tagTotal(t: TagSummary): number {
  return t.names.reduce((n, x) => n + x.count, 0) + t.nonAscii + t.hidden + t.comments;
}

export function formatTags(t: TagSummary, max = 8): string {
  const parts = t.names.slice(0, max).map(n => `${n.name}×${n.count}`);
  if (t.names.length > max) parts.push(`另 ${t.names.length - max} 种`);
  if (t.nonAscii) parts.push(`中文等标签×${t.nonAscii}`);
  if (t.hidden) parts.push(`其他标签×${t.hidden}`);
  if (t.comments) parts.push(`注释×${t.comments}`);
  return parts.length ? parts.join('、') : '无';
}

/* ============ 形状：文字换成占位符，只留结构 ============ */

const KEEP = new Set([...`!"#$%&'()*+,-./:;<=>?@[\\]^_\`{|}~`, ...CJK_PUNCT]);

function maskChar(ch: string): string {
  if (ch === '\n' || ch === '\r') return '⏎';
  if (ch === '\t') return '⇥';
  const code = ch.codePointAt(0)!;
  if (code < 0x20 || code === 0x7f) return '¤';
  if (/\s/.test(ch)) return ' ';
  if (KEEP.has(ch)) return ch;
  if (/[0-9０-９]/.test(ch)) return '0';
  if (/[A-Za-zＡ-Ｚａ-ｚ]/.test(ch)) return 'a';
  if (isCjk(code)) return '字';
  if (/\p{L}/u.test(ch)) return 'a';
  return '·';
}

/** 标签里保留尖括号、斜杠、等号、引号和安全的标签名、属性名；属性值照常换成占位符。 */
function keepTagStructure(w: string, a: number, b: number, keep: Uint8Array): void {
  if (w.startsWith('<!--', a)) {
    keep.fill(1, a, Math.min(a + 4, b));
    if (b - a >= 7) keep.fill(1, b - 3, b);
    return;
  }
  let i = a;
  keep[i++] = 1;
  if (w[i] === '/') keep[i++] = 1;
  const name = /^[A-Za-z][A-Za-z0-9_:.-]*/.exec(w.slice(i, b))?.[0];
  if (name) {
    if (safeTagName(name)) keep.fill(1, i, i + name.length);
    i += name.length;
  } else {
    while (i < b && !/[\s>/]/.test(w[i])) i++;
  }
  let value = false;
  while (i < b) {
    const c = w[i];
    if (c === '>' || c === '/') { keep[i++] = 1; value = false; continue; }
    if (c === '=') { keep[i++] = 1; value = true; continue; }
    if (/\s/.test(c)) { i++; continue; }
    if (c === '"' || c === "'") {
      keep[i] = 1;
      const close = w.indexOf(c, i + 1);
      if (close < 0 || close >= b) { i = b; break; }
      keep[close] = 1;
      i = close + 1;
      value = false;
      continue;
    }
    if (value) {
      while (i < b && !/[\s>]/.test(w[i])) i++;
      value = false;
      continue;
    }
    const attr = /^[A-Za-z_:][A-Za-z0-9_:.-]*/.exec(w.slice(i, b))?.[0];
    if (attr) {
      if (safeTagName(attr)) keep.fill(1, i, i + attr.length);
      i += attr.length;
      continue;
    }
    i++;
  }
}

/** 认标签和键名时往截取范围两边多看的长度；切口落在标签、键名中间时最多往外补这么长，把它补全。 */
const SHAPE_CONTEXT = 256;
const SHAPE_EDGE = 32;

/**
 * text[from, to) 的形状。汉字→字、英文字母→a、数字→0、其他符号→·；标点、换行（⏎）、制表符（⇥）照留，
 * 标签的结构和安全的标签名、属性名、JSON 键名、几个有名字的 HTML 转义（&quot; 等）照留。
 * 两头切在标签或键名中间时把它补全（至多多带 SHAPE_EDGE 个单元）。mark 是要标出的位置（UTF-16 下标），在它前面插 ▲。
 */
export function shapeOf(text: string, from: number, to: number, mark?: number): string {
  let a = Math.max(0, from);
  let b = Math.min(text.length, Math.max(a, to));
  const base = Math.max(0, a - SHAPE_CONTEXT);
  const w = text.slice(base, Math.min(text.length, b + SHAPE_CONTEXT));
  const keep = new Uint8Array(w.length);
  const spans: Array<[number, number]> = [];
  for (const m of w.matchAll(new RegExp(TAG_SOURCE, 'g'))) {
    keepTagStructure(w, m.index!, m.index! + m[0].length, keep);
    spans.push([m.index!, m.index! + m[0].length]);
  }
  for (const m of w.matchAll(/"([A-Za-z_][A-Za-z0-9_]*)"(?=\s*:)/g)) {
    if (safeKeyName(m[1])) keep.fill(1, m.index! + 1, m.index! + 1 + m[1].length);
    spans.push([m.index!, m.index! + m[0].length]);
  }
  // 数字形式的转义（&#26519;）能拼出原文的字，照常遮掉
  for (const m of w.matchAll(/&(?:quot|lt|gt|amp|apos|nbsp);/gi)) {
    keep.fill(1, m.index!, m.index! + m[0].length);
    spans.push([m.index!, m.index! + m[0].length]);
  }
  for (const [s, e] of spans.map(([s, e]) => [base + s, base + e])) {
    if (s < a && a < e && a - s <= SHAPE_EDGE) a = s;
    if (s < b && b < e && e - b <= SHAPE_EDGE) b = e;
  }
  const low = (i: number) => { const c = text.charCodeAt(i); return c >= 0xdc00 && c <= 0xdfff; };
  if (a > 0 && a < text.length && low(a)) a--;
  if (b < text.length && b > 0 && low(b)) b++;
  let out = a > 0 ? '…' : '';
  for (let i = a; i < b; i++) {
    if (mark === i) out += '▲';
    const c = text[i];
    if (c === '\r' && i + 1 < b && text[i + 1] === '\n') continue;
    const code = text.codePointAt(i)!;
    const ch = String.fromCodePoint(code);
    out += keep[i - base] ? ch : maskChar(ch);
    if (code > 0xffff) i++;
  }
  if (mark !== undefined && mark >= b && b === text.length) out += '▲';
  if (b < text.length) out += '…';
  return out;
}

/* ============ 严格的 JSON 检查：找出第一个错在哪 ============ */

export type SyntaxKind =
  | 'control-char' | 'bad-escape' | 'unterminated-string' | 'unescaped-quote' | 'smart-quote' | 'single-quote'
  | 'unquoted-key' | 'comment' | 'trailing-comma' | 'missing-comma' | 'missing-colon' | 'tag-in-structure'
  | 'bad-literal' | 'bad-number' | 'unexpected-end' | 'multiple-roots' | 'trailing-content' | 'unexpected-char';

export interface ScanError {
  kind: SyntaxKind;
  /** 出错位置（UTF-16 下标）；unterminated-string 是这个字符串开始的引号，unescaped-quote 是提前结束字符串的那个引号 */
  at: number;
  /** 出错时所在的键和下标，如 ['npcs', 'add', 0, 'desc'] */
  path: Array<string | number>;
  inString: boolean;
  /** 出错前刚读完的值是字符串 */
  afterString: boolean;
}

export type ScanResult = { ok: true; end: number } | { ok: false; error: ScanError };

const BAD_LITERALS = new Set(['NaN', 'Infinity', 'undefined', 'True', 'False', 'None', 'nil', 'TRUE', 'FALSE', 'NULL', 'Null']);

/**
 * 按 JSON 语法（与 JSON.parse 相同的规则）从 start 处读一个值。whole 为 true 时这个值之后只能有空白；
 * 为 false 时读完这个值就停，返回它结束的位置。只判断对错和位置，不构造结果。
 */
export function scanJson(text: string, start = 0, whole = true): ScanResult {
  const n = text.length;
  let i = start;
  const stack: boolean[] = [];
  const path: Array<string | number> = [];
  let prevString = -1;
  const fail = (kind: SyntaxKind, at: number, inString = false): ScanResult =>
    ({ ok: false, error: { kind, at: Math.max(0, Math.min(at, n)), path: path.slice(), inString, afterString: prevString >= 0 } });
  const skip = () => {
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13) i++;
      else break;
    }
  };
  const digit = (c: string | undefined) => c !== undefined && c >= '0' && c <= '9';
  const comment = () => text[i] === '/' && (text[i + 1] === '/' || text[i + 1] === '*');

  const readString = (): ScanResult | null => {
    const s = i++;
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 34) { i++; return null; }
      if (c === 92) {
        const e = text[i + 1];
        if (e === undefined) return fail('unterminated-string', s, true);
        if (e === '"' || e === '\\' || e === '/' || e === 'b' || e === 'f' || e === 'n' || e === 'r' || e === 't') { i += 2; continue; }
        if (e === 'u') {
          const hex = text.slice(i + 2, i + 6);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) { i += 6; continue; }
          if (i + 6 > n && /^[0-9a-fA-F]*$/.test(hex)) return fail('unterminated-string', s, true);
        }
        return fail('bad-escape', i, true);
      }
      if (c < 32) return fail('control-char', i, true);
      i++;
    }
    return fail('unterminated-string', s, true);
  };

  const readNumber = (): ScanResult | null => {
    const s = i;
    const end = (): ScanResult => fail(i >= n ? 'unexpected-end' : 'bad-number', s);
    if (text[i] === '-') i++;
    if (text[i] === '0') {
      i++;
      if (digit(text[i])) return fail('bad-number', s);
    } else if (digit(text[i])) {
      while (digit(text[i])) i++;
    } else return end();
    if (text[i] === '.') {
      i++;
      if (!digit(text[i])) return end();
      while (digit(text[i])) i++;
    }
    if (text[i] === 'e' || text[i] === 'E') {
      i++;
      if (text[i] === '+' || text[i] === '-') i++;
      if (!digit(text[i])) return end();
      while (digit(text[i])) i++;
    }
    return null;
  };

  /** 值的位置上出现了不能开始一个值的字符。 */
  const badValue = (): ScanResult => {
    const c = text[i];
    if (c === "'") return fail('single-quote', i);
    if (comment()) return fail('comment', i);
    if (c === '<') return fail('tag-in-structure', i);
    if ('“”‘’'.includes(c)) return fail('smart-quote', i);
    if (c === '.' || c === '+') return fail('bad-number', i);
    const word = /^[A-Za-z]+/.exec(text.slice(i, i + 12))?.[0];
    if (word) {
      if (i + word.length >= n && ['true', 'false', 'null'].some(l => l.startsWith(word))) return fail('unexpected-end', n);
      return fail(BAD_LITERALS.has(word) ? 'bad-literal' : 'unexpected-char', i);
    }
    return fail('unexpected-char', i);
  };

  /** 读键和冒号（i 已跳过空白，指向键的位置）。成功时把键放进 path。 */
  const readKey = (commaAt: number): ScanResult | null => {
    if (i >= n) return fail('unexpected-end', n);
    const c = text[i];
    if (c === '"') {
      const s = i;
      const r = readString();
      if (r) return r;
      let key = '?';
      try { key = JSON.parse(text.slice(s, i)) as string; } catch { /* 已检查过，不会走到这里 */ }
      prevString = -1;
      skip();
      path.push(key);
      if (i >= n) return fail('unexpected-end', n);
      if (text[i] !== ':') return fail('missing-colon', i);
      i++;
      return null;
    }
    if (c === '}' && commaAt >= 0) return fail('trailing-comma', commaAt);
    if (c === "'") return fail('single-quote', i);
    if (/[\p{L}_$]/u.test(c)) return fail('unquoted-key', i);
    if (comment()) return fail('comment', i);
    if (c === '<') return fail('tag-in-structure', i);
    if ('“”‘’'.includes(c)) return fail('smart-quote', i);
    return fail('unexpected-char', i);
  };

  let expectValue = true;
  for (;;) {
    if (expectValue) {
      skip();
      if (i >= n) return fail('unexpected-end', n);
      const c = text[i];
      if (c === '"') {
        const r = readString();
        if (r) return r;
        prevString = i - 1;
        expectValue = false;
        continue;
      }
      prevString = -1;
      if (c === '{') {
        i++;
        skip();
        if (text[i] === '}') { i++; expectValue = false; continue; }
        stack.push(false);
        const r = readKey(-1);
        if (r) return r;
        continue;
      }
      if (c === '[') {
        i++;
        skip();
        if (text[i] === ']') { i++; expectValue = false; continue; }
        stack.push(true);
        path.push(0);
        continue;
      }
      if (c === '-' || digit(c)) {
        const r = readNumber();
        if (r) return r;
        expectValue = false;
        continue;
      }
      if (text.startsWith('true', i) || text.startsWith('null', i)) { i += 4; expectValue = false; continue; }
      if (text.startsWith('false', i)) { i += 5; expectValue = false; continue; }
      return badValue();
    }
    // 一个值读完了
    if (!stack.length) {
      const end = i;
      if (!whole) return { ok: true, end };
      skip();
      if (i >= n) return { ok: true, end };
      return fail(text[i] === '{' || text[i] === '[' ? 'multiple-roots' : 'trailing-content', i);
    }
    const arr = stack[stack.length - 1];
    skip();
    if (i >= n) return fail('unexpected-end', n);
    const c = text[i];
    if (c === ',') {
      const commaAt = i++;
      skip();
      if (arr) {
        if (text[i] === ']') return fail('trailing-comma', commaAt);
        path[path.length - 1] = (path[path.length - 1] as number) + 1;
        prevString = -1;
        expectValue = true;
        continue;
      }
      path.pop();
      const r = readKey(commaAt);
      if (r) return r;
      expectValue = true;
      continue;
    }
    if (c === (arr ? ']' : '}')) {
      i++;
      stack.pop();
      path.pop();
      prevString = -1;
      continue;
    }
    // 两项之间出了问题
    if (c === '"') return fail('missing-comma', i);
    if (comment()) return fail('comment', i);
    if (prevString >= 0 && c !== ']' && c !== '}' && c !== ':') return fail('unescaped-quote', prevString, true);
    if (c === '<') return fail('tag-in-structure', i);
    if ('“”‘’'.includes(c)) return fail('smart-quote', i);
    return fail('unexpected-char', i);
  }
}

/** 出错位置的键路径，如 npcs.add[0].desc；不安全的键名写成 ?。 */
export function formatPath(path: ReadonlyArray<string | number>): string {
  let out = '';
  for (const seg of path.slice(0, 8)) {
    if (typeof seg === 'number') out += `[${seg}]`;
    else {
      const key = safeKeyName(seg) ?? '?';
      out += out ? `.${key}` : key;
    }
  }
  return path.length > 8 ? `${out}…` : out;
}

/* ============ 与 extractJsonObject 对应的提取过程（带位置） ============ */

/** 一段处理过的文字和它每个字符在原回复里的下标。 */
interface Mapped { s: string; m: Int32Array }

const identity = (raw: string): Mapped => {
  const m = new Int32Array(raw.length);
  for (let i = 0; i < raw.length; i++) m[i] = i;
  return { s: raw, m };
};
const sub = (x: Mapped, a: number, b = x.s.length): Mapped => ({ s: x.s.slice(a, b), m: x.m.subarray(a, b) });
const trimmed = (x: Mapped): Mapped => {
  const t = x.s.trim();
  if (!t) return sub(x, 0, 0);
  const lead = x.s.length - x.s.trimStart().length;
  return sub(x, lead, lead + t.length);
};
/** x 的第 at 个字符在原回复里的下标；at 是末尾时取最后一个字符之后。 */
const rawIndex = (x: Mapped, at: number): number =>
  at < x.s.length ? x.m[Math.max(0, at)] : x.s.length ? x.m[x.s.length - 1] + 1 : 0;

function removeAll(x: Mapped, re: RegExp, removed: Array<[number, number]>): Mapped {
  let s = '';
  const m: number[] = [];
  let last = 0;
  for (const hit of x.s.matchAll(re)) {
    const a = hit.index!;
    const b = a + hit[0].length;
    s += x.s.slice(last, a);
    for (let k = last; k < a; k++) m.push(x.m[k]);
    if (b > a) removed.push([x.m[a], x.m[b - 1] + 1]);
    last = b;
  }
  s += x.s.slice(last);
  for (let k = last; k < x.s.length; k++) m.push(x.m[k]);
  return { s, m: Int32Array.from(m) };
}

/** 等同 s.replace(re, '$1')，其中 $1 是每处匹配的最后一个字符。 */
function keepLast(x: Mapped, re: RegExp): Mapped {
  let s = '';
  const m: number[] = [];
  let last = 0;
  for (const hit of x.s.matchAll(re)) {
    const a = hit.index!;
    const b = a + hit[0].length;
    s += x.s.slice(last, a) + x.s[b - 1];
    for (let k = last; k < a; k++) m.push(x.m[k]);
    m.push(x.m[b - 1]);
    last = b;
  }
  s += x.s.slice(last);
  for (let k = last; k < x.s.length; k++) m.push(x.m[k]);
  return { s, m: Int32Array.from(m) };
}

/** 与 json.ts 的 escapeStrayQuotes 相同，另外记下位置。 */
function escapeMapped(x: Mapped): Mapped {
  const s = x.s;
  let out = '';
  const m: number[] = [];
  let inString = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (!inString) {
      out += c;
      m.push(x.m[i]);
      if (c === '"') inString = true;
      continue;
    }
    if (c === '\\') {
      out += c;
      m.push(x.m[i]);
      if (i + 1 < s.length) { out += s[i + 1]; m.push(x.m[i + 1]); i++; }
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < s.length && /\s/.test(s[j])) j++;
      const next = j < s.length ? s[j] : '';
      if (next === '' || next === ':' || next === ',' || next === '}' || next === ']') {
        out += c;
        m.push(x.m[i]);
        inString = false;
      } else {
        out += '\\"';
        m.push(x.m[i], x.m[i]);
      }
      continue;
    }
    out += c;
    m.push(x.m[i]);
  }
  return { s: out, m: Int32Array.from(m) };
}

export type ParseStage = 'direct' | 'cleaned' | 'escaped' | 'escaped-cleaned';

interface Stages {
  stage?: ParseStage;
  value?: unknown;
  /** 四次都失败时：修完再补转义后的文字（找修正后仍有的错） */
  last?: Mapped;
}

const tryParse = (s: string): { ok: boolean; value?: unknown } => {
  try { return { ok: true, value: JSON.parse(s) }; } catch { return { ok: false }; }
};

function parseStages(body: Mapped): Stages {
  const direct = tryParse(body.s);
  if (direct.ok) return { stage: 'direct', value: direct.value };
  const cleaned = keepLast({ s: body.s.replace(/[“”]/g, '"').replace(/[‘’]/g, "'"), m: body.m }, /,\s*([}\]])/g);
  const c = tryParse(cleaned.s);
  if (c.ok) return { stage: 'cleaned', value: c.value };
  const e = tryParse(escapeMapped(body).s);
  if (e.ok) return { stage: 'escaped', value: e.value };
  const last = escapeMapped(cleaned);
  const ec = tryParse(last.s);
  if (ec.ok) return { stage: 'escaped-cleaned', value: ec.value };
  return { last };
}

export type ExtractOutcome = 'ok' | 'empty' | 'unclosed-think' | 'no-braces' | 'parse-failed';

interface Trace {
  outcome: ExtractOutcome;
  stage?: ParseStage;
  value?: unknown;
  thinkBlocks: Array<[number, number]>;
  unclosedAt?: number;
  /** 按最后一个 </think(ing)> 截断：这个标签的位置、截断后正文的开头 */
  cutAt?: number;
  keptFrom?: number;
  /** 读了第一个代码块：内容在原回复里的范围 */
  fence?: { start: number; end: number };
  preFence?: Mapped;
  post?: Mapped;
  body?: Mapped;
  last?: Mapped;
}

/** 逐步重走 extractJsonObject，结果与它相同（value），另外记下每一步的位置。 */
function traceExtract(raw: string): Trace {
  const t: Trace = { outcome: 'empty', thinkBlocks: [] };
  if (!raw) return t;
  let x = trimmed(identity(raw));
  if (!x.s) return t;
  x = trimmed(removeAll(x, /<think(?:ing)?\b[\s\S]*?<\/think(?:ing)?>/gi, t.thinkBlocks));
  if (/^<think(?:ing)?\b/i.test(x.s)) {
    t.outcome = 'unclosed-think';
    t.unclosedAt = x.m[0];
    return t;
  }
  if (/<\/think(?:ing)?>/i.test(x.s)) {
    const lower = x.s.toLowerCase();
    const lastClose = Math.max(lower.lastIndexOf('</think>'), lower.lastIndexOf('</thinking>'));
    if (lastClose >= 0) {
      const close = x.s.slice(lastClose).match(/^<\/think(?:ing)?>/i)?.[0] ?? '';
      t.cutAt = rawIndex(x, lastClose);
      x = trimmed(sub(x, lastClose + close.length));
      t.keptFrom = x.s.length ? x.m[0] : raw.length;
    }
  }
  t.preFence = x;
  const fence = x.s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) {
    const innerEnd = fence.index! + fence[0].length - 3;
    const innerStart = innerEnd - fence[1].length;
    const inner = sub(x, innerStart, innerEnd);
    t.fence = { start: rawIndex(x, innerStart), end: inner.s.length ? inner.m[inner.s.length - 1] + 1 : rawIndex(x, innerStart) };
    x = trimmed(inner);
  }
  t.post = x;
  const first = x.s.indexOf('{');
  const last = x.s.lastIndexOf('}');
  if (first === -1 || last === -1 || last <= first) {
    t.outcome = 'no-braces';
    return t;
  }
  t.body = sub(x, first, last + 1);
  const r = parseStages(t.body);
  if (r.stage) {
    t.outcome = 'ok';
    t.stage = r.stage;
    t.value = r.value;
  } else {
    t.outcome = 'parse-failed';
    t.last = r.last;
  }
  return t;
}

/** 只给测试对拍用：与 extractJsonObject 的返回值相同。 */
export function mirrorExtract(raw: string): unknown {
  const t = traceExtract(raw);
  return t.outcome === 'ok' ? t.value : null;
}

/** 只给测试对拍用：s 与 json.ts 的 escapeStrayQuotes 相同，m 是每个字符在 text 里的下标。 */
export function mirrorEscape(text: string): { s: string; m: Int32Array } {
  return escapeMapped(identity(text));
}

/* ============ 回复的结构 ============ */

export type Zone = '思考里' | 'JSON 前' | 'JSON 里' | 'JSON 后' | '正文里';
export type ObjectZone = Zone | '跨过截断处';

export interface SyntaxInfo {
  kind: SyntaxKind;
  /** 第几个字（码点，从 1 数） */
  at: number;
  path: string;
  inString: boolean;
  afterString: boolean;
  /** 出错处字符的类别 */
  char: string;
  /** 换行之类：哪种控制字符；反斜杠转义：反斜杠后面是什么 */
  detail?: string;
  tag?: { name: string; where: 'attr' | 'inside' | 'near' };
  shape: string;
}

export interface RootShape {
  type: string;
  keys: string[];
  hidden: number;
  summary?: 'ok' | 'missing' | 'empty' | 'not-string';
  summaryType?: string;
  summaryChars?: number;
  /** 根上没有 summary 时，在别处找到的写法，如「result.summary」「Summary」 */
  summaryAt?: string;
  floors?: { type: string; count: number; objects: number; missing: number[]; extra: number; repeated: number; empty: number };
}

export interface ReplyAnatomy {
  chars: number;
  lines: number;
  /** 回复不长时只有 whole；否则开头、结尾各一段 */
  whole?: string;
  head?: string;
  tail?: string;
  /**
   * cutAt：按它截断的最后一个闭合标签在第几个字；cutInJson：这个闭合标签落在一个完整的 JSON 对象里（被当成思考的结尾截坏了 JSON）；
   * inJson：有一对思考标签整个在提取的 JSON 范围里（宝书会把它整段去掉）
   */
  think: { open: number; close: number; names: string[]; startsUnclosed: boolean; cut: boolean; cutAt?: number; cutChars: number; cutInJson: boolean; inJson: boolean };
  zones: Array<{ zone: Zone; tags: TagSummary }>;
  fences: { count: number; used: boolean };
  extract: { outcome: ExtractOutcome; stage?: ParseStage; removedThink: number; body?: { from: number; to: number } };
  syntax?: SyntaxInfo;
  repaired?: SyntaxInfo;
  /** 范围缩小后就能解析：从后面的 { 开始（start）、到前面的 } 为止（end）、不读代码块（fence）。位置是第几个字 */
  narrower?: { side: 'start' | 'end' | 'fence'; from: number; to: number; summary: boolean };
  /** JSON 从第几个字开始，读到回复末尾还没写完：停在哪个键（path）、是不是停在字符串中间 */
  open?: { from: number; path: string; inString: boolean };
  /** 回复里含非空 summary 的完整 JSON 对象（严格语法）在哪里；「跨过截断处」：宝书截思考时用的闭合标签在这个对象里面 */
  complete: { withSummary: Array<{ from: number; to: number; zone: ObjectZone }>; capped: boolean };
  root?: RootShape;
  /** HTML 转义（&quot;、&lt; 等）各有几个；数字形式的合成一项「&#…;」 */
  entities: Array<{ name: string; count: number }>;
  /** 解析失败的那段 JSON 是被转义过的：引号写成了 &quot;（entity），或整个带反斜杠（{\"summary\":…，backslash） */
  escaped?: 'entity' | 'backslash';
  /** 去掉思考块后剩下的字数（与截断报错的判断相同） */
  visibleChars: number;
  /** 去掉闭合的思考块、截掉最后一个闭合标签及之前的内容后剩下的字数（宝书从这里找 JSON） */
  rest: number;
}

export interface AnatomyOptions {
  kind: 'floor' | 'lite';
  /** 合并摘要请求的楼层 */
  floors?: readonly number[];
}

const MAX_SEARCH = 200_000;

function typeName(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return '数组';
  switch (typeof v) {
    case 'object': return '对象';
    case 'string': return '字符串';
    case 'number': return '数字';
    case 'boolean': return '布尔值';
    default: return '其他';
  }
}

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function findSummaryElsewhere(root: Record<string, unknown>): string | undefined {
  for (const k of Object.keys(root)) {
    if (k === 'summary') continue;
    if (k.trim() === 'summary') return 'summary（键名前后有空格）';
    if (k.toLowerCase() === 'summary') return safeKeyName(k) ?? 'summary（大小写不同）';
    if (CHINESE_SUMMARY_KEYS.includes(k.trim())) return `中文键名「${k.trim()}」`;
  }
  // 包了一层或几层
  const queue: Array<{ v: unknown; path: Array<string | number> }> = Object.keys(root).map(k => ({ v: root[k], path: [k] }));
  while (queue.length) {
    const { v, path } = queue.shift()!;
    if (path.length > 3) continue;
    if (Array.isArray(v)) {
      v.slice(0, 5).forEach((item, i) => queue.push({ v: item, path: [...path, i] }));
      continue;
    }
    if (!record(v)) continue;
    if ('summary' in v) return formatPath([...path, 'summary']);
    for (const k of Object.keys(v).slice(0, 40)) queue.push({ v: v[k], path: [...path, k] });
  }
  return undefined;
}

function floorNumber(v: unknown): number {
  const label = typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim() : '';
  const m = label.match(/^(?:楼层)?\s*#?\s*(\d+)$/);
  return m ? Number(m[1]) : NaN;
}

function rootShape(value: unknown, opts: AnatomyOptions): RootShape {
  const shape: RootShape = { type: typeName(value), keys: [], hidden: 0 };
  if (!record(value)) return shape;
  const all = Object.keys(value);
  const safe = all.map(k => safeKeyName(k)).filter((k): k is string => !!k);
  shape.keys = safe.slice(0, 12);
  shape.hidden = all.length - shape.keys.length;
  if (opts.kind === 'floor') {
    const s = value.summary;
    if (typeof s === 'string') {
      shape.summary = s.trim() ? 'ok' : 'empty';
      shape.summaryChars = charCount(s.trim());
    } else if (s === undefined) {
      shape.summary = 'missing';
      shape.summaryAt = findSummaryElsewhere(value);
    } else {
      shape.summary = 'not-string';
      shape.summaryType = typeName(s);
    }
    return shape;
  }
  const floors = value.floors;
  if (!Array.isArray(floors)) {
    shape.floors = { type: floors === undefined ? '没有' : typeName(floors), count: 0, objects: 0, missing: [...(opts.floors ?? [])], extra: 0, repeated: 0, empty: 0 };
    return shape;
  }
  const want = new Set(opts.floors ?? []);
  const seen = new Set<number>();
  let objects = 0, extra = 0, repeated = 0, empty = 0;
  for (const item of floors) {
    if (!record(item)) { extra++; continue; }
    objects++;
    const f = floorNumber(item.floor);
    if (!want.has(f)) { extra++; continue; }
    if (seen.has(f)) { repeated++; continue; }
    seen.add(f);
    if (typeof item.summary !== 'string' || !item.summary.trim()) empty++;
  }
  shape.floors = { type: '数组', count: floors.length, objects, missing: [...want].filter(f => !seen.has(f)), extra, repeated, empty };
  return shape;
}

function tagContext(raw: string, tags: readonly TagHit[], at: number): SyntaxInfo['tag'] {
  const label = (t: TagHit) => t.name ?? (t.ascii ? '其他标签' : '中文等标签');
  const inside = tags.find(t => !t.comment && t.start <= at && at < t.end);
  if (inside) {
    const before = raw.slice(inside.start, at);
    const attr = /=\s*$/.test(before) || /=\s*(["'])[^"']*$/.test(before);
    return { name: label(inside), where: attr ? 'attr' : 'inside' };
  }
  // 「旁边」不算思考标签：JSON 前面正常结束思考的 </thinking> 挨得再近也与出错无关
  let best: TagHit | undefined;
  let dist = 31;
  for (const t of tags) {
    if (t.comment || isThinkName(t.name)) continue;
    const d = at < t.start ? t.start - at : at - t.end + 1;
    if (d < dist) { dist = d; best = t; }
  }
  return best ? { name: label(best), where: 'near' } : undefined;
}

function syntaxInfo(raw: string, tags: readonly TagHit[], x: Mapped, error: ScanError): SyntaxInfo {
  const at = rawIndex(x, error.at);
  const ch = at < raw.length ? raw[at] : undefined;
  const info: SyntaxInfo = {
    kind: error.kind,
    at: charPos(raw, at),
    path: formatPath(error.path),
    inString: error.inString,
    afterString: error.afterString,
    char: charClass(ch),
    shape: shapeOf(raw, at - 24, at + 24, at),
  };
  if (error.kind === 'control-char') info.detail = charClass(ch);
  if (error.kind === 'bad-escape') info.detail = charClass(raw[at + 1]);
  const tag = tagContext(raw, tags, at);
  if (tag) info.tag = tag;
  return info;
}

/**
 * 范围小一点就能解析吗：不读代码块、开头往后挪到下一个 {、结尾往前挪到上一个 }（各试至多 24 处，很长的回复少试几处）。
 * 几种都能解析时取里面有 summary 的那个。返回的 from、to 是原回复里的 UTF-16 下标 [from, to)。
 */
function narrowerParse(t: Trace): ReplyAnatomy['narrower'] {
  const summaryOf = (v: unknown) => record(v) && typeof v.summary === 'string' && !!v.summary.trim();
  const found: Array<NonNullable<ReplyAnatomy['narrower']>> = [];
  if (t.fence && t.preFence) {
    const p = t.preFence;
    const f = p.s.indexOf('{');
    const l = p.s.lastIndexOf('}');
    if (f >= 0 && l > f) {
      const r = parseStages(sub(p, f, l + 1));
      if (r.stage) found.push({ side: 'fence', from: p.m[f], to: p.m[l] + 1, summary: summaryOf(r.value) });
    }
  }
  const x = t.post;
  if (x && t.outcome === 'parse-failed') {
    const first = x.s.indexOf('{');
    const last = x.s.lastIndexOf('}');
    const limit = last - first > 50_000 ? 6 : 24;
    let tries = 0;
    for (let p = x.s.indexOf('{', first + 1); p !== -1 && p < last && tries < limit; p = x.s.indexOf('{', p + 1), tries++) {
      const r = parseStages(sub(x, p, last + 1));
      if (r.stage) { found.push({ side: 'start', from: x.m[p], to: x.m[last] + 1, summary: summaryOf(r.value) }); break; }
    }
    tries = 0;
    for (let q = x.s.lastIndexOf('}', last - 1); q > first && tries < limit; q = x.s.lastIndexOf('}', q - 1), tries++) {
      const r = parseStages(sub(x, first, q + 1));
      if (r.stage) { found.push({ side: 'end', from: x.m[first], to: x.m[q] + 1, summary: summaryOf(r.value) }); break; }
    }
  }
  return found.find(f => f.summary) ?? found[0];
}

/** 提取范围里第一个 { 开始的 JSON 读到末尾还没写完（缺结尾或停在字符串中间）时，停在哪里。 */
function openJson(raw: string, t: Trace): ReplyAnatomy['open'] {
  const x = t.post;
  if (!x || (t.outcome !== 'no-braces' && t.outcome !== 'parse-failed')) return undefined;
  const p = x.s.indexOf('{');
  if (p < 0) return undefined;
  const r = scanJson(x.s, p, false);
  if (r.ok || (r.error.kind !== 'unexpected-end' && r.error.kind !== 'unterminated-string')) return undefined;
  return { from: charPos(raw, x.m[p]), path: formatPath(r.error.path), inString: r.error.inString };
}

/** HTML 转义按名字计数（只认这几个名字，数字形式的合成一项）。 */
function entityCounts(raw: string): ReplyAnatomy['entities'] {
  const counts = new Map<string, number>();
  for (const m of raw.matchAll(/&(quot|lt|gt|amp|apos|nbsp|#\d{1,7}|#x[0-9a-f]{1,6});/gi)) {
    const n = m[1].toLowerCase();
    const name = n.startsWith('#') ? '&#…;' : `&${n};`;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);
}

/** 回复里（不管在哪）按严格语法完整、根上有非空 summary 的 JSON 对象。cutAt：截断用的闭合标签的下标，对象跨过它时单独标出。 */
function completeObjects(raw: string, zoneOf: (i: number) => Zone, cutAt?: number): ReplyAnatomy['complete'] {
  const found: Array<{ start: number; end: number; summary: boolean }> = [];
  let scanned = 0;
  let starts = 0;
  let capped = false;
  for (let p = raw.indexOf('{'); p !== -1; p = raw.indexOf('{', p + 1)) {
    if (found.length >= 8 || starts >= 400 || scanned > 3_000_000) { capped = true; break; }
    if (found.some(o => p > o.start && p < o.end)) continue;
    starts++;
    const r = scanJson(raw, p, false);
    scanned += (r.ok ? r.end : r.error.at) - p + 1;
    if (!r.ok) continue;
    let value: unknown;
    try { value = JSON.parse(raw.slice(p, r.end)); } catch { continue; }
    if (!record(value)) continue;
    found.push({ start: p, end: r.end, summary: typeof value.summary === 'string' && !!value.summary.trim() });
  }
  return {
    withSummary: found.filter(o => o.summary).map(o => ({
      from: charPos(raw, o.start),
      to: charPos(raw, o.end) - 1,
      zone: cutAt !== undefined && o.start < cutAt && cutAt < o.end ? '跨过截断处' as const : zoneOf(o.start),
    })),
    capped,
  };
}

/** 分析一条回复（或截断时收到的半截）。不返回原文，只有结构。 */
export function analyzeReply(raw: string, opts: AnatomyOptions): ReplyAnatomy {
  const chars = charCount(raw);
  const t = traceExtract(raw);
  const tags = findTags(raw);
  const thinkOpen = [...raw.matchAll(/<think(?:ing)?\b[^>]*>/gi)];
  const thinkClose = [...raw.matchAll(/<\/think(?:ing)?>/gi)];
  const names = [...new Set([...thinkOpen, ...thinkClose].map(m => (/thinking/i.test(m[0].slice(0, 11)) ? 'thinking' : 'think')))];
  const body = t.body ? { start: t.body.m[0], end: t.body.m[t.body.s.length - 1] + 1 } : undefined;

  const inThink = (i: number): boolean =>
    t.thinkBlocks.some(([a, b]) => i >= a && i < b)
    || (t.unclosedAt !== undefined && i >= t.unclosedAt)
    || (t.keptFrom !== undefined && i < t.keptFrom);
  const zoneOf = (i: number): Zone => {
    if (inThink(i)) return '思考里';
    if (!body) return '正文里';
    if (i < body.start) return 'JSON 前';
    if (i < body.end) return 'JSON 里';
    return 'JSON 后';
  };
  const order: Zone[] = body ? ['思考里', 'JSON 前', 'JSON 里', 'JSON 后'] : ['思考里', '正文里'];
  const byZone = new Map<Zone, TagHit[]>(order.map(z => [z, []]));
  for (const tag of tags) {
    if (isThinkName(tag.name)) continue;
    byZone.get(zoneOf(tag.start))?.push(tag);
  }

  const fenceCount = Math.floor(((t.preFence ?? identity(raw)).s.match(/```/g)?.length ?? 0) / 2);
  const anatomy: ReplyAnatomy = {
    chars,
    lines: raw ? raw.split('\n').length : 0,
    think: {
      open: thinkOpen.length,
      close: thinkClose.length,
      names,
      startsUnclosed: t.outcome === 'unclosed-think',
      cut: t.cutAt !== undefined,
      ...(t.cutAt !== undefined ? { cutAt: charPos(raw, t.cutAt) } : {}),
      cutChars: t.keptFrom !== undefined ? charPos(raw, t.keptFrom) - 1 : 0,
      cutInJson: false,
      inJson: !!body && t.thinkBlocks.some(([a, b]) => a >= body.start && b <= body.end),
    },
    zones: order.map(zone => ({ zone, tags: summarizeTags(byZone.get(zone)!) })),
    fences: { count: fenceCount, used: !!t.fence },
    extract: { outcome: t.outcome, stage: t.stage, removedThink: t.thinkBlocks.length },
    complete: { withSummary: [], capped: false },
    entities: entityCounts(raw),
    visibleChars: charCount(raw.replace(/<think(?:ing)?\b[\s\S]*?(?:<\/think(?:ing)?>|$)/gi, '').trim()),
    rest: t.preFence ? charCount(t.preFence.s) : 0,
  };
  if (chars <= 80) anatomy.whole = shapeOf(raw, 0, raw.length);
  else {
    anatomy.head = shapeOf(raw, 0, 40);
    anatomy.tail = shapeOf(raw, raw.length - 40, raw.length);
  }
  if (body) anatomy.extract.body = { from: charPos(raw, body.start), to: charPos(raw, body.end) - 1 };

  if (t.outcome === 'parse-failed' && t.body) {
    if (/&(?:quot|#34|#x22);/i.test(t.body.s)) anatomy.escaped = 'entity';
    else if (/^\{\s*\\"/.test(t.body.s)) anatomy.escaped = 'backslash';
    const direct = scanJson(t.body.s);
    if (!direct.ok) anatomy.syntax = syntaxInfo(raw, tags, t.body, direct.error);
    if (t.last) {
      const final = scanJson(t.last.s);
      if (!final.ok) {
        const info = syntaxInfo(raw, tags, t.last, final.error);
        if (!anatomy.syntax || info.at !== anatomy.syntax.at || info.kind !== anatomy.syntax.kind) anatomy.repaired = info;
      }
    }
  }
  const searchable = raw.length <= MAX_SEARCH;
  if (searchable && (t.outcome === 'parse-failed' || (t.outcome === 'no-braces' && t.fence))) {
    const n = narrowerParse(t);
    if (n) anatomy.narrower = { ...n, from: charPos(raw, n.from), to: charPos(raw, n.to) - 1 };
  }
  const open = openJson(raw, t);
  if (open) anatomy.open = open;
  if (t.outcome === 'ok') anatomy.root = rootShape(t.value, opts);
  const summaryMissing = anatomy.root && opts.kind === 'floor' && anatomy.root.summary !== 'ok';
  if (searchable && (t.outcome === 'unclosed-think' || t.outcome === 'no-braces' || t.outcome === 'parse-failed' || summaryMissing)) {
    anatomy.complete = completeObjects(raw, zoneOf, t.cutAt);
    // 截断用的 </thinking> 落在一个完整 JSON 对象里：标签是 JSON 内容的一部分，被当成了思考的结尾
    anatomy.think.cutInJson = anatomy.complete.withSummary.some(o => o.zone === '跨过截断处');
  }
  return anatomy;
}

/* ============ 原文和其他输入的结构 ============ */

export interface TextShape {
  chars: number;
  tags: TagSummary;
  timeTags: boolean;
  braces: number;
  quotes: number;
  backslashes: number;
  fences: number;
}

export function textShape(text: string): TextShape {
  const hits = findTags(text);
  return {
    chars: charCount(text),
    tags: summarizeTags(hits.filter(h => !isTimeTag(h.name))),
    timeTags: hits.some(h => h.name === 'bbs_start') && hits.some(h => h.name === 'bbs_end'),
    braces: text.match(/[{}]/g)?.length ?? 0,
    quotes: text.match(/"/g)?.length ?? 0,
    backslashes: text.match(/\\/g)?.length ?? 0,
    fences: Math.floor((text.match(/```/g)?.length ?? 0) / 2),
  };
}

/** 清洗时去掉了哪些标签：before 比 after 多出来的部分。 */
export function removedTags(before: TagSummary, after: TagSummary): TagSummary {
  const left = new Map(after.names.map(n => [n.name, n.count]));
  return {
    names: before.names.map(n => ({ name: n.name, count: n.count - (left.get(n.name) ?? 0) })).filter(n => n.count > 0),
    nonAscii: Math.max(0, before.nonAscii - after.nonAscii),
    hidden: Math.max(0, before.hidden - after.hidden),
    comments: Math.max(0, before.comments - after.comments),
  };
}

/* ============ 校验没通过的是哪条规则 ============ */

const GROUP_KEYS = ['items', 'scenes', 'npcs', 'plans', 'lifeDetails', 'secrets'];

/**
 * 摘要校验报错对应的规则名。报错原文里可能夹着模型写的内容（名字、条目），这里只按开头的固定措辞对应到固定的说法，
 * 只带出楼层号和字数这类数字。认不出的写「其他校验规则」。
 */
export function validationLabel(message: string): string {
  const m = message
    .replace(/^楼层 #\d+ 摘要未保存（该楼已有记录保持不变）。/, '')
    .replace(/^楼层 #\d+(?:–#\d+)? 合并摘要未保存（这些楼层仍待摘要）。/, '');
  const implausible = (text: string) => {
    if (text.includes('拒答或对输出要求的复述')) return 'summary 像拒答或在复述输出要求';
    if (text.includes('格式示意里的占位文字')) return 'summary 是格式示意里的占位文字';
    const short = text.match(/只有 (\d+) 字，而(?:这一楼原文|输入)有 (\d+) 字/);
    if (short) return `summary 太短（${short[1]} 字，原文 ${short[2]} 字）`;
    return 'summary 不像这一楼的摘要';
  };
  if (m.startsWith('摘要结果必须是根对象')) return '根对象缺少非空的 summary';
  if (m.startsWith('summary 不是这一楼的摘要（')) return implausible(m);
  if (m.startsWith('状态更新必须与 summary 并列')) return '状态更新包进了 delta 或 updates';
  if (m.startsWith('npcs.rename 缺少本楼之前的名册')) return 'npcs.rename 缺少名册';
  if (m.startsWith('npcs.rename')) {
    if (m.includes('.evidence 缺失')) return 'npcs.rename 缺少正文原句';
    if (m.includes('.evidence 中没有新名字')) return 'npcs.rename 原句里没有新名字';
    if (m.includes('.evidence 与本楼正文不匹配')) return 'npcs.rename 原句与正文对不上';
    if (m.includes('不在本楼之前的名册中')) return 'npcs.rename 原名不在名册里';
    if (m.includes('已在名册中')) return 'npcs.rename 改成了名册里已有的名字';
    if (m.includes('重复改名同一角色')) return 'npcs.rename 同一角色改了不止一次';
    if (m.includes('不能是主角的名字')) return 'npcs.rename 改成了主角的名字';
    return 'npcs.rename 格式不对';
  }
  if (/^npcs\.\w+\[\d+\] 仍使用改名前的名字/.test(m)) return 'npcs 仍在用改名前的名字';
  if (/^npcs\.add\[\d+\] 新建了刚改名的角色/.test(m)) return 'npcs.add 新建了刚改名的角色';
  if (m.startsWith('items.add.qty')) return 'items.add 的数量不明确';
  if (m.startsWith('lifeDetails.add 每条都必须写明所属人物')) return 'lifeDetails.add 缺少 subject';
  if (m.startsWith('knowledge 必须是')) return 'knowledge 不是包含操作数组的对象';
  if (/^knowledge\.[\s\S]*? 不是合法操作数组/.test(m)) return 'knowledge 的操作名或值不对';
  if (m.startsWith('了解清单含无效条目')) return 'knowledge 含无效条目';
  for (const key of GROUP_KEYS) {
    if (m.startsWith(`${key} 必须是包含操作数组的对象`)) return `${key} 不是包含操作数组的对象`;
    if (m.startsWith(`${key}.`) && m.includes(' 不是合法操作数组')) return `${key} 的操作名或值不对`;
  }
  if (m.startsWith('状态更新含无效条目')) return '状态更新含无效条目（编号不存在、缺名字或字段类型不对）';
  if (m.startsWith('同一计划每楼只能 update 一次')) return 'plans 同一条更新了不止一次或同时了结';
  if (m.startsWith('结果必须是一个 JSON 对象，根键 floors')) return '没有含 floors 的 JSON 对象';
  if (m.startsWith('结果的根键 floors 必须是数组')) return 'floors 不是数组';
  if (m.startsWith('floors 中的每一项都必须是对象')) return 'floors 里有不是对象的条目';
  if (m.startsWith('floors 中出现了材料以外的楼层')) return 'floors 里有材料以外的楼层号';
  if (/^楼层 #\d+ 写了不止一条/.test(m)) return 'floors 同一层写了不止一条';
  if (/^楼层 #\d+ 的 summary 为空/.test(m)) return 'floors 里有空的 summary';
  if (/^楼层 #\d+ 的 summary 不是这一楼的摘要（/.test(m)) return `floors 里的 ${implausible(m)}`;
  if (m.startsWith('漏掉了楼层')) return m.includes('整体错位') ? 'floors 的楼层号可能整体错位' : 'floors 漏写了楼层';
  return '其他校验规则';
}
