import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import * as settings from '@/api/settings';
import type { ApiChannel } from '@/api/settings';
import * as client from '@/api/client';
import { GENERATE_URL } from '@/api/client';
import { apiFailure } from '@/api/errors';
import * as context from '@/st/context';
import type { STContext, STMessage } from '@/st/context';
import * as notices from '@/st/toast';
import { summaryErrorPresentation } from '@/pages/summary/errorPresentation';
import { PLUGIN_VERSION } from '@/version';
import { batchBackfill, bindEngine, currentSummaryPromise, engineState, resummaryHold, summarizeFloor } from './engine';
import { memory, recomputeDerived } from './store';
import { createEmptyMemory } from './types';
import { SummaryResponseError } from './summaryResponse';
import * as anatomy from './replyAnatomy';
import {
  formatSummaryDiagnostic, rememberSummaryDiagnostic, safeModelId, standardFinishReason, startSummaryDiagnostic, summaryDiagnosticFor,
  tavernVersion, UNKNOWN, type SummaryDiagnostic,
} from './summaryDiagnostic';

// 摘要失败的诊断：模型回复是本机模拟的，请求走真实的 requestCompletion，只把 fetch 换成假的。

const saved = JSON.stringify(settings.apiSettings);
const channel: ApiChannel = {
  id: 'diag-channel', name: '诊断渠道', url: 'https://relay.example/v1', key: 'sk-test', model: 'deepseek-chat', temperature: 1,
  maxTokens: 4096, timeoutSec: 60, stream: false, prefill: true, excludeParams: [], reasoningEffort: '',
};
const user = (text: string): STMessage => ({ name: '林舟', is_user: true, is_system: false, mes: text, extra: {} });
const ai = (text: string): STMessage => ({ name: '角色', is_user: false, is_system: false, mes: text, extra: {} });
const ok = (summary: string) => JSON.stringify({ summary, stateChanges: [] });

type Reply = () => Response;
const json = (content: string, finish: string | null = 'stop', reasoning = '先核对一遍。', tokens = 12): Reply => () => Response.json({
  choices: [{ index: 0, message: { role: 'assistant', content, reasoning_content: reasoning }, finish_reason: finish }],
  usage: { completion_tokens: tokens },
});
/** 不带思考内容的回复 */
const plain = (content: string, finish: string | null = 'stop', tokens = 12): Reply => json(content, finish, '', tokens);
const sse = (content: string, finish = 'stop'): Reply => () => new Response([
  `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '想一想' } }] })}`,
  `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}`,
  `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: finish }] })}`,
  'data: [DONE]',
].join('\n\n') + '\n\n');
/** 流式，没收到 [DONE] 连接就断了 */
const sseCut = (content: string): Reply => () => new Response(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
const http = (status: number, statusText: string, body = ''): Reply => () => new Response(body, { status, statusText });

const handlers = new Map<string, Set<() => void>>();
let fetchMock: ReturnType<typeof vi.fn>;
let generateRaw: ReturnType<typeof vi.fn>;
let ctx: STContext;
let chatId = 'diag-chat';

function useChat(chat: STMessage[], extra: Record<string, unknown> = {}) {
  ctx = {
    chat, name1: '林舟', name2: '角色', getCurrentChatId: () => chatId, chatMetadata: {},
    saveChat: vi.fn().mockResolvedValue(undefined), saveMetadataDebounced: vi.fn(),
    getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'csrf-token' }),
    mainApi: 'openai', getChatCompletionModel: () => 'deepseek-reasoner', generateRaw,
    eventTypes: { CHAT_CHANGED: 'CHAT_CHANGED' },
    eventSource: { on: (name: string, fn: () => void) => { if (!handlers.has(name)) handlers.set(name, new Set()); handlers.get(name)!.add(fn); } },
    ...extra,
  } as unknown as STContext;
  vi.spyOn(context, 'getContext').mockReturnValue(ctx);
  recomputeDerived();
  return chat;
}
const story = () => useChat([user('出发吧。'), ai('林舟推开门，雨已经停了。')]);
/** #0 楼开场白：带状态栏的 HTML */
const GREETING = '<details><summary>状态栏</summary>\n<span style="color:red">好感度：10</span>\n</details>\n雨夜，林舟站在门口，望着远处的灯。他说："走吧。"';
const greeting = () => useChat([ai(GREETING)]);
function replies(list: Reply[] | ((body: any) => Reply)) {
  const queue = Array.isArray(list) ? [...list] : null;
  fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
    const next = queue ? queue.shift() : (list as (body: any) => Reply)(JSON.parse(String(init.body)));
    if (!next) throw new Error('多出来的请求');
    return next();
  });
}
function useChannel(patch: Partial<ApiChannel> = {}) {
  vi.spyOn(settings, 'getChannelForTask').mockReturnValue({ ...channel, ...patch });
}
function useMainApi(list: unknown[]) {
  vi.spyOn(settings, 'getChannelForTask').mockReturnValue(null);
  vi.spyOn(client, 'mainApiAvailable').mockReturnValue(true);
  const queue = [...list];
  generateRaw.mockImplementation(async () => queue.shift());
}
let bound = false;
function switchChat() {
  if (!bound) { bindEngine(); bound = true; }
  handlers.get('CHAT_CHANGED')?.forEach(fn => fn());
}
const shown = () => summaryDiagnosticFor(engineState.lastError);
type Base = Omit<SummaryDiagnostic, 'locate'>;
/** 诊断的前几项（白名单）；定位另外看 */
const base = (d: SummaryDiagnostic | null): Base | null => {
  if (!d) return null;
  const { locate: _locate, ...rest } = d;
  return rest;
};
const viaChannel = (patch: Partial<Base>): Base => ({
  plugin: PLUGIN_VERSION, tavern: UNKNOWN, model: 'deepseek-chat', api: '副 API', stream: '否',
  status: UNKNOWN, finishReason: UNKNOWN, failure: '未知', ...patch,
});
const locate = (): string[] => shown()?.locate ?? [];
/** 复制出去的文字里以 prefix 开头的那一行（去掉 prefix） */
const lineOf = (prefix: string): string | undefined => {
  const d = shown();
  return d ? formatSummaryDiagnostic(d).split('\n').find(l => l.startsWith(prefix))?.slice(prefix.length) : undefined;
};
const conclusion = () => lineOf('结论：');
const also = () => locate().filter(l => l.startsWith('另外：')).map(l => l.slice(3));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  Object.assign(memory, createEmptyMemory());
  Object.assign(settings.apiSettings, { summaryOnlyMode: false, verbosity: 'detailed', summaryMaxRetries: 0, leafBatchThreshold: 100, leafKeepRecent: 0, resummaryThreshold: 100 });
  Object.assign(settings.apiSettings.prompts, { summary: '', resummary: '', resummary2: '' });
  settings.apiSettings.vector.enabled = false;
  Object.assign(engineState, { lastError: '', lastFailure: null });
  Object.assign(resummaryHold, { active: false, chatId: '', level: 0, ids: [], settingsKey: '', message: '' });
  client.resetMainApiTokenFallback();
  chatId = 'diag-chat';
  vi.spyOn(settings, 'engineActiveHere').mockReturnValue(true);
  vi.spyOn(context, 'getCheckWorldInfo').mockResolvedValue(null);
  vi.spyOn(notices, 'toast').mockImplementation(() => {});
  fetchMock = vi.fn().mockRejectedValue(new Error('Unexpected fetch'));
  generateRaw = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  // 引擎的事件要在假的酒馆上下文里绑定；上一个测试留下的诊断也借这次切换清掉
  useChat([]);
  switchChat();
});
afterEach(async () => {
  await currentSummaryPromise();
  vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks();
  Object.assign(settings.apiSettings, JSON.parse(saved));
});

describe('诊断里的各项', () => {
  it('模型 ID：只认常见的模型名写法，像地址、密钥、云资源名或夹着长串随机字符的写「未知」', () => {
    for (const id of ['deepseek-chat', 'deepseek-reasoner', 'deepseek-ai/DeepSeek-V3.2-Exp', 'gpt-4o-2024-08-06', 'claude-sonnet-4-5-20250929',
      'models/gemini-2.5-flash', '@cf/meta/llama-3.1-8b-instruct', 'Qwen/Qwen3-235B-A22B-Instruct-2507', 'glm-4.6', 'qwen3:8b', 'anthropic/claude-sonnet-4.5:beta']) {
      expect(safeModelId(id), id).toBe(id);
    }
    expect(safeModelId('  deepseek-chat  ')).toBe('deepseek-chat');
    for (const id of ['', '   ', 'https://api.example.com/v1', 'api.example.com//v1', 'sk-abc123', 'proj/sk-abcdef', 'gpt-4o?key=abc',
      'my model', '模型', 'deepseek-chat\nAuthorization: x', 'a'.repeat(129), 'x-' + 'A1'.repeat(25), 'ep-20250101123456-abcde',
      'arn:aws:bedrock:us-east-1:123456789012:foundation-model/x', 'user@example.com/model?', 42, null, undefined]) {
      expect(safeModelId(id), String(id)).toBe(UNKNOWN);
    }
  });

  it('结束原因：认得的写小写原值，没有写「未知」，不认得的不显示原值', () => {
    expect(standardFinishReason('stop')).toBe('stop');
    expect(standardFinishReason(' LENGTH ')).toBe('length');
    expect(standardFinishReason('MAX_TOKENS')).toBe('max_tokens');
    expect(standardFinishReason('content_filter')).toBe('content_filter');
    expect(standardFinishReason('insufficient_system_resource')).toBe('insufficient_system_resource');
    expect(standardFinishReason('weird_reason')).toBe('未知（非标准值）');
    expect(standardFinishReason('stop sk-abc')).toBe('未知（非标准值）');
    for (const value of ['', '  ', undefined, null, 42]) expect(standardFinishReason(value)).toBe(UNKNOWN);
  });

  it('酒馆版本：从设置面板的版本文字里只取版本号（TT 酒馆记成「TT 酒馆 x.y.z」），取不到写「未知」', () => {
    expect(tavernVersion()).toBe(UNKNOWN);
    const show = (text: string | null) => vi.stubGlobal('document', { getElementById: (id: string) => (id === 'version_display' && text !== null ? { textContent: text } : null) });
    show("SillyTavern 1.15.0 'release' (626b324fe)");
    expect(tavernVersion()).toBe('1.15.0');
    show("SillyTavern 1.13.5-dev 'staging' (abc1234)");
    expect(tavernVersion()).toBe('1.13.5-dev');
    show('SillyTavern 1.15.0');
    expect(tavernVersion()).toBe('1.15.0');
    // TT 酒馆写的是它自己的版本
    show("TauriTavern 2.5.1 'main' (1a2b3c4)");
    expect(tavernVersion()).toBe('TT 酒馆 2.5.1');
    show('TauriTavern 2.5.1');
    expect(tavernVersion()).toBe('TT 酒馆 2.5.1');
    for (const text of [null, '', 'Loading...', 'SillyTavern', 'Tavern 1.15.0', 'SillyTavern 1.15.0beta(x)', 'TauriTavern UNKNOWN', 'TauriTavern']) {
      show(text);
      expect(tavernVersion(), String(text)).toBe(UNKNOWN);
    }
    vi.stubGlobal('document', { getElementById: () => { throw new Error('DOM 不可用'); } });
    expect(tavernVersion()).toBe(UNKNOWN);
  });

  it('复制出去的文字：白名单几行，有定位时接在「—— 定位 ——」下面', () => {
    const head = [
      '棱镜宝书摘要诊断',
      `宝书版本：${PLUGIN_VERSION}`,
      '酒馆版本：1.15.0',
      '模型 ID：deepseek-chat',
      'API：副 API',
      '流式：否',
      'HTTP 状态：200',
      '结束原因：stop',
      '失败类型：非 JSON',
    ];
    const d = { ...viaChannel({ tavern: '1.15.0', status: '200', finishReason: 'stop', failure: '非 JSON' }), locate: [] };
    expect(formatSummaryDiagnostic(d)).toBe(head.join('\n'));
    expect(formatSummaryDiagnostic({ ...d, locate: ['结论：甲', '楼层：#0（开场白）'] })).toBe([...head, '—— 定位 ——', '结论：甲', '楼层：#0（开场白）'].join('\n'));
  });
});

describe('逐层摘要失败时的诊断（副 API）', () => {
  it('成功时没有诊断；失败后再成功，报错和诊断一起消失', async () => {
    story(); useChannel(); replies([json(ok('林舟推门出发。'))]);
    expect(await summarizeFloor(1)).toBe('done');
    expect(engineState.lastError).toBe('');
    expect(shown()).toBeNull();

    story(); replies([json('抱歉。'), json(ok('林舟推门出发。'))]);
    expect(await summarizeFloor(1)).toBe('failed');
    expect(shown()).not.toBeNull();
    expect(await summarizeFloor(1)).toBe('done');
    expect(engineState.lastError).toBe('');
    expect(shown()).toBeNull();
  });

  it.each([
    ['空白回复', [json('   ')], { status: '200', finishReason: 'stop', failure: '空回复' },
      '回复是空的：服务商只返回了思考内容，正文是空的（输出 12 tokens）'],
    ['非 JSON', [json('抱歉，我不能总结这段内容。')], { status: '200', finishReason: 'stop', failure: '非 JSON' },
      '回复里没有 JSON（找不到成对的 { }）；这段文字像拒答或在复述输出要求'],
    ['半截 JSON 但结束原因是 stop（不猜截断）', [json('{"summary":"林舟推开')], { status: '200', finishReason: 'stop', failure: '非 JSON' },
      'JSON 没写完就结束了：从第 1 字开始，停在 summary 的字符串中间；但结束原因是 stop，不是输出上限'],
    ['缺 summary', [json('{"stateChanges":[]}')], { status: '200', finishReason: 'stop', failure: '缺/空 summary' },
      'JSON 能解析，但根对象里没有 summary（根对象：键 stateChanges）'],
    ['空 summary', [json('```json\n{"summary":"  ","stateChanges":[]}\n```')], { status: '200', finishReason: 'stop', failure: '缺/空 summary' },
      'JSON 能解析，但 summary 是空的'],
    ['summary 不是文字', [json('{"summary":42}')], { status: '200', finishReason: 'stop', failure: '缺/空 summary' },
      'JSON 能解析，但 summary 是数字，不是文字'],
    ['length 截断', [json('{"summary":"林舟推开', 'length')], { status: '200', finishReason: 'length', failure: '明确截断' },
      '输出达到上限被截断（结束原因 length，最大输出 4096）：JSON 写到 summary 的字符串中间时停了'],
    ['length 截断，前面已有完整 JSON 但缺 summary', [json('{"stateChanges":[]}\n后面的说明写到一半', 'length')], { status: '200', finishReason: 'length', failure: '明确截断' },
      '输出达到上限被截断（结束原因 length，最大输出 4096）：JSON 已经写完，停在 JSON 后面的文字里'],
    ['content_filter 拦截', [json('', 'content_filter')], { status: '200', finishReason: 'content_filter', failure: '明确拒答' },
      '服务商的内容审核拦下了这次回复（结束原因 content_filter）'],
    ['refusal 拒答', [json('I cannot help with that.', 'refusal')], { status: '200', finishReason: 'refusal', failure: '明确拒答' },
      '服务商的内容审核拦下了这次回复（结束原因 refusal），拦下前已写了 24 字'],
    ['不认得的结束原因', [json('抱歉', 'weird_reason')], { status: '200', finishReason: '未知（非标准值）', failure: '非 JSON' },
      '回复里没有 JSON（找不到成对的 { }）'],
    ['HTTP 429', [http(429, 'Too Many Requests', '{"error":{"message":"rate limited"}}')], { status: '429', failure: '未知' },
      '服务商返回 HTTP 429（请求太频繁），没有拿到回复'],
    ['酒馆把上游 401 包成 200', [() => Response.json({ error: { message: 'Unauthorized' } })], { status: '401', failure: '未知' },
      '服务商返回 HTTP 401（密钥或权限不对），没有拿到回复'],
    ['响应体不是 JSON', [() => new Response('<html>gateway</html>', { status: 200 })], { status: '200', failure: '未知' },
      '请求失败（响应格式不对），没有拿到回复'],
    ['连不上', [() => { throw new TypeError('Failed to fetch'); }], { failure: '未知' },
      '请求失败（连不上），没有拿到回复'],
  ] as Array<[string, Reply[], Partial<Base>, string]>)('%s', async (_name, list, expected, main) => {
    story(); useChannel(); replies(list);
    expect(await summarizeFloor(1)).toBe('failed');
    expect(base(shown())).toEqual(viaChannel(expected));
    expect(conclusion()).toBe(main);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('length 截断但已有完整 JSON：另外说 JSON 本身哪里不对', async () => {
    story(); useChannel(); replies([json('{"stateChanges":[]}\n后面的说明写到一半', 'length')]);
    await summarizeFloor(1);
    expect(also()).toEqual(['JSON 能解析，但根对象里没有 summary（根对象：键 stateChanges）']);
  });

  it('流式请求', async () => {
    story(); useChannel({ stream: true }); replies([sse('抱歉，无法完成。')]);
    await summarizeFloor(1);
    expect(base(shown())).toEqual(viaChannel({ stream: '是', status: '200', finishReason: 'stop', failure: '非 JSON' }));
    expect(lineOf('回复：')).toBe('8 字、1 行；服务商另外返回了思考内容（不在正文里）；流以 [DONE] 正常结束');
    story(); replies([sse('{"summary":"林舟推', 'length')]);
    await summarizeFloor(1);
    expect(base(shown())).toEqual(viaChannel({ stream: '是', status: '200', finishReason: 'length', failure: '明确截断' }));
  });

  it('「查看校验原因」下面就是这份诊断：#0 楼（开场白）结构不对', async () => {
    useChat([ai('雨夜，林舟站在门口。')]); useChannel(); replies([json('好的，我来总结：林舟站在门口。')]);
    expect(await summarizeFloor(0)).toBe('failed');
    expect(engineState.lastError).toContain('楼层 #0 摘要未保存');
    expect(summaryErrorPresentation(engineState.lastError, engineState.lastFailure).detailsLabel).toBe('查看校验原因');
    expect(base(shown())).toEqual(viaChannel({ status: '200', finishReason: 'stop', failure: '非 JSON' }));
    expect(lineOf('楼层：')).toBe('#0（开场白）');
    // 解析不出 JSON 时宝书报的「根对象缺少 summary」不说明问题，不写校验一行
    expect(lineOf('校验：')).toBeUndefined();
  });

  it('重试过的只说最后一次：前面的失败类型和状态码不留；「尝试」一行列出每次怎么失败的', async () => {
    settings.apiSettings.summaryMaxRetries = 2;
    story(); useChannel(); replies([http(503, 'Service Unavailable'), json('{"summary":""}'), json('抱歉。', 'stop')]);
    await summarizeFloor(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(base(shown())).toEqual(viaChannel({ status: '200', finishReason: 'stop', failure: '非 JSON' }));
    expect(lineOf('尝试：')).toBe('共 3 次：第 1 次服务商出错（HTTP 503）；第 2 次没通过校验（根对象缺少非空的 summary）；第 3 次解析不出 JSON');

    story(); fetchMock.mockReset(); replies([json('', 'content_filter'), json('抱歉。'), http(429, 'Too Many Requests')]);
    await summarizeFloor(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(base(shown())).toEqual(viaChannel({ status: '429', failure: '未知' }));
    expect(lineOf('尝试：')).toBe('共 3 次：第 1 次被内容审核拦下；第 2 次解析不出 JSON；第 3 次请求太频繁（HTTP 429）');
  });

  it('模型名看不出是模型 ID 时写「未知」', async () => {
    // 拼出来的假密钥：发布检查不允许仓库文件里出现像密钥的整串
    story(); useChannel({ model: 'sk-live-' + '0123456789abcdef'.repeat(2) }); replies([json('抱歉。')]);
    await summarizeFloor(1);
    expect(base(shown())).toEqual(viaChannel({ model: UNKNOWN, status: '200', finishReason: 'stop', failure: '非 JSON' }));
  });
});

describe('定位：一次看出是什么导致的（#0 楼开场白带状态栏 HTML）', () => {
  // 结论一行之外，再核对失败类型和这个原因最相关的一两行
  const NJ = { '失败类型：': '非 JSON' };
  it.each([
    ['开头 <thinking> 没闭合，后面其实有完整 JSON',
      [plain('<thinking>\n核对：开场白，林舟在门口。\n{"summary":"雨夜林舟站在门口望着远处的灯，说走吧。","timeStart":"雨夜"}')],
      '回复以 <thinking> 开头，后面却没有闭合标签，宝书把整条回复当成没写完的思考，没有往下找 JSON；其实第 26–75 字有含 summary 的完整 JSON（结束原因是 stop，不是输出上限）',
      { ...NJ, '思考标签：': '<thinking> 开 1 个、闭 0 个；开头那个没有闭合', 'JSON 提取：': '开头的思考标签没有闭合，宝书没有往下找 JSON' }],
    ['照抄了多行 HTML：字符串里直接换行，旁边是原文里也有的标签',
      [plain('</thinking>\n{"summary":"<details>\n<summary>状态栏</summary>\n</details>林舟站在门口。","timeStart":"雨夜"}')],
      'JSON 第 34 字（summary 的字符串里）：直接换行了（JSON 字符串里的换行要写成 \\n）；旁边有 <details> 标签（原文里也有这个标签）',
      { ...NJ, '其他标签：': 'JSON 里 details×1、summary×1', '出错处：': '</thinking>⏎{"summary":"<details>▲⏎<summary>字字字</summary>⏎…' }],
    ['<br> 后面直接换行',
      [plain('</thinking>\n{"summary":"林舟站在门口。<br>\n他说：走吧。","timeStart":"雨夜"}')],
      'JSON 第 36 字（summary 的字符串里）：直接换行了（JSON 字符串里的换行要写成 \\n）；旁边有 <br> 标签',
      { ...NJ, '其他标签：': 'JSON 里 br×1' }],
    ['标签属性里的引号后面跟着英文逗号，补转义没修好',
      [plain('</thinking>\n{"summary":"林舟<font color="red", size="2">站</font>在门口。"}')],
      'JSON 第 39 字（summary 的字符串里）：英文双引号没有转义，字符串在这里提前结束了；在 <font> 标签的属性里；宝书的自动补转义没修好（有的引号后面紧跟英文逗号、冒号或括号，被当成了字符串的结尾），补完后卡在第 46 字',
      { ...NJ, '自动修正后：': '第 46 字：键名没有加双引号；在 <font> 标签里' }],
    ['对白引号后面跟着英文逗号',
      [plain('核对完毕。\n</thinking>\n{"summary":"林舟说"好", 然后走了。","timeStart":"雨夜"}')],
      'JSON 第 34 字（summary 的字符串里）：英文双引号没有转义，字符串在这里提前结束了；宝书的自动补转义没修好（有的引号后面紧跟英文逗号、冒号或括号，被当成了字符串的结尾），补完后卡在第 39 字',
      { ...NJ, '形状：': '字字字字。⏎</thinking>⏎{"summary":"字字字"字", 字字字字。","timeStart":"字字"}' }],
    ['字符串外面出现了标签',
      [plain('</thinking>\n{"summary":"林舟站在门口望着远处的灯。",<br>"timeStart":"雨夜"}')],
      'JSON 第 40 字：字符串外面出现了 <br> 标签', NJ],
    ['JSON 里面出现了 </thinking>',
      [plain('想想。</thinking>\n{"summary":"林舟在门口</thinking>望着灯。","timeStart":"雨夜"}')],
      'JSON 里面出现了 </thinking>（第 33 字），宝书按最后一个闭合的思考标签截掉了它前面的全部内容，把 JSON 截坏了',
      { ...NJ, '思考标签：': '<thinking> 开 0 个、闭 2 个；按第 33 字的最后一个闭合标签截掉了前 43 字；这个闭合标签在一个完整的 JSON 里面',
        '含 summary 的完整 JSON：': '第 16–66 字（被第 33 字的闭合标签截成了两半）' }],
    ['JSON 只写在思考里',
      [plain('<thinking>草稿：{"summary":"林舟站在门口望着远处的灯。"}</thinking>')],
      '含 summary 的 JSON 写在了思考里（第 14–40 字），思考结束后什么都没写', NJ],
    ['只有 XML 标签包着的文字，没有 JSON',
      [plain('</thinking>\n<summary>林舟站在门口望着远处的灯。</summary>')],
      '回复里没有 JSON（截掉思考后找不到成对的 { }），正文是带标签的文字（summary×1）；原文里也有 <summary> 标签',
      { ...NJ, '其他标签：': '正文里 summary×1' }],
    ['引号写成了 HTML 转义',
      [plain('</thinking>\n{&quot;summary&quot;:&quot;林舟站在门口望着远处的灯。&quot;}')],
      'JSON 里的英文双引号写成了 HTML 转义 &quot;，JSON 读不了', { ...NJ, 'HTML 转义：': '&quot;×4' }],
    ['JSON 整个被转义成了字符串',
      [plain('</thinking>\n"{\\"summary\\":\\"林舟站在门口望着远处的灯。\\"}"')],
      'JSON 整个被转义了一层（引号前都带反斜杠，像是把 JSON 当成字符串又写了一遍）', NJ],
    ['第一个代码块不是 JSON',
      [plain('</thinking>\n```text\n状态栏\n```\n```json\n{"summary":"林舟站在门口望着远处的灯。"}\n```')],
      '宝书只读了第一个代码块，要的 JSON 不在那里；不读代码块、看整段就能解析（第 37–63 字，里面有 summary）',
      { ...NJ, '代码块：': '2 个，宝书只读第一个' }],
    ['两个 JSON，提取把后面那个也算进去了',
      [plain('</thinking>\n{"summary":"林舟站在门口望着远处的灯。"}\n补充：{"note":1}')],
      '提取到第 53 字的 } 为止，这个 } 在 JSON 后面的文字里；到第 39 字的 } 为止就能解析（从第 13 字开始，里面有 summary）',
      { ...NJ, '语法错误：': '第 41 字：JSON 结束后还有别的内容' }],
    ['中文键名',
      [plain('</thinking>\n{"摘要":"林舟站在门口望着远处的灯。"}')],
      'JSON 能解析，但根对象里没有 summary（写成了中文键名「摘要」）',
      { '失败类型：': '缺/空 summary', '根对象：': '1 个名字不显示的键；summary 没有（写成了中文键名「摘要」）' }],
    ['包了一层',
      [plain('</thinking>\n{"result":{"summary":"林舟站在门口望着远处的灯。"}}')],
      'JSON 能解析，但根对象里没有 summary（写成了 result.summary）',
      { '失败类型：': '缺/空 summary', '根对象：': '键 result；summary 没有（写成了 result.summary）' }],
    ['反斜杠转义不对',
      [plain('</thinking>\n{"summary":"林舟站在门口\\s望着远处的灯。"}')],
      'JSON 第 31 字（summary 的字符串里）：反斜杠后面是英文字母，不是 JSON 认的转义', NJ],
    ['JSON 写到一半，结束原因却是 stop',
      [plain('</thinking>\n{"summary":"林舟站在门口，望着远处的', 'stop', 300)],
      'JSON 没写完就结束了：从第 13 字开始，停在 summary 的字符串中间；但结束原因是 stop，不是输出上限',
      { ...NJ, '没写完：': 'JSON 从第 13 字开始，停在 summary 的字符串中间' }],
    ['length 截断，还在写思考',
      [plain('<thinking>\n先核对开场白……', 'length', 4096)],
      '输出达到上限被截断（结束原因 length，最大输出 4096）：还在写思考（<thinking> 没有闭合），JSON 还没开始',
      { '失败类型：': '明确截断', '回复：': '出错前已收到 19 字、2 行；输出 4096 tokens（最大 4096）' }],
    ['length 截断，接着预填充写思考，没写到 </thinking>',
      [plain('先核对开场白，林舟在门口……', 'length', 4096)],
      '输出达到上限被截断（结束原因 length，最大输出 4096）：还在接着预填充写思考（没写到 </thinking>），JSON 还没开始',
      { '失败类型：': '明确截断' }],
    ['拒答',
      [plain('抱歉，我无法为这段内容生成摘要。')],
      '回复里没有 JSON（找不到成对的 { }）；这段文字像拒答或在复述输出要求',
      { ...NJ, '思考标签：': '无（发了以 <thinking> 开头的预填充，回复里却没有 </thinking>）' }],
  ] as Array<[string, Reply[], string, Record<string, string>]>)('%s', async (_name, list, main, lines) => {
    greeting(); useChannel(); replies(list);
    expect(await summarizeFloor(0)).toBe('failed');
    expect(conclusion()).toBe(main);
    for (const [prefix, text] of Object.entries(lines)) expect(lineOf(prefix), prefix).toBe(text);
    expect(lineOf('楼层：')).toBe('#0（开场白）');
    expect(lineOf('原文：')).toBe('发给模型 106 字（楼层原文 106 字）；标签 details×1、span×1、summary×1；花括号 0、英文双引号 4、反斜杠 0');
    expect(lineOf('请求：')).toMatch(/^消息 \d+ 条（系统 \d+、用户 1、助手 1）；末尾带预填充；提示词约 \d+ 字；最大输出 4096；思考强度 自动（没设）；内容边界没发（设置：自动，DeepSeek 不发）$/);
    expect(lineOf('其他输入：')).toBe('角色卡无；主角设定无；世界书无；任务说明默认');
    expect(lineOf('模板：')).toBe('内置旧版');
    // 行数和每行长度都有上限
    expect(locate().length).toBeLessThanOrEqual(30);
    for (const l of locate()) expect(l.length, l).toBeLessThan(500);
  });

  it('JSON 能解析、summary 也在，校验没过：这时才写「校验」一行', async () => {
    greeting(); useChannel(); replies([plain('</thinking>\n{"summary":"抱歉，我无法为这段内容生成摘要。"}')]);
    await summarizeFloor(0);
    expect(conclusion()).toBe('JSON 和 summary 都在，但没通过校验：summary 像拒答或在复述输出要求');
    expect(lineOf('校验：')).toBe('summary 像拒答或在复述输出要求');
  });

  it('空回复，只有思考内容，输出用满了最大输出', async () => {
    greeting(); useChannel(); replies([json('', 'stop', '想了很多', 4096)]);
    await summarizeFloor(0);
    expect(conclusion()).toBe('回复是空的：服务商只返回了思考内容，正文是空的（输出 4096 tokens）');
    expect(also()).toEqual(['输出 4096 tokens 已经到了最大输出 4096，可能其实被截断了']);
  });

  it('流式没收到 [DONE] 就断了，JSON 没写完', async () => {
    greeting(); useChannel({ stream: true }); replies([sseCut('</thinking>\n{"summary":"林舟站在门口')]);
    await summarizeFloor(0);
    expect(base(shown())).toEqual(viaChannel({ stream: '是', status: '200', failure: '非 JSON' }));
    expect(conclusion()).toBe('JSON 没写完就结束了：从第 13 字开始，停在 summary 的字符串中间；但流没有收到 [DONE] 就断了');
    expect(lineOf('回复：')).toBe('30 字、2 行；流没有收到 [DONE] 就断了');
  });

  it('换了模型、思考强度、自定义参数和排除参数：请求一行照实写，自定义的参数名不显示', async () => {
    settings.apiSettings.summaryMaxRetries = 2;
    greeting();
    useChannel({ model: 'gpt-4o', reasoningEffort: 'high', customBody: 'top_k: 20\nmy_private_param: 1', excludeParams: ['presence_penalty', 'my_private_flag'] } as Partial<ApiChannel>);
    replies([http(503, 'Service Unavailable'), plain('抱歉。'),
      plain('</thinking>\n{"summary":"林舟站在门口望着远处的灯。","npcs":{"add":[{"name":"x","desc":"他说"好", 然后"}]}}')]);
    await summarizeFloor(0);
    expect(lineOf('尝试：')).toBe('共 3 次：第 1 次服务商出错（HTTP 503）；第 2 次解析不出 JSON；第 3 次解析不出 JSON');
    expect(conclusion()).toBe('JSON 第 77 字（npcs.add[0].desc 的字符串里）：英文双引号没有转义，字符串在这里提前结束了；宝书的自动补转义没修好（有的引号后面紧跟英文逗号、冒号或括号，被当成了字符串的结尾），补完后卡在第 82 字');
    expect(lineOf('请求：')).toMatch(/；最大输出 4096；思考强度 high；自定义参数 top_k、另 1 项；排除参数 presence_penalty、另 1 项；内容边界发了（设置：自动，DeepSeek 不发）$/);
    expect(locate().join('\n')).not.toMatch(/my_private/);
  });

  it('思考强度：自定义请求体里另写了、被排除了，都照实际发出的写', async () => {
    greeting(); useChannel({ reasoningEffort: 'high', customBody: 'reasoning_effort: low' } as Partial<ApiChannel>); replies([plain('抱歉。')]);
    await summarizeFloor(0);
    expect(lineOf('请求：')).toMatch(/；思考强度 low（自定义请求体里写的，盖过了设置的 high）；自定义参数 reasoning_effort；/);
    greeting(); useChannel({ reasoningEffort: 'high', excludeParams: ['reasoning_effort'] }); replies([plain('抱歉。')]);
    await summarizeFloor(0);
    expect(lineOf('请求：')).toMatch(/；思考强度 high（被排除，没有发出）；排除参数 reasoning_effort；/);
    greeting(); useChannel({ customBody: 'reasoning_effort: medium' } as Partial<ApiChannel>); replies([plain('抱歉。')]);
    await summarizeFloor(0);
    expect(lineOf('请求：')).toMatch(/；思考强度 medium（写在自定义请求体里）；自定义参数 reasoning_effort；/);
  });

  it('跟随主 API：JSON 写到一半，酒馆不报告结束原因', async () => {
    greeting(); useMainApi(['核对完。</thinking>\n{"summary":"林舟站在门口，望着']);
    await summarizeFloor(0);
    expect(conclusion()).toBe('JSON 没写完就结束了：从第 17 字开始，停在 summary 的字符串中间；主 API 不报告结束原因，多半是到了「跟随主 API 时的最大回复」');
    expect(lineOf('请求：')).toMatch(/^跟随主 API；消息 \d+ 条（系统 \d+、用户 1、助手 1）；末尾带预填充；提示词约 \d+ 字；最大回复 32000；内容边界没发（设置：自动，DeepSeek 不发）$/);
  });

  it('楼层原文清洗时去掉的标签、时间标签，角色卡、主角设定和世界书的结构', async () => {
    const floorText = '<thinking>想法</thinking><bbs_start>雨夜</bbs_start><b>林舟</b>站在门口。<bbs_end>深夜</bbs_end><aftertalk>札记</aftertalk>';
    useChat([user('走吧。'), ai(floorText)], {
      characterId: 0, characters: [{ description: '<card>卡</card>' }],
      substituteParams: (text: string) => (text === '{{persona}}' ? '<p>主角</p>' : text),
      getWorldInfoPrompt: async () => ({ worldInfoBefore: '<lore>设定</lore>' }),
    });
    useChannel(); replies([plain('抱歉。')]);
    await summarizeFloor(1);
    expect(lineOf('原文：')).toMatch(/^发给模型 \d+ 字（楼层原文 \d+ 字）；标签 [^；]+；清洗时去掉了 [^；]*aftertalk×1[^；]*；花括号 0、英文双引号 0、反斜杠 0；有时间标签$/);
    expect(lineOf('其他输入：')).toBe('角色卡 19 字（标签 card×1）；主角设定 9 字（标签 p×1）；世界书 15 字（标签 lore×1）；任务说明默认');
    expect(lineOf('楼层：')).toBe('#1，连同前面 1 条用户发言');
  });
});

describe('跟随主 API 时的诊断', () => {
  it('聊天补全：模型取酒馆当前的模型，流式、状态码、结束原因酒馆不给，写「未知」', async () => {
    story(); useMainApi(['抱歉，无法完成。']);
    await summarizeFloor(1);
    expect(generateRaw).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(base(shown())).toEqual(viaChannel({ model: 'deepseek-reasoner', api: '主 API', stream: UNKNOWN, failure: '非 JSON' }));
  });

  it('空回复', async () => {
    story(); useMainApi(['']);
    await summarizeFloor(1);
    expect(base(shown())).toEqual(viaChannel({ model: 'deepseek-reasoner', api: '主 API', stream: UNKNOWN, failure: '空回复' }));
    expect(conclusion()).toBe('回复是空的');
  });

  it('文本补全等接口：拿到的是连接状态文字，模型写「未知」', async () => {
    useChat([user('出发吧。'), ai('林舟推开门，雨已经停了。')], { mainApi: 'textgenerationwebui', onlineStatus: 'Mistral-Nemo-12B' });
    useMainApi(['{"stateChanges":[]}']);
    await summarizeFloor(1);
    expect(base(shown())).toEqual(viaChannel({ model: UNKNOWN, api: '主 API', stream: UNKNOWN, failure: '缺/空 summary' }));
  });
});

describe('较早楼层合并摘要的诊断', () => {
  beforeEach(() => {
    Object.assign(settings.apiSettings, { batchFullRecent: 0, batchMaxFloors: 10 });
  });
  const chatOf = (n: number) => Array.from({ length: n }, (_, i) => [user(`第${i}层用户发言。`), ai(`第${i}层正文。`)]).flat();
  const isLite = (body: any) => body.messages.some((m: { content: string }) => m.content.includes('【合并摘要的事实整理与核查】'));

  it('合并请求被拦截：停下时显示这次合并请求的诊断', async () => {
    useChat(chatOf(4)); useChannel(); replies(body => (isLite(body) ? json('', 'content_filter') : json(ok('逐层摘要。'))));
    expect(await batchBackfill({ lite: true })).toMatchObject({ done: 0 });
    expect(engineState.lastError).toContain('合并摘要未完成');
    expect(base(shown())).toEqual(viaChannel({ status: '200', finishReason: 'content_filter', failure: '明确拒答' }));
    expect(conclusion()).toBe('服务商的内容审核拦下了这次回复（结束原因 content_filter）');
    expect(lineOf('楼层：')).toMatch(/^#1–#7（合并摘要 4 层）$/);
    expect(lineOf('模板：')).toBeUndefined();
  });

  it('合并没通过校验会拆小重试，补完后没有报错也没有诊断', async () => {
    useChat(chatOf(4)); useChannel(); replies(body => (isLite(body) ? json('合并不了。') : json(ok('逐层摘要。'))));
    expect(await batchBackfill({ lite: true })).toMatchObject({ done: 4 });
    expect(engineState.lastError).toBe('');
    expect(shown()).toBeNull();
  });

  it('拆到逐层后仍失败：显示最后那层的诊断', async () => {
    useChat(chatOf(4)); useChannel(); replies(body => (isLite(body) ? json('合并不了。') : json('{"stateChanges":[]}')));
    await batchBackfill({ lite: true });
    expect(engineState.lastError).toContain('摘要未保存');
    expect(base(shown())).toEqual(viaChannel({ status: '200', finishReason: 'stop', failure: '缺/空 summary' }));
  });

  it('重试前的核对没通过（这期间正文改了）：没有发出的那次不留诊断，也不借用上一次的', async () => {
    settings.apiSettings.summaryMaxRetries = 1;
    const chat = useChat(chatOf(4)); useChannel();
    replies(body => {
      chat[1].mes = '第0层正文（改过）。';
      return isLite(body) ? json('合并不了。') : json(ok('逐层摘要。'));
    });
    await batchBackfill({ lite: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(engineState.lastError).toContain('发生变化');
    expect(shown()).toBeNull();
  });
});

describe('记录本身：照原样交回结果和错误', () => {
  const sender = { mainApi: false, model: 'deepseek-chat', contentBoundary: false };
  const messages = [{ role: 'system' as const, content: '说明' }, { role: 'user' as const, content: '材料' }, { role: 'assistant' as const, content: '<thinking>' }];
  /** 走一遍记录：发请求、观察到的情况、解析报错，最后挂到错误上 */
  function capture(kind: 'floor' | 'lite', floors: number[], reply: string, error: Error, source: Record<string, unknown> = {}) {
    const c = startSummaryDiagnostic(sender, kind, { floors, ...source });
    c.begin();
    const observe = c.request(messages);
    observe({ stream: false, sent: { messages: 3, prefill: true, maxTokens: 4096, params: [], excluded: [], effort: '', effortSent: '' } });
    observe({ stream: false, status: 200 });
    observe({ stream: false, status: 200, finishReason: 'stop', outputTokens: 30 });
    const parse = c.parse(() => { throw error; });
    let thrown: unknown;
    try { parse(reply, true); } catch (e) { thrown = e; }
    expect(thrown).toBe(error);
    c.attach(error);
    rememberSummaryDiagnostic(error, error.message);
    return summaryDiagnosticFor(error.message)!;
  }

  it('发送和解析：成功时原样返回，失败时抛出的还是同一个错误', async () => {
    const c = startSummaryDiagnostic(sender, 'floor', { floors: [1] });
    c.begin();
    c.request(messages);
    await expect(c.sent(Promise.resolve('回复'))).resolves.toBe('回复');
    const failure = apiFailure('server', '服务商出错', '', { status: 503 });
    await expect(c.sent(Promise.reject(failure))).rejects.toBe(failure);
    expect(c.parse(raw => raw.length)('abc', true)).toBe(3);
    const odd = { not: 'an error' };
    expect(c.attach(odd)).toBe(odd);
    expect(c.attach('字符串')).toBe('字符串');
    expect(c.attach(null)).toBeNull();
  });

  it('合并摘要：floors 缺了哪几层、重复、空的', () => {
    const d = capture('lite', [1, 3, 5, 7], '{"floors":[{"floor":1,"summary":"甲"},{"floor":1,"summary":"乙"},{"floor":3,"summary":""}]}',
      new SummaryResponseError('漏掉了楼层 #5、#7'));
    expect(d.failure).toBe('未知');
    expect(d.locate[0]).toBe('结论：JSON 能解析，floors 有 3 条，但缺了 #5、#7，1 条是重复的楼层，1 层的 summary 是空的');
    expect(d.locate).toContain('楼层：#1–#7（合并摘要 4 层）');
    expect(d.locate).toContain('校验：floors 漏写了楼层');
    expect(d.locate).toContain('根对象：键 floors；floors 3 条（缺了 #5、#7，1 条是重复的楼层，1 层的 summary 是空的）');
  });

  it('合并摘要：没有 floors', () => {
    const d = capture('lite', [0, 2], '{"summary":"甲"}', new SummaryResponseError('结果必须是一个 JSON 对象，根键 floors 为数组。'));
    expect(d.locate[0]).toBe('结论：JSON 能解析，但根对象里没有 floors（根对象：键 summary）');
    expect(d.locate).toContain('楼层：#0–#2（合并摘要 2 层，含开场白）');
  });

  it('读材料出错时少那一项，其他照常', () => {
    const d = capture('floor', [1], '抱歉。', new SummaryResponseError('摘要结果必须是根对象，且包含非空字符串 summary。'), {
      texts: () => { throw new Error('读不到'); },
      inputs: () => { throw new Error('读不到'); },
    });
    // 只有「抱歉。」两个字不算拒答口吻（和摘要校验同一套窄规则）
    expect(d.locate[0]).toBe('结论：回复里没有 JSON（找不到成对的 { }）');
    expect(d.locate.some(l => l.startsWith('原文：'))).toBe(false);
    expect(d.locate).toContain('其他输入：任务说明默认');
  });

  it('分析本身出错时：白名单几项照常，定位只剩一句说明；摘要的报错照旧', async () => {
    story(); useChannel(); replies([json('抱歉。')]);
    vi.spyOn(anatomy, 'analyzeReply').mockImplementation(() => { throw new Error('分析出错'); });
    expect(await summarizeFloor(1)).toBe('failed');
    expect(engineState.lastError).toContain('楼层 #1 摘要未保存');
    expect(base(shown())).toEqual(viaChannel({ status: '200', finishReason: 'stop', failure: '非 JSON' }));
    expect(locate()).toEqual(['结论：整理定位信息时出错，只有上面几项']);
  });
});

describe('切换聊天', () => {
  it('切走后诊断清掉；切回来也不恢复（报错卡本身照旧）', async () => {
    story(); useChannel(); replies([json('抱歉。')]);
    await summarizeFloor(1);
    const message = engineState.lastError;
    expect(shown()).not.toBeNull();
    chatId = 'other-chat';
    switchChat();
    expect(engineState.lastError).toBe(message);
    expect(shown()).toBeNull();
    chatId = 'diag-chat';
    switchChat();
    expect(shown()).toBeNull();
  });

  it('请求发出后换了聊天：之后才到的失败不带诊断', async () => {
    story(); useChannel();
    let release!: (response: Response) => void;
    fetchMock.mockImplementation(() => new Promise<Response>(resolve => { release = resolve; }));
    const run = summarizeFloor(1);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    switchChat();
    release(json('抱歉。')());
    expect(await run).toBe('failed');
    expect(engineState.lastError).toContain('楼层 #1 摘要未保存');
    expect(shown()).toBeNull();
  });

  it('换到新聊天后的失败照常有自己的诊断', async () => {
    story(); useChannel(); replies([json('抱歉。')]);
    await summarizeFloor(1);
    switchChat();
    useChat([user('新的聊天。'), ai('另一段故事。')]); useChannel({ model: 'deepseek-reasoner' }); replies([json('', 'length')]);
    await summarizeFloor(1);
    expect(base(shown())).toEqual(viaChannel({ model: 'deepseek-reasoner', status: '200', finishReason: 'length', failure: '明确截断' }));
  });

  it('报错换成别的原因（没有发请求）时不留旧诊断', async () => {
    story(); useChannel(); replies([json('抱歉。')]);
    await summarizeFloor(1);
    expect(shown()).not.toBeNull();
    vi.spyOn(settings, 'getChannelForTask').mockReturnValue(null);
    vi.spyOn(client, 'mainApiAvailable').mockReturnValue(false);
    await summarizeFloor(1);
    expect(engineState.lastError).toContain('还没有可用的 API');
    expect(shown()).toBeNull();
  });
});

describe('脱敏、不保存、不上传', () => {
  const MARK = /SECRET|secret-relay|林舟|雨|口袋|csrf|Authorization|Bearer|chat-id/i;

  it('诊断里没有地址、密钥、请求头、请求体参数、提示词、正文、思考、原始回复、报错原文和聊天标识', async () => {
    chatId = 'chat-id-SECRET-0001';
    useChat([user('林舟把 SECRET-STORY 藏进了口袋。'), ai('雨还在下，SECRET-FLOOR 的灯亮着。')],
      { getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'csrf-SECRET-token' }) });
    const secretChannel = {
      url: 'https://secret-relay.example/v1/SECRET-PATH', key: 'sk-SECRET-KEY-0000',
      customHeaders: 'X-Secret-Header: SECRET-HEADER-VALUE', customBody: 'secret_param: SECRET-BODY-VALUE',
    } as Partial<ApiChannel>;
    settings.apiSettings.summaryMaxRetries = 1;
    useChannel(secretChannel);
    const providerError = http(503, 'Service Unavailable', '{"error":{"message":"SECRET-PROVIDER-ERROR invalid key sk-SECRET-KEY-0000"}}');
    const rawReply = json('抱歉 SECRET-REPLY，我在 #1 楼看到了林舟的口袋。', 'stop', 'SECRET-REASONING 想一想');
    // 先是服务商报错、再是不合格的回复；反过来再来一次，最后失败的是服务商报错
    for (const [list, expected] of [
      [[providerError, rawReply], { status: '200', finishReason: 'stop', failure: '非 JSON' }],
      [[rawReply, providerError], { status: '503', failure: '未知' }],
    ] as Array<[Reply[], Partial<Base>]>) {
      fetchMock.mockReset();
      replies(list);
      await summarizeFloor(1);
      // 请求里确实带着这些内容，诊断里没有
      const sent = JSON.stringify(fetchMock.mock.calls.map(([url, init]) => [url, init.headers, init.body]));
      for (const secret of ['SECRET-STORY', 'SECRET-FLOOR', 'csrf-SECRET-token', 'SECRET-HEADER-VALUE', 'SECRET-BODY-VALUE', 'secret-relay', 'sk-SECRET-KEY-0000']) {
        expect(sent).toContain(secret);
      }
      const snapshot = shown()!;
      expect(base(snapshot)).toEqual(viaChannel(expected));
      expect(Object.keys(snapshot).sort()).toEqual(['api', 'failure', 'finishReason', 'locate', 'model', 'plugin', 'status', 'stream', 'tavern']);
      expect(snapshot.locate.length).toBeGreaterThan(3);
      expect(formatSummaryDiagnostic(snapshot)).not.toMatch(MARK);
      expect(JSON.stringify(snapshot)).not.toMatch(MARK);
    }
  });

  it('定位里也没有原文：思考、JSON 的值、中文键名、标签属性值、代码块语言、楼层原文、角色卡、主角设定和世界书都只剩结构', async () => {
    useChat([user('林舟：SECRET-USER'), ai('<span title="SECRET-TITLE">林舟</span>在雨里。"SECRET-QUOTE" {SECRET-BRACE}\n<状态 值="SECRET-STATUS">口袋</状态>')], {
      characterId: 0, characters: [{ description: '<卡片 名="SECRET-CARD">林舟</卡片>' }],
      substituteParams: (text: string) => (text === '{{persona}}' ? '<persona-x note="SECRET-PERSONA">林舟</persona-x>' : text),
      getWorldInfoPrompt: async () => ({ worldInfoBefore: '<lore name="SECRET-LORE">林舟的口袋</lore>' }),
    });
    useChannel({ model: 'gpt-4o' });
    const retried = [
      plain('SECRET-PRE 林舟</thinking>\n{"summary":"林舟 SECRET-VALUE<br>\n口袋","SECRET-KEY":"x","林舟":"雨"}'),
      plain('</thinking>\n```SECRETLANG\nSECRET-FENCE 林舟\n```\n{"summary":"林舟"}'),
      plain('</thinking>\n{&quot;summary&quot;:&quot;SECRET-ENTITY 林舟&quot;}'),
      plain('</thinking>\n{"summary":"林舟<font color="SECRET-COLOR", size="2">雨</font>"}'),
      plain('</thinking>\n{"摘要":"SECRET-CN-KEY 林舟","result":{"summary":"口袋 SECRET-NESTED"}}'),
    ];
    const unclosed = plain('<thinking>SECRET-THINK 林舟 {"summary":"SECRET-IN-THINK 林舟"}');
    const truncated = plain('</thinking>\n<summary>林舟 SECRET-XML 口袋</summary>\n补充 SECRET-AFTER', 'length', 4096);
    // 能重试的几种先来一遍；最后是没闭合的思考，按截断处理，不再重试
    settings.apiSettings.summaryMaxRetries = 9;
    replies([...retried, unclosed]);
    await summarizeFloor(1);
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(lineOf('尝试：')).toMatch(/^共 6 次：/);
    expect(lineOf('其他输入：')).toMatch(/^角色卡 \d+ 字（标签 [^）]+）；主角设定 \d+ 字（标签 persona-x×1）；世界书 \d+ 字（标签 lore×1）；任务说明默认$/);
    const snapshot = shown()!;
    expect(formatSummaryDiagnostic(snapshot)).not.toMatch(MARK);
    expect(JSON.stringify(snapshot)).not.toMatch(MARK);
    // 每一种回复单独作为最后一次再看一遍
    settings.apiSettings.summaryMaxRetries = 0;
    for (const reply of [...retried, unclosed, truncated]) {
      replies([reply]);
      await summarizeFloor(1);
      const one = shown()!;
      expect(one.locate.length).toBeGreaterThan(3);
      expect(formatSummaryDiagnostic(one)).not.toMatch(MARK);
      expect(JSON.stringify(one)).not.toMatch(MARK);
    }
  });

  it('不写进聊天、元数据和设置；除了原有的摘要请求不发别的请求', async () => {
    settings.apiSettings.summaryMaxRetries = 1;
    story(); useChannel(); replies([json('{"stateChanges":[]}'), json('抱歉。')]);
    await summarizeFloor(1);
    const text = formatSummaryDiagnostic(shown()!);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.every(([url]) => url === GENERATE_URL)).toBe(true);
    const stored = JSON.stringify([ctx.chat, ctx.chatMetadata, settings.apiSettings,
      vi.mocked(ctx.saveChat).mock.calls, vi.mocked(ctx.saveMetadataDebounced).mock.calls, vi.mocked(notices.toast).mock.calls]);
    for (const piece of ['棱镜宝书摘要诊断', '失败类型', '缺/空 summary', '非 JSON', '"failure"', '"finishReason"', '—— 定位 ——', '结论：', '"locate"']) {
      expect(stored).not.toContain(piece);
    }
    expect(text).toContain('失败类型：非 JSON');
    expect(text).toContain('—— 定位 ——');
  });

  it('诊断的代码里没有网络、存储和日志调用', () => {
    for (const file of ['./summaryDiagnostic.ts', './replyAnatomy.ts', '../pages/summary/FailureDiagnostic.vue']) {
      const source = readFileSync(new URL(file, import.meta.url), 'utf8');
      for (const pattern of [/\bfetch\s*\(/, /XMLHttpRequest/, /sendBeacon/, /WebSocket/, /EventSource/, /localStorage/, /sessionStorage/, /indexedDB/,
        /saveSettings/, /saveChat/, /saveMetadata/, /chatMetadata/, /extension_?[sS]ettings/, /console\./, /postMessage/, /document\.cookie/]) {
        expect(source, `${file} ${pattern}`).not.toMatch(pattern);
      }
    }
  });
});
