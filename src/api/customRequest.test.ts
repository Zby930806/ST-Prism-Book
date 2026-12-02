import { describe, expect, it } from 'vitest';
import {
  customRequestEmpty, customRequestIssue, describeCustomRequest, parseCustomBody, parseCustomHeaders, parseCustomRequest,
} from './customRequest';

// 自定义请求头、请求体的读法：两种写法、值的类型、不能设置的名称和各种填错的情况。
const body = (text: string) => {
  const result = parseCustomBody(text);
  if (!result.ok) throw new Error(result.error);
  return result.value;
};
const bodyError = (text: string) => {
  const result = parseCustomBody(text);
  return result.ok ? '' : result.error;
};
const headers = (text: string) => {
  const result = parseCustomHeaders(text);
  if (!result.ok) throw new Error(result.error);
  return result.value;
};
const headersError = (text: string) => {
  const result = parseCustomHeaders(text);
  return result.ok ? '' : result.error;
};

describe('自定义请求体', () => {
  it.each([undefined, '', '   ', '\n\n', '# 只有注释\n'])('留空或只有注释（%j）：不加任何参数', text => {
    expect(parseCustomBody(text)).toEqual({ ok: true, value: {} });
  });

  it('每行一个「参数: 值」：数字、true/false/null 按类型读，其余是文字', () => {
    expect(body([
      'top_p: 0.9', 'top_k: 20', 'seed: -7', 'ratio: 1e-3', 'plus: +5', 'half: .5',
      'enable_thinking: false', 'logprobs: True', 'user: null', 'none: NULL',
      'service_tier: flex', 'note: 文字 可以 带空格',
    ].join('\n'))).toEqual({
      top_p: 0.9, top_k: 20, seed: -7, ratio: 0.001, plus: 5, half: 0.5,
      enable_thinking: false, logprobs: true, user: null, none: null,
      service_tier: 'flex', note: '文字 可以 带空格',
    });
  });

  it('要当成文字的数字、true 加引号；单引号、双引号都认', () => {
    expect(body('user: "12345"\nflag: \'true\'\nempty: ""\nquote: "他说\\"好\\""')).toEqual({ user: '12345', flag: 'true', empty: '', quote: '他说"好"' });
    // 文字里本来就有「逗号 + 名称 + 冒号」时加英文双引号，不会被当成一行写了两个参数
    expect(body('note: "a, b: c"\nlist: x, y, z')).toEqual({ note: 'a, b: c', list: 'x, y, z' });
  });

  it('对象和数组写成一行 JSON', () => {
    expect(body('thinking: {"type": "disabled"}\nstop: ["\\n\\n", "###"]\nprovider: {"order": ["a", "b"], "allow_fallbacks": false}')).toEqual({
      thinking: { type: 'disabled' }, stop: ['\n\n', '###'], provider: { order: ['a', 'b'], allow_fallbacks: false },
    });
  });

  it('空行、# 开头的行不算；行首的「- 」、全角冒号、冒号两边有没有空格都认；值里的冒号留着', () => {
    expect(body('# 采样\n\n- top_k: 20\n-   min_p:0.05\nmodel_id：abc\nurl : https://a.example/v1:8080\r\n  spaced  :  x  \n')).toEqual({
      top_k: 20, min_p: 0.05, model_id: 'abc', url: 'https://a.example/v1:8080', spaced: 'x',
    });
  });

  it('从 JSON 里整行粘贴过来：名称带双引号、行末带逗号', () => {
    expect(body('"enable_thinking": false,\n"a:b": "x",\n\'single\': 1,\nplain: high,')).toEqual({ enable_thinking: false, 'a:b': 'x', single: 1, plain: 'high' });
  });

  it('整段填一个 JSON 对象，可以分多行、可以嵌套', () => {
    expect(body('  {\n  "top_p": 0.9,\n  "thinking": { "type": "enabled", "budget_tokens": 1024 },\n  "stop": []\n}\n')).toEqual({
      top_p: 0.9, thinking: { type: 'enabled', budget_tokens: 1024 }, stop: [],
    });
    expect(body('{}')).toEqual({});
  });

  it('同名参数以后写的温度、最大输出为准这类覆盖是允许的：temperature、max_tokens 可以写', () => {
    expect(body('temperature: 0.2\nmax_tokens: 4096\nmax_completion_tokens: 4096')).toEqual({ temperature: 0.2, max_tokens: 4096, max_completion_tokens: 4096 });
  });

  it.each([
    ['没有冒号', 'top_p 0.9', '第 1 行没有写成「参数: 值」'],
    ['第二行没有冒号', 'top_p: 0.9\n就是这样', '第 2 行没有写成「参数: 值」'],
    ['冒号前面是空的', ': 1', '第 1 行：冒号前面没有写参数'],
    ['没有写值', 'top_p:', '第 1 行：top_p 后面没有写值'],
    ['只有一个逗号', 'top_p: ,', '第 1 行：top_p 后面没有写值'],
    ['缩进的多行写法（值在下一行）', 'thinking:\n  type: disabled', '第 1 行：thinking 后面没有写值。值是对象或数组时写成一行 JSON'],
    ['对象没有加引号', 'thinking: {type: disabled}', '第 1 行：thinking 的值不是合法的 JSON'],
    ['数组没写完', 'stop: ["a", ', '第 1 行：stop 的值不是合法的 JSON'],
    ['引号没有闭合', 'user: "abc', '第 1 行：user 的值不是合法的 JSON'],
    ['同一个参数写了两次', 'top_p: 0.9\n- top_p: 0.8', '第 2 行：参数 top_p 写了两次'],
    ['整段 JSON 写错', '{\n  "top_p": 0.9,\n  "top_k": \n}', '不是合法的 JSON'],
    ['整段 JSON 里的键没加引号', '{top_p: 0.9}', '不是合法的 JSON'],
    ['JSON 数组', '[{"top_p": 0.9}]', '不能填 JSON 数组，请填一个 JSON 对象'],
    ['名称里有空格', 'top p: 0.9', '第 1 行：冒号前面的「top p」不像参数'],
    ['一行里写了两个参数', 'top_p: 0.9\ntemperature, top_k: 1', '第 2 行：冒号前面的「temperature, top_k」不像参数'],
    ['一行里用逗号隔开写了两个参数', 'top_k: 20\ntop_p: 0.9, min_p: 0.05', '第 2 行：一行只能写一个参数，请把逗号后面的内容另起一行'],
    ['一行里写了两个带引号的参数', '"top_p": 0.9, "min_p": 0.05', '第 1 行：一行只能写一个参数'],
    ['把 JSON 的花括号单独写了一行', '"top_p": 0.9\n}: 1', '第 2 行：冒号前面的「}」不像参数'],
  ])('填错时说明哪一行、错在哪：%s', (_name, text, message) => {
    expect(bodyError(text)).toContain(message);
  });

  it.each([
    ['messages: []', '不能设置 messages'],
    ['model: gpt-x', '不能设置 model，模型名请填在「模型」里'],
    ['{"stream": true}', '不能设置 stream，是否流式由流式开关决定'],
    ['- stream: false', '不能设置 stream'],
    ['__proto__: {"a": 1}', '参数名 __proto__ 不能使用'],
    ['{"constructor": 1}', '参数名 constructor 不能使用'],
  ])('由插件决定的参数不能在这里设置：%s', (text, message) => {
    expect(bodyError(text)).toContain(message);
  });

  it('JSON 写错时尽量指出第几行（浏览器的报错里带位置时）', () => {
    expect(bodyError('{\n  "a": 1\n  "b": 2\n}')).toBe('不是合法的 JSON（第 3 行附近），请检查括号、逗号和英文双引号');
    expect(headersError('{\n  "X-A": "1"\n  "X-B": "2"\n}')).toContain('不是合法的 JSON（第 3 行附近）');
    expect(bodyError('{\n  "a": 1,\n  "b": oops\n}')).toContain('不是合法的 JSON');
  });

  it('名称像 __proto__ 的参数不会改到结果对象的原型', () => {
    const result = parseCustomBody('{"a": 1}');
    expect(result.ok && Object.getPrototypeOf(result.value)).toBe(Object.prototype);
  });
});

describe('自定义请求头', () => {
  it.each([undefined, '', '  \n', '# 注释'])('留空或只有注释（%j）：不加请求头', text => {
    expect(parseCustomHeaders(text)).toEqual({ ok: true, value: {} });
  });

  it('每行一个「名称: 值」：值一律是文字，冒号、空格留在值里，两头的引号去掉', () => {
    expect(headers([
      'X-Title: MyApp', 'HTTP-Referer: https://example.com/app?x=1', 'X-Flag: true', 'X-Count: 3',
      "X-Quoted: 'a b'", 'X-Double: "c d"', '- X-List: yes', 'X-Wide：v',
    ].join('\n'))).toEqual({
      'X-Title': 'MyApp', 'HTTP-Referer': 'https://example.com/app?x=1', 'X-Flag': 'true', 'X-Count': '3',
      'X-Quoted': 'a b', 'X-Double': 'c d', 'X-List': 'yes', 'X-Wide': 'v',
    });
  });

  it('JSON 对象，或从 JSON 里整行粘贴过来的写法', () => {
    expect(headers('{"X-Title": "MyApp", "X-Count": 3, "X-On": true}')).toEqual({ 'X-Title': 'MyApp', 'X-Count': '3', 'X-On': 'true' });
    expect(headers('"X-Title": "MyApp",\n"anthropic-version": "2023-06-01"')).toEqual({ 'X-Title': 'MyApp', 'anthropic-version': '2023-06-01' });
  });

  it('Authorization、Content-Type 不论大小写怎么写，名称都统一成酒馆用的写法（同名才是替换）', () => {
    expect(headers('authorization: Token abc\nCONTENT-TYPE: application/json; charset=utf-8\nx-api-key: k1')).toEqual({
      Authorization: 'Token abc', 'Content-Type': 'application/json; charset=utf-8', 'x-api-key': 'k1',
    });
    expect(Object.keys(headers('{"AUTHORIZATION": "Bearer x"}'))).toEqual(['Authorization']);
  });

  it.each([
    ['没有冒号', 'X-Title MyApp', '第 1 行没有写成「名称: 值」'],
    ['没有写值', 'X-Title:', '第 1 行：请求头 X-Title 没有写值'],
    ['值是空引号', 'X-Title: ""', '第 1 行：请求头 X-Title 没有写值'],
    ['名称里有空格', 'X Title: a', '第 1 行：请求头名称「X Title」不能使用'],
    ['名称是中文', '标题: a', '第 1 行：请求头名称「标题」不能使用'],
    ['值里有中文', 'X-Title: 我的应用', '第 1 行：请求头 X-Title 的值里有不能使用的字符'],
    ['值里有全角符号', 'X-Title: MyApp，v2', '第 1 行：请求头 X-Title 的值里有不能使用的字符'],
    ['大小写不同的同名请求头', 'X-Title: a\nx-title: b', '第 2 行：请求头 x-title 写了两次'],
    ['大小写不同的同名请求头（后一个是大写）', 'x-title: a\nX-Title: b', '第 2 行：请求头 X-Title 写了两次'],
    ['Host', 'Host: example.com', '第 1 行：请求头 Host 由酒馆自动填写，不能自定义'],
    ['Content-Length', 'content-length: 10', '请求头 content-length 由酒馆自动填写'],
    ['Connection', '{"Connection": "close"}', '请求头 Connection 由酒馆自动填写'],
    ['Transfer-Encoding', 'Transfer-Encoding: chunked', '请求头 Transfer-Encoding 由酒馆自动填写'],
    ['JSON 里值是对象', '{"X-A": {"b": 1}}', '请求头 X-A 的值要是一段文字'],
    ['JSON 里值是 null', '{"X-A": null}', '请求头 X-A 的值要是一段文字'],
    ['JSON 数组', '[{"X-A": "1"}]', '不能填 JSON 数组'],
    ['整段 JSON 写错', '{"X-A": }', '不是合法的 JSON'],
    ['__proto__', '__proto__: x', '请求头名称「__proto__」不能使用'],
  ])('填错时说明哪一行、错在哪：%s', (_name, text, message) => {
    expect(headersError(text)).toContain(message);
  });
});

describe('两段一起读', () => {
  it('都没问题时给出两个对象', () => {
    expect(parseCustomRequest({ customHeaders: 'X-Title: MyApp', customBody: 'top_p: 0.9' })).toEqual({
      ok: true, value: { headers: { 'X-Title': 'MyApp' }, body: { top_p: 0.9 } },
    });
    expect(parseCustomRequest({})).toEqual({ ok: true, value: { headers: {}, body: {} } });
  });

  it('有问题时写明是哪一段；两段都错先报请求头', () => {
    expect(parseCustomRequest({ customHeaders: 'oops', customBody: 'top_p: 0.9' })).toMatchObject({ ok: false, field: '自定义请求头' });
    expect(parseCustomRequest({ customHeaders: '', customBody: 'stream: true' })).toMatchObject({ ok: false, field: '自定义请求体', error: expect.stringContaining('不能设置 stream') });
    expect(parseCustomRequest({ customHeaders: 'oops', customBody: 'oops' })).toMatchObject({ ok: false, field: '自定义请求头' });
  });

  it('保存前的检查：没问题返回空串，有问题返回一句完整的说明', () => {
    expect(customRequestIssue({ customHeaders: 'X-Title: a', customBody: '{"top_p": 1}' })).toBe('');
    expect(customRequestIssue({ customHeaders: undefined, customBody: undefined })).toBe('');
    expect(customRequestIssue({ customBody: 'top_p' })).toBe('自定义请求体：第 1 行没有写成「参数: 值」。');
    expect(customRequestIssue({ customHeaders: 'Host: a' })).toBe('自定义请求头：第 1 行：请求头 Host 由酒馆自动填写，不能自定义。');
  });

  it('界面上的概况：各几项，或哪一段填写有误', () => {
    expect(describeCustomRequest({})).toBe('未填写');
    expect(describeCustomRequest({ customHeaders: ' \n', customBody: '' })).toBe('未填写');
    expect(describeCustomRequest({ customHeaders: 'X-A: 1\nX-B: 2' })).toBe('请求头 2 项');
    expect(describeCustomRequest({ customBody: 'top_p: 0.9' })).toBe('请求体 1 项');
    expect(describeCustomRequest({ customHeaders: 'X-A: 1', customBody: 'a: 1\nb: 2\nc: 3' })).toBe('请求头 1 项 · 请求体 3 项');
    expect(describeCustomRequest({ customHeaders: 'X-A', customBody: 'a: 1' })).toBe('自定义请求头填写有误');
    expect(describeCustomRequest({ customBody: 'model: x' })).toBe('自定义请求体填写有误');
    expect(describeCustomRequest({ customBody: '# 只有注释' })).toBe('未填写');
    expect(customRequestEmpty({ customHeaders: '', customBody: '  ' })).toBe(true);
    expect(customRequestEmpty({ customBody: '# 只有注释' })).toBe(false);
  });
});
