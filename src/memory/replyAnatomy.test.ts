import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { escapeStrayQuotes, extractJsonObject } from './json';
import {
  analyzeReply, charClass, charCount, charPos, findTags, formatPath, formatTags, mirrorEscape, mirrorExtract, removedTags,
  safeKeyName, safeTagName, scanJson, shapeOf, summarizeTags, tagTotal, textShape, validationLabel,
} from './replyAnatomy';

// 摘要失败诊断里的回复结构分析：与 extractJsonObject、JSON.parse 对拍，各种结构各看一遍，形状里不漏原文。

/** 固定种子的伪随机数（mulberry32），每次跑的用例一样。 */
function rng(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T>(r: () => number, list: readonly T[]): T => list[Math.floor(r() * list.length)];
const glue = (r: () => number, parts: readonly string[], max: number) => Array.from({ length: 1 + Math.floor(r() * max) }, () => pick(r, parts)).join('');

const validJson = (s: string) => { try { JSON.parse(s); return true; } catch { return false; } };

/** 随机的合法 JSON 值（再随机改坏一处，得到「差一点就对」的输入）。 */
function randomValue(r: () => number, depth = 0): unknown {
  const roll = r();
  if (depth > 3 || roll < 0.3) return pick(r, ['林舟', 'a "q" b', '\\', '', '<br>', 'x\ny', 1, -0.5, 2e10, true, false, null]);
  if (roll < 0.65) return Array.from({ length: Math.floor(r() * 4) }, () => randomValue(r, depth + 1));
  const o: Record<string, unknown> = {};
  for (let i = Math.floor(r() * 4); i > 0; i--) o[pick(r, ['summary', 'npcs', 'add', '名字', 'a b', ''])] = randomValue(r, depth + 1);
  return o;
}
function mutate(r: () => number, s: string): string {
  const i = Math.floor(r() * (s.length + 1));
  const piece = pick(r, ['"', ',', '}', ']', '{', ':', '\\', '\n', '“', "'", '<br>', ' ', 'x', '0', '/', '']);
  switch (Math.floor(r() * 3)) {
    case 0: return s.slice(0, i) + piece + s.slice(i);
    case 1: return s.slice(0, i) + s.slice(i + 1);
    default: return s.slice(0, i) + piece + s.slice(i + 1);
  }
}

/** needle 第 nth 次出现处是第几个字（从 1 数）。 */
function at(raw: string, needle: string, nth = 0): number {
  let i = -1;
  for (let k = 0; k <= nth; k++) i = raw.indexOf(needle, i + 1);
  if (i < 0) throw new Error(`没找到 ${needle}`);
  return charPos(raw, i);
}
const lastAt = (raw: string, needle: string) => charPos(raw, raw.lastIndexOf(needle));
const floor = (raw: string) => analyzeReply(raw, { kind: 'floor' });

describe('位置、类别和名字', () => {
  it('第几个字按码点数，表情等两个 UTF-16 单元的字算一个', () => {
    const text = '😀甲{"a"}';
    expect(charCount(text)).toBe(7);
    expect(charPos(text, 0)).toBe(1);
    expect(charPos(text, 2)).toBe(2);
    expect(charPos(text, text.indexOf('{'))).toBe(3);
    expect(charPos(text, text.length)).toBe(8);
    expect(charPos(text, 999)).toBe(8);
    expect(charPos(text, -5)).toBe(1);
  });

  it('字符类别不带字符本身', () => {
    const table: Array<[string | undefined, string]> = [
      ['"', '英文双引号'], ["'", '英文单引号'], ['“', '中文引号'], ['<', '尖括号'], ['{', '花括号'], [']', '方括号'], [',', '英文逗号'],
      [':', '英文冒号'], ['\\', '反斜杠'], ['\n', '换行'], ['\t', '制表符'], ['\u0001', '控制字符'], [' ', '空格'], ['7', '数字'],
      ['q', '英文字母'], ['林', '汉字'], ['あ', '汉字'], ['　', '空白'], ['，', '中文标点'], ['é', '其他文字'], ['@', '其他符号'],
      [undefined, '结尾'], ['', '结尾'],
    ];
    for (const [ch, name] of table) expect(charClass(ch), JSON.stringify(ch)).toBe(name);
  });

  it('标签名和键名：只认短的 ASCII 标识符，像密钥、长串数字或随机字符的不显示', () => {
    expect(safeTagName('Details')).toBe('details');
    expect(safeTagName('bbs_start')).toBe('bbs_start');
    expect(safeTagName('svg:path')).toBe('svg:path');
    for (const name of ['状态栏', 'x'.repeat(33), 'sk-abc', 'a1234567', 'Ab'.repeat(13), '1a', '']) expect(safeTagName(name), name).toBeNull();
    expect(safeKeyName('timeStart')).toBe('timeStart');
    expect(safeKeyName('_x1')).toBe('_x1');
    for (const name of ['名字', 'a b', 'a-b', 'sk_live', 'k'.repeat(33), 'id123456', '']) expect(safeKeyName(name), name).toBeNull();
    expect(formatPath(['npcs', 'add', 0, 'desc'])).toBe('npcs.add[0].desc');
    expect(formatPath(['名字', 0, 'sk_x'])).toBe('?[0].?');
    expect(formatPath(Array.from({ length: 10 }, () => 'a'))).toBe('a.a.a.a.a.a.a.a…');
  });

  it('标签：认得成对的、自闭合的、带属性的、中文名字的和注释；「a < b」「<3」不算', () => {
    const text = '<details><summary>标题</summary><span style="color:red">好</span><br/><状态栏>1</状态栏><!-- 注 -->a < b <3 << 2';
    const hits = findTags(text);
    expect(hits.map(h => h.name ?? (h.comment ? '注释' : h.ascii ? '?' : '中文'))).toEqual(['details', 'summary', 'summary', 'span', 'span', 'br', '中文', '中文', '注释']);
    expect(hits.find(h => h.name === 'span' && !h.close)?.attrs).toBe(true);
    const sum = summarizeTags(hits);
    expect(sum).toEqual({ names: [{ name: 'br', count: 1 }, { name: 'details', count: 1 }, { name: 'span', count: 1 }, { name: 'summary', count: 1 }], nonAscii: 1, hidden: 0, comments: 1 });
    expect(tagTotal(sum)).toBe(6);
    expect(formatTags(sum)).toBe('br×1、details×1、span×1、summary×1、中文等标签×1、注释×1');
    expect(formatTags(summarizeTags([]))).toBe('无');
    const many = summarizeTags(findTags(Array.from({ length: 10 }, (_, i) => `<t${String.fromCharCode(97 + i)}>`).join('')));
    expect(formatTags(many, 3)).toBe('ta×1、tb×1、tc×1、另 7 种');
    expect(summarizeTags(findTags('<SK-LIVE-x><' + 'a'.repeat(40) + '>')).hidden).toBe(2);
  });

  it('原文的结构：标签、时间标签单独说、花括号和引号计数；清洗去掉了哪些标签', () => {
    const raw = '<bbs_start>1</bbs_start><details><summary>状态</summary>正文 {"a":"b"} \\ ```x``` </details><bbs_end>2</bbs_end>';
    const s = textShape(raw);
    expect(s).toMatchObject({ chars: charCount(raw), timeTags: true, braces: 2, quotes: 4, backslashes: 1, fences: 1 });
    expect(formatTags(s.tags)).toBe('details×1、summary×1');
    expect(textShape('<bbs_start>1</bbs_start>正文').timeTags).toBe(false);
    const after = textShape('正文 {"a":"b"}');
    expect(formatTags(removedTags(s.tags, after.tags))).toBe('details×1、summary×1');
    expect(tagTotal(removedTags(after.tags, s.tags))).toBe(0);
  });
});

describe('形状：只留结构，不漏原文', () => {
  it('汉字、英文、数字都换成占位符；标点、换行、标签结构和安全的名字照留', () => {
    expect(shapeOf('林舟说：Hello 2024!\n\t好', 0, 99)).toBe('字字字：aaaaa 0000!⏎⇥字');
    expect(shapeOf('<span style="color:red">甲</span>', 0, 99)).toBe('<span style="aaaaa:aaa">字</span>');
    expect(shapeOf('<状态栏 a="1">', 0, 99)).toBe('<字字字 a="0">');
    expect(shapeOf('<SECRETNAME' + 'X'.repeat(30) + '>', 0, 99)).toBe('<' + 'a'.repeat(40) + '>');
    expect(shapeOf('{"summary":"甲","林舟":"乙","sk_live":1}', 0, 99)).toBe('{"summary":"字","字字":"字","aa_aaaa":0}');
    expect(shapeOf('<!-- 林舟 -->', 0, 99)).toBe('<!-- 字字 -->');
    expect(shapeOf('a\r\nb', 0, 99)).toBe('a⏎a');
  });

  it('截一段时两头加省略号，标出的位置前插 ▲；不把代理对切成两半', () => {
    const text = '😀'.repeat(5) + '{"summary":"甲"}';
    // 从第二个表情的后半个单元开始截：往前挪到整个表情
    expect(shapeOf(text, 3, 11)).toBe('…····{…');
    expect(shapeOf('{"summary":"x"}', 0, 15, 15)).toBe('{"summary":"a"}▲');
  });

  it('切口落在标签、键名、转义中间时补全，不让名字只剩半截', () => {
    const text = '😀'.repeat(5) + '{"summary":"甲"}';
    expect(shapeOf(text, 3, 12)).toBe('…····{"summary"…');
    expect(shapeOf(text, 10, 14, 11)).toBe('…{▲"summary"…');
    const html = '林舟</thinking>\n{"summary":"<details>\n<summary>状态栏</summary>\n</details>林舟。"}';
    // 开头切在 </thinking> 中间、结尾切在 </summary> 中间
    expect(shapeOf(html, 5, html.indexOf('</summary>') + 3)).toBe('…</thinking>⏎{"summary":"<details>⏎<summary>字字字</summary>…');
    expect(shapeOf('甲&quot;乙&quot;&#26519;', 0, 3)).toBe('字&quot;…');
    expect(shapeOf('甲&quot;乙&quot;&#26519;', 0, 99)).toBe('字&quot;字&quot;&#00000;');
    // 补全有上限：很长的标签不为了补全多带进来
    const long = '甲'.repeat(10) + '<span title="' + 'x'.repeat(60) + '">乙</span>';
    expect(shapeOf(long, 0, 12)).toBe('字字字字字字字字字字<s…');
  });

  it('短的英文键名照留（定位要用），中文的、像密钥的、太长的不留', () => {
    expect(shapeOf('{"linzhou":1,"林舟":2,"sk_x":3,"' + 'k'.repeat(33) + '":4}', 0, 99)).toBe('{"linzhou":0,"字字":0,"aa_a":0,"' + 'a'.repeat(33) + '":0}');
  });

  it('随机文字里没有汉字（除了「字」）、英文字母（除了 a）和数字（除了 0）', () => {
    const r = rng(7);
    // 不放冒号：拼不出 "键": 的写法（短英文键名按设计会照留）
    const pool = ['林', '舟', '雨', 'Hello', 'SECRET', '12345', '６', 'ｑ', 'é', 'Ж', 'あ', '한', '，', '。', '"', '\\', ' ', '\n', '😀', '​', '\u0007', '{', '}'];
    for (let n = 0; n < 300; n++) {
      const text = glue(r, pool, 40);
      const shape = shapeOf(text, 0, text.length);
      expect(shape.replace(/字/g, ''), text).not.toMatch(/[㐀-鿿가-힯぀-ヿ]/);
      expect(shape.replace(/a/g, ''), text).not.toMatch(/[A-Za-zＡ-Ｚａ-ｚéЖ]/);
      expect(shape.replace(/0/g, ''), text).not.toMatch(/[0-9０-９]/);
      expect(shape).not.toMatch(/[\u0000-\u0009\u000b-\u001f]/);
    }
  });

  it('截一段（含补全名字）不会比整段的形状多露东西：截出来的总是整段形状的一部分', () => {
    const r = rng(11);
    const pool = ['林', '舟', 'Hello', 'SECRET', '12345', '<b>', '</b>', '<span style="color:red">', '</span>', '<状态>', '<linzhou_x>',
      '"summary":', '"林舟":', '"sk_live":', '&quot;', '&#26519;', '{', '}', '"', ':', ',', '\n', '\r\n', '😀', ' ', '<!-- 注 -->', '<', '>'];
    for (let n = 0; n < 400; n++) {
      const text = glue(r, pool, 30);
      const whole = shapeOf(text, 0, text.length);
      for (let k = 0; k < 6; k++) {
        const from = Math.floor(r() * text.length);
        const to = from + Math.floor(r() * 40);
        const body = shapeOf(text, from, to).replace(/^…/, '').replace(/…$/, '');
        expect(whole, JSON.stringify([text, from, to])).toContain(body);
      }
    }
  });
});

describe('严格的 JSON 检查和 JSON.parse 一致', () => {
  const corpus = [
    '{}', '[]', '{"a":1}', '{"a":[1,2,{"b":null}]}', '"x"', '0', '-0', '1.5e+10', 'true', ' {"a" : "b" } ', '{"a":"\\u00e9\\n\\/"}', '[[[[]]]]', '{"":""}',
    '', ' ', '{', '}', '{"a"}', '{"a":}', '{"a":1,}', '[1,]', '{a:1}', "{'a':1}", '{"a":01}', '{"a":1.}', '{"a":.5}', '{"a":+1}', '{"a":"\n"}',
    '{"a":"\\x"}', '{"a":"\\u12"}', '{"a":"\\u12', '{"a":NaN}', '{"a":True}', '{"a":1}{"b":2}', '{"a":1} x', '{"a":"b" "c":1}', '{"a":1 "b":2}',
    '{"a"::1}', '{"a":[1 2]}', '{"a":<br>}', '{"a":"x"<br>}', '/*c*/{}', '{"a":1}//c', '{“a”:1}', 'tru', 'nul', 'falsey', '-', '1e', '1e+', '"\\',
    '"abc', '{"a":"\\"}', '{"a":1]', '[1}', ' {}', '﻿{}', '{"a":"x" /* c */}', '{"a":-}', '{"a":-01}', '{"a":1e5.5}',
  ];

  it('固定的一批', () => {
    for (const s of corpus) expect(scanJson(s).ok, JSON.stringify(s)).toBe(validJson(s));
  });

  it('随机拼接和随机改坏一处', () => {
    const r = rng(42);
    const tokens = ['{', '}', '[', ']', ',', ':', '"', '\\', 'a', '1', '-', '.', 'e', ' ', '\n', 'true', 'null', '"k"', '"v"', '\\"', '\\u0041', '\\u00', '<br>', '“', "'", '/', '*', 'NaN', '0', '+'];
    for (let n = 0; n < 3000; n++) {
      const s = n % 2 ? glue(r, tokens, 14) : mutate(r, JSON.stringify(randomValue(r)));
      const result = scanJson(s);
      expect(result.ok, JSON.stringify(s)).toBe(validJson(s));
      if (!result.ok) expect(result.error.at).toBeLessThanOrEqual(s.length);
    }
  });

  it('只读一个值时给出它结束的位置', () => {
    const r = rng(3);
    for (let n = 0; n < 300; n++) {
      const value = JSON.stringify(randomValue(r));
      const s = `前文${value} 后面还有}`;
      const result = scanJson(s, 2, false);
      expect(result.ok).toBe(true);
      if (result.ok) expect(s.slice(2, result.end)).toBe(value);
    }
  });

  it('出错的种类和位置', () => {
    const cases: Array<[string, string, string, number]> = [
      ['{"summary":"甲\n乙"}', 'control-char', 'summary', 14],
      ['{"summary":"a\\qb"}', 'bad-escape', 'summary', 14],
      ['{"summary":"他说"好", 然后"}', 'unescaped-quote', 'summary', 15],
      ['{"summary":"x', 'unterminated-string', 'summary', 12],
      ['{“summary”:"x"}', 'smart-quote', '', 2],
      ["{'summary':'x'}", 'single-quote', '', 2],
      ['{summary:"x"}', 'unquoted-key', '', 2],
      ['{"summary":"x" // c\n}', 'comment', 'summary', 16],
      ['{"a":[1,],"summary":"x"}', 'trailing-comma', 'a[0]', 8],
      ['{"summary":"x","a":1,}', 'trailing-comma', '', 21],
      ['{"summary":"x" "a":1}', 'missing-comma', 'summary', 16],
      ['{"summary" "x"}', 'missing-colon', 'summary', 12],
      ['{"summary":"x",<br>"t":1}', 'tag-in-structure', '', 16],
      ['{"summary":"x","ok":True}', 'bad-literal', 'ok', 21],
      ['{"summary":"x","n":01}', 'bad-number', 'n', 20],
      ['{"summary":"x"', 'unexpected-end', 'summary', 15],
      ['{"summary":"x"}{"b":1}', 'multiple-roots', '', 16],
      ['{"summary":"x"}\n补充', 'trailing-content', '', 17],
      ['{"summary":"x",@}', 'unexpected-char', '', 16],
    ];
    for (const [s, kind, path, pos] of cases) {
      const result = scanJson(s);
      expect(result.ok, s).toBe(false);
      if (result.ok) continue;
      expect([result.error.kind, formatPath(result.error.path), charPos(s, result.error.at)], s).toEqual([kind, path, pos]);
    }
  });
});

describe('提取过程与 extractJsonObject 一致', () => {
  const corpus = [
    '', '   ', '{"summary":"x"}', '<think>想</think>{"summary":"x"}', '<THINKING a="1">想</Thinking>\n{"summary":"x"}', '<thinking>没闭合 {"summary":"x"}',
    '想。</thinking>{"summary":"x"}', '想</think>甲</thinking>{"summary":"x"}', '{"summary":"甲</thinking>乙"}', '```json\n{"summary":"x"}\n```',
    '```\n{"a":1}\n```\n```json\n{"summary":"x"}\n```', '前言 {"summary":"x"} 后记', '{"summary":"x",}', '{“summary”:“x”}', '{"summary":"他说"好"呀"}',
    '{"summary":"他说"好", 然后"}', '{"summary":"甲\n乙"}', 'İ</think>{"summary":"x"}', 'İİ</THINK>{"summary":"x"}', '{&quot;summary&quot;:1}',
    '"{\\"summary\\":\\"x\\"}"', '}{', '{"a":1}{"b":2}', '<think>{"summary":"思考里"}</think>', ' {"summary":"x"} ',
  ];

  it('固定的一批', () => {
    for (const s of corpus) expect(mirrorExtract(s), JSON.stringify(s)).toEqual(extractJsonObject(s));
  });

  it('随机拼接', () => {
    const r = rng(2026);
    const parts = ['<think>', '</think>', '<thinking>', '</thinking>', '<THINK x="1">', '</Thinking>', '```json\n', '```', '\n', ' ', '{', '}', '"summary"', ':',
      '"文字"', ',', '"', '“', '”', '‘', '’', '[', ']', '\\', '\\"', 'He said "hi"', '说', 'İ', ' ', ' ', '<br>', '1', 'null', '"a":"b"', ',}', ', ]'];
    for (let n = 0; n < 4000; n++) {
      const s = glue(r, parts, 18);
      expect(mirrorExtract(s), JSON.stringify(s)).toEqual(extractJsonObject(s));
    }
  });

  it('补转义：结果与 escapeStrayQuotes 相同，每个字符都对得回原位置', () => {
    const r = rng(11);
    const parts = ['"', '\\', 'a', ' ', ':', ',', '}', ']', '{', '\n', '\\"', '字', '😀'];
    for (let n = 0; n < 3000; n++) {
      const s = glue(r, parts, 20);
      const { s: out, m } = mirrorEscape(s);
      expect(out, JSON.stringify(s)).toBe(escapeStrayQuotes(s));
      expect(m.length).toBe(out.length);
      for (let i = 0; i < out.length; i++) {
        const src = s[m[i]];
        if (out[i] === src) continue;
        // 补上的反斜杠对到它后面那个引号
        expect([out[i], src, out[i + 1], m[i + 1]], JSON.stringify(s)).toEqual(['\\', '"', '"', m[i]]);
      }
    }
  });
});

describe('回复的结构', () => {
  it('空回复', () => {
    expect(floor('')).toMatchObject({ chars: 0, lines: 0, extract: { outcome: 'empty' }, whole: '' });
    expect(floor('  \n ')).toMatchObject({ chars: 4, extract: { outcome: 'empty' } });
  });

  it('开头的 <thinking> 没闭合：宝书不往下找；后面的完整 JSON 记作在思考里', () => {
    const raw = '<thinking>\n草稿\n{"summary":"林舟。"}';
    const a = floor(raw);
    expect(a.think).toMatchObject({ open: 1, close: 0, names: ['thinking'], startsUnclosed: true, cut: false });
    expect(a.extract.outcome).toBe('unclosed-think');
    expect(a.complete.withSummary).toEqual([{ from: at(raw, '{'), to: charCount(raw), zone: '思考里' }]);
  });

  it('JSON 只写在思考里，思考后面什么都没有', () => {
    const raw = '<thinking>草稿：{"summary":"x"}</thinking>';
    const a = floor(raw);
    expect(a.extract.outcome).toBe('no-braces');
    expect(a.rest).toBe(0);
    expect(a.complete.withSummary).toEqual([{ from: at(raw, '{'), to: at(raw, '}'), zone: '思考里' }]);
  });

  it('JSON 里出现了 </thinking>：截断点落在完整 JSON 里', () => {
    const raw = '想想。</thinking>\n{"summary":"林舟在门口</thinking>望着灯。","timeStart":"雨夜"}';
    const a = floor(raw);
    expect(a.think).toMatchObject({ close: 2, cut: true, cutAt: at(raw, '</thinking>', 1), cutInJson: true });
    expect(a.think.cutChars).toBe(at(raw, '</thinking>', 1) + '</thinking>'.length - 1);
    expect(a.extract.outcome).toBe('no-braces');
    expect(a.complete.withSummary).toEqual([{ from: at(raw, '{'), to: charCount(raw), zone: '跨过截断处' }]);
  });

  it('正常的预填充续写不算截坏：闭合标签在 JSON 前面', () => {
    const raw = '核对完。</thinking>\n{"summary":"林舟站在门口。"}';
    const a = floor(raw);
    expect(a.think).toMatchObject({ cut: true, cutAt: at(raw, '</thinking>'), cutInJson: false });
    expect(a.extract).toMatchObject({ outcome: 'ok', stage: 'direct', body: { from: at(raw, '{'), to: charCount(raw) } });
    expect(a.root).toMatchObject({ summary: 'ok', summaryChars: 7 });
  });

  it('一对思考标签整个在 JSON 字符串里：宝书整段去掉', () => {
    const a = floor('{"summary":"甲<think>乙</think>丙"}');
    expect(a.think.inJson).toBe(true);
    expect(a.root).toMatchObject({ summary: 'ok', summaryChars: 2 });
  });

  it('第一个代码块不是 JSON：不读代码块就能解析', () => {
    const raw = '```text\n状态\n```\n```json\n{"summary":"x"}\n```';
    const a = floor(raw);
    expect(a.fences).toEqual({ count: 2, used: true });
    expect(a.extract.outcome).toBe('no-braces');
    expect(a.narrower).toEqual({ side: 'fence', from: at(raw, '{'), to: at(raw, '}'), summary: true });
  });

  it('JSON 没写完：停在哪个键、是不是在字符串中间', () => {
    expect(floor('{"summary":"写到一半').open).toEqual({ from: 1, path: 'summary', inString: true });
    expect(floor('前言{"summary":"x","npcs":{"add":[{"name":"甲"').open).toEqual({ from: 3, path: 'npcs.add[0].name', inString: false });
    // 有成对的括号但最后没写完
    const a = floor('{"summary":"x","npcs":{"add":[]}');
    expect(a.extract.outcome).toBe('parse-failed');
    expect(a.open).toEqual({ from: 1, path: 'npcs', inString: false });
    expect(floor('{"summary":"x"} 写完了').open).toBeUndefined();
  });

  it('语法错误的位置换算回原回复，旁边或所在的标签', () => {
    const newline = '</thinking>\n{"summary":"甲<br>\n乙"}';
    expect(floor(newline).syntax).toMatchObject({ kind: 'control-char', at: at(newline, '\n', 1), path: 'summary', inString: true, detail: '换行', tag: { name: 'br', where: 'near' } });
    // 正常结束思考的 </thinking> 挨得再近也不算「旁边的标签」
    const plain = '</thinking>\n{"summary":"甲\n乙"}';
    expect(floor(plain).syntax?.tag).toBeUndefined();
    const attr = '{"summary":"甲<font color="red", size="2">乙</font>"}';
    const a = floor(attr);
    expect(a.syntax).toMatchObject({ kind: 'unescaped-quote', at: at(attr, '"', 3), tag: { name: 'font', where: 'attr' } });
    expect(a.repaired).toMatchObject({ kind: 'unquoted-key', at: at(attr, 'size') });
    const inTag = '{"summary":"x",<br>"t":1}';
    expect(floor(inTag).syntax).toMatchObject({ kind: 'tag-in-structure', at: at(inTag, '<'), tag: { name: 'br', where: 'inside' } });
    const chinese = '{"summary":"x",<状态栏>"t":1}';
    expect(floor(chinese).syntax?.tag).toEqual({ name: '中文等标签', where: 'inside' });
  });

  it('宝书会自己修的（中文引号、多余逗号、补转义）修完后看剩下的错', () => {
    const raw = '{“summary”:"x\n"}';
    const a = floor(raw);
    expect(a.syntax).toMatchObject({ kind: 'smart-quote', at: 2 });
    expect(a.repaired).toMatchObject({ kind: 'control-char', at: at(raw, '\n') });
    // 修完和原来卡在同一处时不重复
    expect(floor("{'summary':'x'}").repaired).toBeUndefined();
    // 修了就能解析的不算失败
    expect(floor('{“summary”:"x",}').extract).toMatchObject({ outcome: 'ok', stage: 'cleaned' });
    expect(floor('{"summary":"他说"好"呀"}').extract).toMatchObject({ outcome: 'ok', stage: 'escaped' });
  });

  it('范围缩小就能解析：取里面有 summary 的那一段', () => {
    const two = '{"summary":"x"}\n补充：{"note":1}';
    expect(floor(two).narrower).toEqual({ side: 'end', from: 1, to: at(two, '}'), summary: true });
    const before = '说明 {见下} {"summary":"x"}';
    expect(floor(before).narrower).toEqual({ side: 'start', from: at(before, '{', 1), to: charCount(before), summary: true });
    // 都没有 summary 时取先找到的
    const none = '{"a":1}{"b":2}';
    expect(floor(none).narrower).toMatchObject({ side: 'start', summary: false });
  });

  it('HTML 转义和整个被转义了一层的 JSON', () => {
    const entity = floor('{&quot;summary&quot;:&quot;甲 &lt;br&gt; &#34;&#x22;&quot;}');
    expect(entity.entities).toEqual([{ name: '&quot;', count: 4 }, { name: '&#…;', count: 2 }, { name: '&lt;', count: 1 }, { name: '&gt;', count: 1 }]);
    expect(entity.escaped).toBe('entity');
    expect(floor('"{\\"summary\\":\\"x\\"}"').escaped).toBe('backslash');
    expect(floor('{"summary":"x"}').entities).toEqual([]);
    const fine = floor('{"summary":"&quot;好&quot;"}');
    expect(fine.extract.outcome).toBe('ok');
    expect(fine.escaped).toBeUndefined();
  });

  it('根对象：键名只显示安全的，summary 写到别处时说写成了什么', () => {
    const root = (raw: string) => floor(raw).root;
    expect(root('{"林舟":"x","summary":"","timeStart":"a"}')).toMatchObject({ type: '对象', keys: ['summary', 'timeStart'], hidden: 1, summary: 'empty' });
    expect(root('{"summary":42}')).toMatchObject({ summary: 'not-string', summaryType: '数字' });
    expect(root('{"summary":null}')).toMatchObject({ summary: 'not-string', summaryType: 'null' });
    expect(root('{"Summary":"x"}')).toMatchObject({ summary: 'missing', summaryAt: 'Summary' });
    expect(root('{" summary ":"x"}')).toMatchObject({ summary: 'missing', summaryAt: 'summary（键名前后有空格）' });
    expect(root('{"摘要":"x"}')).toMatchObject({ summary: 'missing', summaryAt: '中文键名「摘要」', keys: [], hidden: 1 });
    expect(root('{"data":{"result":{"summary":"x"}}}')).toMatchObject({ summary: 'missing', summaryAt: 'data.result.summary' });
    expect(root('{"items":[{"summary":"x"}]}')).toMatchObject({ summary: 'missing', summaryAt: 'items[0].summary' });
    expect(root('{"林舟":{"summary":"x"}}')).toMatchObject({ summary: 'missing', summaryAt: '?.summary' });
    expect(root('{"stateChanges":[]}')).toMatchObject({ summary: 'missing', summaryAt: undefined, keys: ['stateChanges'] });
  });

  it('合并摘要：floors 缺了哪几层、多了、重复、空的', () => {
    const lite = (raw: string) => analyzeReply(raw, { kind: 'lite', floors: [1, 3, 5] }).root;
    expect(lite('{"floors":[{"floor":1,"summary":"a"},{"floor":1,"summary":"b"},{"floor":9,"summary":"c"},{"floor":"#3","summary":""},"x"]}')?.floors)
      .toEqual({ type: '数组', count: 5, objects: 4, missing: [5], extra: 2, repeated: 1, empty: 1 });
    expect(lite('{"floors":[{"floor":"楼层 1","summary":"a"},{"floor":3,"summary":"b"},{"floor":5,"summary":"c"}]}')?.floors)
      .toMatchObject({ missing: [], extra: 0, repeated: 0, empty: 0 });
    expect(lite('{"summary":"x"}')?.floors).toMatchObject({ type: '没有', missing: [1, 3, 5] });
    expect(lite('{"floors":{"1":"a"}}')?.floors).toMatchObject({ type: '对象' });
  });

  it('标签分在思考里、JSON 前、JSON 里、JSON 后；思考标签单独说', () => {
    const a = floor('<thinking>甲<b>乙</b></thinking>前<i>x</i>{"summary":"<br>"}后<u>y</u>');
    const zones = Object.fromEntries(a.zones.map(z => [z.zone, formatTags(z.tags)]));
    expect(zones).toEqual({ 思考里: 'b×1', 'JSON 前': 'i×1', 'JSON 里': 'br×1', 'JSON 后': 'u×1' });
    const text = floor('</thinking>\n<summary>林舟</summary>');
    expect(text.zones.map(z => z.zone)).toEqual(['思考里', '正文里']);
    expect(formatTags(text.zones[1].tags)).toBe('summary×1');
  });

  it('长回复只给开头和结尾的形状', () => {
    const raw = '甲'.repeat(60) + '{"summary":"' + '乙'.repeat(60) + '"}';
    const a = floor(raw);
    expect(a.whole).toBeUndefined();
    expect(a.head).toBe('字'.repeat(40) + '…');
    expect(a.tail).toBe('…' + '字'.repeat(38) + '"}');
  });

  it('很长、全是括号的回复也很快分析完，含 summary 的完整 JSON 只找前几处', () => {
    const cases = [
      '{"a":'.repeat(40_000) + '{'.repeat(40_000), // 超过 20 万字：不再往回找
      '{' + '"a":1,'.repeat(30_000) + '"b":}' + '}'.repeat(30), // 结尾一个个往前挪
      '{"x":[' + '{},'.repeat(60_000) + '@]}', // 括号很多，解析失败
      '<thinking>' + '{"summary":"x"'.repeat(12_000), // 开头的思考没闭合，往后找完整 JSON
      '"'.repeat(150_000) + '{' + '"'.repeat(40_000) + '}', // 补转义
    ];
    for (const raw of cases) {
      const start = performance.now();
      floor(raw);
      expect(performance.now() - start, raw.slice(0, 20)).toBeLessThan(10_000);
    }
    const many = Array.from({ length: 12 }, () => '{"summary":"x"}').join(' ');
    const b = floor(`说明 ${many} {`);
    expect(b.complete.withSummary).toHaveLength(8);
    expect(b.complete.capped).toBe(true);
  }, 120_000);
});

describe('校验没通过的规则名', () => {
  it('只按固定措辞对应，不带出模型写的内容', () => {
    const table: Array<[string, string]> = [
      ['楼层 #0 摘要未保存（该楼已有记录保持不变）。摘要结果必须是根对象，且包含非空字符串 summary。', '根对象缺少非空的 summary'],
      ['summary 不是这一楼的摘要（看起来是拒答或对输出要求的复述）', 'summary 像拒答或在复述输出要求'],
      ['summary 不是这一楼的摘要（只有 3 字，而这一楼原文有 900 字）', 'summary 太短（3 字，原文 900 字）'],
      ['summary 不是这一楼的摘要（与格式示意里的占位文字相同）', 'summary 是格式示意里的占位文字'],
      ['npcs.rename[0].evidence 与本楼正文不匹配：林舟改名', 'npcs.rename 原句与正文对不上'],
      ['npcs.add[1] 仍使用改名前的名字「林舟」', 'npcs 仍在用改名前的名字'],
      ['items.add.qty 必须是数字', 'items.add 的数量不明确'],
      ['secrets 必须是包含操作数组的对象', 'secrets 不是包含操作数组的对象'],
      ['楼层 #3–#9 合并摘要未保存（这些楼层仍待摘要）。漏掉了楼层 #5', 'floors 漏写了楼层'],
      ['楼层 #5 的 summary 不是这一楼的摘要（看起来是拒答或对输出要求的复述）', 'floors 里的 summary 像拒答或在复述输出要求'],
      ['林舟写了奇怪的东西', '其他校验规则'],
    ];
    for (const [message, label] of table) {
      expect(validationLabel(message), message).toBe(label);
      expect(validationLabel(message)).not.toMatch(/林舟|900 字，/);
    }
  });
});

describe('代码里只做分析', () => {
  it('没有网络、存储和日志调用', () => {
    const source = readFileSync(new URL('./replyAnatomy.ts', import.meta.url), 'utf8');
    for (const pattern of [/\bfetch\s*\(/, /XMLHttpRequest/, /sendBeacon/, /WebSocket/, /localStorage/, /sessionStorage/, /indexedDB/, /console\./, /postMessage/]) {
      expect(source, String(pattern)).not.toMatch(pattern);
    }
  });

  it('分析结果里没有一段原文', () => {
    const r = rng(99);
    // 哨兵词带连字符：短英文标识符形式的键名、标签名按设计会显示，这里只验内容
    const pool = ['林舟', 'SECRET-WORD', '口袋', '12345678', '<think>', '</think>', '</thinking>', '{', '}', '"summary"', ':', '"', ',', '\n', '```json\n', '```',
      '<span title="SECRET-ATTR">', '</span>', '&quot;', '\\', '<状态栏>', '"林舟":', '[', ']'];
    for (let n = 0; n < 400; n++) {
      const raw = glue(r, pool, 30);
      const text = JSON.stringify(analyzeReply(raw, { kind: n % 2 ? 'floor' : 'lite', floors: [1, 2] }));
      expect(text, raw).not.toMatch(/林|舟|SECRET|口袋|12345678/);
    }
  });
});
