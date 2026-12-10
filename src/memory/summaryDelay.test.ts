import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import * as settings from '@/api/settings';
import * as context from '@/st/context';
import * as client from '@/api/client';
import * as notices from '@/st/toast';
import { SUMMARY_DELAY_KEY, type ApiChannel } from '@/api/settings';
import type { STContext, STMessage } from '@/st/context';
import { bindEngine, currentSummaryPromise, engineState, handleGenerationIntercept, holesExceptLast, prevAiFloor, summarizeFloor } from './engine';
import { refreshInjection } from './inject';
import { derivedMeta, memory, recomputeDerived } from './store';
import { markRegenerating } from './timeTag';
import { createEmptyMemory, type LeafExtra } from './types';

// 「延后摘要」:自动摘要每次要写的那条回复往前挪几条。按酒馆的事件顺序模拟发消息和生成(用户消息渲染 → 生成开始 →
// 拦截器 → 回复写入、渲染 → 生成结束),核对哪一条回复在什么时候写摘要、什么算漏摘,以及当前状态放在提示词的哪里。
const saved = JSON.stringify(settings.apiSettings);
const channel: ApiChannel = {
  id: 'delay', name: '摘要渠道', url: 'https://relay.example/v1', key: 'k', model: 'm', temperature: 1,
  maxTokens: 4096, timeoutSec: 60, stream: false, prefill: false, excludeParams: [], reasoningEffort: '',
};
// 回复都带时间标签:开场白有标签时不走「开场白先摘」的特例,单独一组测没有标签的开场白
const timed = (n: number, text: string) => `<bbs_start>1998/3/${n} 09:00</bbs_start>\n${text}\n<bbs_end>1998/3/${n} 10:00</bbs_end>`;
const ai = (n: number, extra: Record<string, unknown> = {}): STMessage => ({ name: '角色', is_user: false, is_system: false, mes: timed(n, `第 ${n} 条回复的正文。`), extra });
const user = (text: string): STMessage => ({ name: '林舟', is_user: true, is_system: false, mes: text, extra: {} });
const leaf = (id: string): LeafExtra => ({ id, text: `${id} 的摘要`, delta: {}, createdAt: 0, swipe: 0, v: 1 });
const ok = (summary: string) => JSON.stringify({ summary, stateChanges: [] });

const handlers = new Map<string, Set<(...args: any[]) => void>>();
const eventNames = ['USER_MESSAGE_RENDERED', 'GENERATION_STARTED', 'GENERATION_ENDED', 'GENERATION_STOPPED', 'CHARACTER_MESSAGE_RENDERED',
  'MESSAGE_SWIPED', 'MESSAGE_EDITED', 'MESSAGE_DELETED', 'CHAT_CHANGED'];
const emit = (name: string, ...args: unknown[]) => handlers.get(name)?.forEach(fn => fn(...args));
const slots = new Map<string, { value: string; depth: number }>();
const body = { dataset: {} as Record<string, string> };
let chatId = 'delay-test';
let toolCalls = false;
const ctx = {
  chat: [] as STMessage[], name1: '林舟', name2: '角色', getCurrentChatId: () => chatId, chatMetadata: {} as Record<string, unknown>,
  isToolCallingSupported: () => toolCalls,
  saveChat: vi.fn().mockResolvedValue(undefined), saveMetadataDebounced: vi.fn(),
  setExtensionPrompt: (key: string, value: string, _position: number, depth: number) => { slots.set(key, { value, depth }); },
  eventTypes: Object.fromEntries(eventNames.map(name => [name, name])),
  eventSource: {
    on: (name: string, fn: (...args: any[]) => void) => { if (!handlers.has(name)) handlers.set(name, new Set()); handlers.get(name)!.add(fn); },
    off: (name: string, fn: (...args: any[]) => void) => handlers.get(name)?.delete(fn),
  },
} as unknown as STContext;
let chat: STMessage[];
let send: MockInstance<typeof client.requestCompletion>;
let channelFor: MockInstance<typeof settings.getChannelForTask>;

/** 等定时器和在飞的摘要都走完。 */
async function settle() {
  for (let i = 0; i < 8; i++) {
    await vi.advanceTimersByTimeAsync(600);
    const run = currentSummaryPromise();
    if (run) await run;
  }
}
/** 有摘要的 AI 楼(聊天里的下标)。 */
const summarized = () => chat.flatMap((m, i) => (!m.is_user && m.extra?.bbs_leaf ? [i] : []));
/** 摘要请求里写的是哪一条回复(按正文里的「第 N 条回复」认)。 */
const requestedReplies = () => send.mock.calls.map(call => {
  const text = JSON.stringify(call[1]);
  const all = [...text.matchAll(/第 (\d+) 条回复的正文/g)].map(m => Number(m[1]));
  return all[all.length - 1];
});
const stateDepth = () => slots.get('baibai_book_memory_state')?.depth;
/** 摘要模型平时的回复:按请求里最后出现的那条回复写一句摘要。 */
const answerSummary: typeof client.requestCompletion = async (_channel, messages) => {
  const all = [...JSON.stringify(messages).matchAll(/第 (\d+) 条回复的正文/g)];
  return ok(`第 ${all[all.length - 1]?.[1] ?? '?'} 条回复的摘要。`);
};
let replyNo = 0;
/**
 * 发一条消息并生成一条回复。返回拦截器的结论和放行前、生成期间一共请求了几次摘要。
 * stream 无关紧要:这里只看摘要的时机,用非流式的事件顺序(回复渲染在先、生成结束在后)。
 */
async function round(options: { type?: string } = {}) {
  const type = options.type ?? 'normal';
  const before = send.mock.calls.length;
  chat.push(user(`第 ${replyNo + 1} 句。`));
  emit('USER_MESSAGE_RENDERED');
  emit('GENERATION_STARTED', type, {}, false);
  const abort = vi.fn();
  const intercepted = await handleGenerationIntercept(type, abort);
  if (intercepted) { await settle(); return { intercepted, aborted: abort.mock.calls.length > 0, requests: send.mock.calls.length - before }; }
  replyNo += 1;
  chat.push(ai(replyNo));
  emit('CHARACTER_MESSAGE_RENDERED', chat.length - 1, type);
  emit('GENERATION_ENDED', chat.length);
  await settle();
  return { intercepted, aborted: false, requests: send.mock.calls.length - before };
}
/** 开场白(第 1 条回复)加上已经聊过的 n-1 轮,都没有摘要。 */
function startWith(replies: number) {
  chat.length = 0;
  chat.push(ai(1));
  for (let n = 2; n <= replies; n++) chat.push(user(`第 ${n - 1} 句。`), ai(n));
  replyNo = replies;
  recomputeDerived();
}
/** 第 n 条回复在聊天里的下标(开场白是第 1 条,下标 0)。 */
const at = (n: number) => (n - 1) * 2;

beforeAll(() => {
  vi.stubGlobal('document', { body });
  vi.spyOn(context, 'getContext').mockImplementation(() => ctx);
  vi.spyOn(context, 'getCheckWorldInfo').mockResolvedValue(null);
  vi.spyOn(settings, 'engineActiveHere').mockReturnValue(true);
  channelFor = vi.spyOn(settings, 'getChannelForTask').mockReturnValue(channel);
  vi.spyOn(notices, 'toast').mockImplementation(() => {});
  send = vi.spyOn(client, 'requestCompletion');
  bindEngine();
});
beforeEach(() => {
  vi.useFakeTimers();
  delete body.dataset.generating;
  Object.assign(memory, createEmptyMemory());
  Object.assign(settings.apiSettings, {
    summaryOnlyMode: false, verbosity: 'detailed', summaryMaxRetries: 0, leafBatchThreshold: 100, autoSummaryEnabled: true,
    summarizeOnReplyEnd: false, summaryDelayFloors: 0, keepRecent: 4, npcEnrichAuto: false,
  });
  Object.assign(settings.apiSettings.prompts, { summary: '', resummary: '', resummary2: '' });
  settings.apiSettings.vector.enabled = false;
  chat = [];
  Object.assign(ctx, { chat, chatMetadata: {}, streamingProcessor: undefined });
  channelFor.mockReturnValue(channel);
  send.mockReset();
  send.mockImplementation(answerSummary);
  vi.mocked(notices.toast).mockClear();
  vi.mocked(ctx.saveMetadataDebounced).mockClear();
  slots.clear();
  replyNo = 0;
  chatId = 'delay-test';
  toolCalls = false;
  markRegenerating(null);
  recomputeDerived();
  Object.assign(engineState, { lastError: '', lastFailure: null });
});
afterEach(async () => {
  await settle();
  vi.clearAllTimers(); vi.useRealTimers();
});
afterAll(() => {
  Object.assign(settings.apiSettings, JSON.parse(saved));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('延后摘要的设置', () => {
  it('只认 0–2 的整数，缺失或非法时按 0（不延后）', () => {
    expect(settings.SUMMARY_DELAY_MAX).toBe(2);
    for (const [value, expected] of [[undefined, 0], [null, 0], ['1', 0], [Number.NaN, 0], [-1, 0], [0, 0], [1, 1], [1.9, 1], [2, 2], [3, 2], [99, 2]] as const) {
      expect(settings.normalizeSummaryDelay(value), String(value)).toBe(expected);
    }
    expect(settings.normalizeApiSettings(null).summaryDelayFloors).toBe(0);
    expect(settings.normalizeApiSettings({ keepRecent: 3 }).summaryDelayFloors).toBe(0);
    expect(settings.normalizeApiSettings({ summaryDelayFloors: '2' }).summaryDelayFloors).toBe(0);
    expect(settings.normalizeApiSettings({ summaryDelayFloors: 2 }).summaryDelayFloors).toBe(2);
    expect(settings.normalizeApiSettings({ summaryDelayFloors: 7 }).summaryDelayFloors).toBe(2);
  });

  it('往前数第几条回复', () => {
    startWith(3);
    expect(prevAiFloor(chat, false)).toBe(at(3));
    expect(prevAiFloor(chat, true)).toBe(at(2));
    expect(prevAiFloor(chat, false, 1)).toBe(at(2));
    expect(prevAiFloor(chat, true, 1)).toBe(at(1));
    expect(prevAiFloor(chat, false, 2)).toBe(at(1));
    expect(prevAiFloor(chat, false, 3)).toBe(-1);
    expect(prevAiFloor(chat, true, 2)).toBe(-1);
  });
});

describe('发消息时写摘要（副 API 渠道）', () => {
  it('不延后（默认）：第 2 条回复开始生成时写第 1 条回复的摘要，之后每轮写上一条', async () => {
    startWith(1);
    expect((await round()).requests).toBe(1);
    expect(requestedReplies()).toEqual([1]);
    expect((await round()).requests).toBe(1);
    expect(requestedReplies()).toEqual([1, 2]);
    expect(summarized()).toEqual([at(1), at(2)]);
    // 不延后的聊天不在元数据里留记录
    expect(ctx.chatMetadata).toEqual({});
    expect(ctx.saveMetadataDebounced).not.toHaveBeenCalled();
  });

  it('延后 1 条：第 3 条回复开始生成时才写第 1 条的，之后每轮写再往前一条；不拦截、不提示', async () => {
    settings.apiSettings.summaryDelayFloors = 1;
    startWith(1);
    const first = await round();   // 生成第 2 条回复
    expect(first).toEqual({ intercepted: false, aborted: false, requests: 0 });
    expect(summarized()).toEqual([]);
    const second = await round();  // 生成第 3 条回复
    expect(second).toEqual({ intercepted: false, aborted: false, requests: 1 });
    expect(requestedReplies()).toEqual([1]);
    expect(summarized()).toEqual([at(1)]);
    const third = await round();   // 生成第 4 条回复
    expect(third.requests).toBe(1);
    expect(requestedReplies()).toEqual([1, 2]);
    expect(summarized()).toEqual([at(1), at(2)]);
    // 最近两条没有摘要是按设置先不写,列在「未摘要楼层」里,但不算漏摘
    expect(derivedMeta.pendingFloors).toEqual([at(3), at(4)]);
    expect(holesExceptLast(chat)).toEqual([]);
    expect(notices.toast).not.toHaveBeenCalled();
    expect(engineState.lastError).toBe('');
  });

  it('延后 2 条：第 4 条回复开始生成时才写第 1 条的', async () => {
    settings.apiSettings.summaryDelayFloors = 2;
    startWith(1);
    expect((await round()).requests).toBe(0);
    expect((await round()).requests).toBe(0);
    expect(summarized()).toEqual([]);
    expect(await round()).toEqual({ intercepted: false, aborted: false, requests: 1 });
    expect(requestedReplies()).toEqual([1]);
    expect((await round()).requests).toBe(1);
    expect(requestedReplies()).toEqual([1, 2]);
    expect(derivedMeta.pendingFloors).toEqual([at(3), at(4), at(5)]);
    expect(holesExceptLast(chat)).toEqual([]);
  });

  it('延后的聊天在元数据里记下延后的条数，只写一次', async () => {
    settings.apiSettings.summaryDelayFloors = 2;
    startWith(1);
    await round();
    expect(ctx.chatMetadata[SUMMARY_DELAY_KEY]).toBe(2);
    expect(ctx.saveMetadataDebounced).toHaveBeenCalledTimes(1);
    await round();
    expect(ctx.saveMetadataDebounced).toHaveBeenCalledTimes(1);
  });

  it('自动摘要关着时不写摘要，也不拦截', async () => {
    Object.assign(settings.apiSettings, { summaryDelayFloors: 1, autoSummaryEnabled: false });
    startWith(4);
    expect(await round()).toEqual({ intercepted: false, aborted: false, requests: 0 });
    expect(summarized()).toEqual([]);
  });
});

describe('什么算漏摘', () => {
  it('延后 1 条：再往前的一条没写时，先补上它再放行，并接着写这一轮到期的那条', async () => {
    settings.apiSettings.summaryDelayFloors = 1;
    startWith(4);                          // 第 1–4 条都没有摘要:第 3、4 条按设置先不写,第 1、2 条里第 2 条是这一轮到期的,第 1 条是漏的
    chat[at(1)].extra = {};                // (本来就没有)
    expect(holesExceptLast(chat)).toEqual([at(1), at(2)]);
    chat[at(1)].extra = { bbs_leaf: leaf('L1') };
    recomputeDerived();
    expect(holesExceptLast(chat)).toEqual([at(2)]);
    // 发第 5 条回复的消息:第 2 条是唯一的缺口(上一轮没写成),补上它;这一轮到期的第 3 条随后在后台写
    const result = await round();
    expect(result.intercepted).toBe(false);
    expect(requestedReplies()).toEqual([2, 3]);
    expect(summarized()).toEqual([at(1), at(2), at(3)]);
  });

  it('延后 1 条：再往前缺两条时拦截，不自动补（聊天没有按更大的延后运行过）', async () => {
    settings.apiSettings.summaryDelayFloors = 1;
    startWith(5);
    chat[at(1)].extra = { bbs_leaf: leaf('L1') };
    recomputeDerived();
    expect(holesExceptLast(chat)).toEqual([at(2), at(3)]);
    const result = await round();
    expect(result).toEqual({ intercepted: true, aborted: true, requests: 0 });
    expect(summarized()).toEqual([at(1)]);
  });

  it('不延后时，只有最后一条回复可以没有摘要（原来的规则）', () => {
    startWith(3);
    expect(holesExceptLast(chat)).toEqual([at(1), at(2)]);
    settings.apiSettings.summaryDelayFloors = 1;
    expect(holesExceptLast(chat)).toEqual([at(1)]);
    settings.apiSettings.summaryDelayFloors = 2;
    expect(holesExceptLast(chat)).toEqual([]);
  });
});

describe('翻页和重新生成', () => {
  it('延后 1 条：翻页重新生成最新回复时不请求摘要，也不拦截', async () => {
    settings.apiSettings.summaryDelayFloors = 1;
    startWith(1);
    await round(); await round(); await round();   // 第 2–4 条回复;第 1、2 条已有摘要
    send.mockClear();
    const last = chat[chat.length - 1];
    emit('GENERATION_STARTED', 'swipe', {}, false);
    const abort = vi.fn();
    expect(await handleGenerationIntercept('swipe', abort)).toBe(false);
    last.mes = timed(4, '第 4 条回复的正文。（换了一页）'); last.swipe_id = 1;
    emit('CHARACTER_MESSAGE_RENDERED', chat.length - 1, 'swipe');
    emit('GENERATION_ENDED', chat.length);
    await settle();
    expect(abort).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(summarized()).toEqual([at(1), at(2)]);
  });

  it('延后 1 条：删掉最新一轮重来，已有的摘要一条都不作废', async () => {
    settings.apiSettings.summaryDelayFloors = 1;
    startWith(1);
    await round(); await round(); await round();   // 第 2–4 条回复;第 1、2 条已有摘要
    chat.length -= 2;                              // 删掉第 4 条回复和它前面的用户消息
    replyNo = 3;
    emit('MESSAGE_DELETED'); await settle();
    expect(summarized()).toEqual([at(1), at(2)]);
    send.mockClear();
    const again = await round();                   // 重新生成第 4 条回复:到期的第 2 条已经写过
    expect(again).toEqual({ intercepted: false, aborted: false, requests: 0 });
  });
});

describe('重新生成、手动补摘之后接着聊', () => {
  it('延后 1 条：点「重新生成」重写最新回复时不请求摘要，也不拦截', async () => {
    settings.apiSettings.summaryDelayFloors = 1;
    startWith(1);
    await round(); await round(); await round();   // 第 2–4 条回复;第 1、2 条已有摘要
    send.mockClear();
    // 酒馆的顺序:生成开始(末尾还是要重写的那条回复)→ 删掉它 → 拦截器 → 新回复
    emit('GENERATION_STARTED', 'regenerate', {}, false);
    chat.pop();
    emit('MESSAGE_DELETED');
    const abort = vi.fn();
    expect(await handleGenerationIntercept('regenerate', abort)).toBe(false);
    chat.push(ai(4));
    emit('CHARACTER_MESSAGE_RENDERED', chat.length - 1, 'regenerate');
    emit('GENERATION_ENDED', chat.length);
    await settle();
    expect(abort).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(summarized()).toEqual([at(1), at(2)]);
  });

  it('延后 1 条：手动把最近的回复也补摘了，之后接着聊不重复请求，到期的照常写', async () => {
    settings.apiSettings.summaryDelayFloors = 1;
    startWith(1);
    await round(); await round();                  // 第 2、3 条回复;第 1 条已有摘要
    expect(await summarizeFloor(at(2))).toBe('done');
    expect(await summarizeFloor(at(3))).toBe('done');
    expect(summarized()).toEqual([at(1), at(2), at(3)]);
    refreshInjection();
    expect(stateDepth()).toBe(1);                  // 最新一条也有摘要:状态放在它之后
    send.mockClear();
    expect((await round()).requests).toBe(0);      // 第 4 条回复开始生成:到期的是第 2 条,已经有了
    expect((await round()).requests).toBe(0);      // 第 5 条回复:到期的第 3 条是手动补的,也有了
    expect((await round()).requests).toBe(1);      // 第 6 条回复:写第 4 条
    expect(requestedReplies()).toEqual([4]);
    expect(summarized()).toEqual([at(1), at(2), at(3), at(4)]);
  });
});

describe('和「回复结束后立即摘要」一起用', () => {
  it('延后 1 条：第 2 条回复结束后写第 1 条的；发下一条消息时不重复请求', async () => {
    Object.assign(settings.apiSettings, { summaryDelayFloors: 1, summarizeOnReplyEnd: true });
    startWith(1);
    expect((await round()).requests).toBe(1);      // 第 2 条回复结束 → 写第 1 条
    expect(requestedReplies()).toEqual([1]);
    expect(summarized()).toEqual([at(1)]);
    expect((await round()).requests).toBe(1);      // 发消息时没有新请求;第 3 条回复结束 → 写第 2 条
    expect(requestedReplies()).toEqual([1, 2]);
    expect(holesExceptLast(chat)).toEqual([]);
  });

  it('延后 2 条：第 3 条回复结束后写第 1 条的', async () => {
    Object.assign(settings.apiSettings, { summaryDelayFloors: 2, summarizeOnReplyEnd: true });
    startWith(1);
    expect((await round()).requests).toBe(0);
    expect((await round()).requests).toBe(1);
    expect(requestedReplies()).toEqual([1]);
    expect(summarized()).toEqual([at(1)]);
  });

  it('延后时续写最新回复不重写任何摘要', async () => {
    Object.assign(settings.apiSettings, { summaryDelayFloors: 1, summarizeOnReplyEnd: true });
    startWith(1);
    await round(); await round();                  // 第 1、2 条已有摘要
    send.mockClear();
    emit('GENERATION_STARTED', 'continue', {}, false);
    chat[chat.length - 1].mes = timed(3, '第 3 条回复的正文。又续写了一段。');
    emit('CHARACTER_MESSAGE_RENDERED', chat.length - 1, 'continue');
    emit('GENERATION_ENDED', chat.length);
    await settle();
    expect(send).not.toHaveBeenCalled();
  });
});

describe('把延后调小', () => {
  it('从延后 2 条改成不延后：下一次发送时按顺序补上到期的两条，再照常写最新的那条；不拦截，记录清掉', async () => {
    settings.apiSettings.summaryDelayFloors = 2;
    startWith(1);
    await round(); await round(); await round(); await round();   // 第 2–5 条回复;第 1、2 条已有摘要
    expect(summarized()).toEqual([at(1), at(2)]);
    expect(ctx.chatMetadata[SUMMARY_DELAY_KEY]).toBe(2);
    settings.apiSettings.summaryDelayFloors = 0;
    send.mockClear();
    const result = await round();
    expect(result.intercepted).toBe(false);
    expect(requestedReplies()).toEqual([3, 4, 5]);
    expect(summarized()).toEqual([at(1), at(2), at(3), at(4), at(5)]);
    expect(SUMMARY_DELAY_KEY in ctx.chatMetadata).toBe(false);
    expect(vi.mocked(notices.toast).mock.calls.some(([text]) => String(text).includes('延后摘要'))).toBe(true);
  });

  it('从延后 2 条改成延后 1 条：多出来的那条当作唯一的缺口补上', async () => {
    settings.apiSettings.summaryDelayFloors = 2;
    startWith(1);
    await round(); await round(); await round(); await round();   // 第 1、2 条已有摘要;第 3、4、5 条没有
    settings.apiSettings.summaryDelayFloors = 1;
    send.mockClear();
    const result = await round();
    expect(result.intercepted).toBe(false);
    expect(requestedReplies()).toEqual([3, 4]);
    expect(summarized()).toEqual([at(1), at(2), at(3), at(4)]);
    await round();
    expect(ctx.chatMetadata[SUMMARY_DELAY_KEY]).toBe(1);
  });

  it('补写失败时不放行：照漏摘处理，记录留着，下次还能接着补；前一条没写成就不接着写后一条', async () => {
    settings.apiSettings.summaryDelayFloors = 2;
    startWith(1);
    await round(); await round(); await round(); await round();
    settings.apiSettings.summaryDelayFloors = 0;
    send.mockReset();
    send.mockRejectedValue(new Error('模拟的请求失败'));
    const failed = await round();
    expect(failed.intercepted).toBe(true);
    // 只试了到期的第一条(第 3 条回复):它没写成,第 4 条不能越过它先写
    expect(requestedReplies()).toEqual([3]);
    expect(ctx.chatMetadata[SUMMARY_DELAY_KEY]).toBe(2);
    expect(summarized()).toEqual([at(1), at(2)]);
    // 服务恢复后再发:接着补上,放行
    send.mockReset();
    send.mockImplementation(answerSummary);
    chat.length -= 1;                              // 去掉刚才被拦下的那句(这里没有斜杠命令执行器,不会插提示楼),重新发
    const again = await round();
    expect(again.intercepted).toBe(false);
    expect(summarized()).toEqual([at(1), at(2), at(3), at(4), at(5)]);
    expect(SUMMARY_DELAY_KEY in ctx.chatMetadata).toBe(false);
  });

  it('调小时另有一条上一轮没写成的（平时也会自动补的那一条）：和到期的一起补上，不拦截', async () => {
    settings.apiSettings.summaryDelayFloors = 2;
    startWith(1);
    await round(); await round(); await round(); await round(); await round();   // 第 2–6 条回复;第 1、2、3 条已有摘要
    expect(summarized()).toEqual([at(1), at(2), at(3)]);
    chat[at(3)].extra = {};                        // 第 3 条的摘要没了:不调设置的话,下一次发送会把它当唯一的缺口补上
    recomputeDerived();
    settings.apiSettings.summaryDelayFloors = 0;
    send.mockClear();
    const result = await round();
    expect(result.intercepted).toBe(false);
    expect(requestedReplies()).toEqual([3, 4, 5, 6]);
    expect(summarized()).toEqual([at(1), at(2), at(3), at(4), at(5), at(6)]);
    expect(SUMMARY_DELAY_KEY in ctx.chatMetadata).toBe(false);
  });

  it('调小后缺的比「到期的加一条」还多（另有真正漏摘的）：不自动补，照常拦截', async () => {
    settings.apiSettings.summaryDelayFloors = 2;
    startWith(1);
    await round(); await round(); await round(); await round(); await round();   // 第 2–6 条回复;第 1、2、3 条已有摘要
    chat[at(2)].extra = {}; chat[at(3)].extra = {};   // 第 2、3 条的摘要都没了
    recomputeDerived();
    settings.apiSettings.summaryDelayFloors = 0;
    send.mockClear();
    const result = await round();
    expect(result).toEqual({ intercepted: true, aborted: true, requests: 0 });
    expect(ctx.chatMetadata[SUMMARY_DELAY_KEY]).toBe(2);
  });

  it('延后 1 条改成不延后，上一轮正好有一条没写成：两条一起补上，不拦截', async () => {
    settings.apiSettings.summaryDelayFloors = 1;
    startWith(1);
    await round(); await round();                  // 第 2、3 条回复;第 1 条已有摘要
    send.mockRejectedValue(new Error('模拟的请求失败'));
    await round();                                 // 第 4 条回复:这一轮到期的第 2 条没写成
    expect(summarized()).toEqual([at(1)]);
    settings.apiSettings.summaryDelayFloors = 0;
    send.mockReset();
    send.mockImplementation(answerSummary);
    const result = await round();                  // 第 5 条回复:补上第 2、3 条,再照常写第 4 条
    expect(result.intercepted).toBe(false);
    expect(requestedReplies()).toEqual([2, 3, 4]);
    expect(summarized()).toEqual([at(1), at(2), at(3), at(4)]);
    expect(SUMMARY_DELAY_KEY in ctx.chatMetadata).toBe(false);
  });

  it('延后 1 条改成不延后（没有别的缺口）：到期的那条当作唯一的缺口补上，下一轮把记录清掉', async () => {
    settings.apiSettings.summaryDelayFloors = 1;
    startWith(1);
    await round(); await round(); await round();   // 第 2–4 条回复;第 1、2 条已有摘要
    settings.apiSettings.summaryDelayFloors = 0;
    send.mockClear();
    const result = await round();                  // 第 5 条回复:补第 3 条,再写第 4 条
    expect(result.intercepted).toBe(false);
    expect(requestedReplies()).toEqual([3, 4]);
    expect(ctx.chatMetadata[SUMMARY_DELAY_KEY]).toBe(1);
    await round();
    expect(SUMMARY_DELAY_KEY in ctx.chatMetadata).toBe(false);
    expect(notices.toast).toHaveBeenCalledWith('正在补摘上一层楼，请稍等…', 'info');
  });

  it('延后 2 条改成延后 1 条，上一轮正好有一条没写成：两条一起补上，不拦截', async () => {
    settings.apiSettings.summaryDelayFloors = 2;
    startWith(1);
    await round(); await round(); await round();   // 第 2–4 条回复;第 1 条已有摘要
    send.mockRejectedValue(new Error('模拟的请求失败'));
    await round();                                 // 第 5 条回复:这一轮到期的第 2 条没写成
    expect(summarized()).toEqual([at(1)]);
    settings.apiSettings.summaryDelayFloors = 1;
    send.mockReset();
    send.mockImplementation(answerSummary);
    const result = await round();                  // 第 6 条回复:补上第 2、3 条,再照常写这一轮到期的第 4 条
    expect(result.intercepted).toBe(false);
    expect(requestedReplies()).toEqual([2, 3, 4]);
    expect(summarized()).toEqual([at(1), at(2), at(3), at(4)]);
    await round();
    expect(ctx.chatMetadata[SUMMARY_DELAY_KEY]).toBe(1);
  });

  it('补写前有一条摘要正在写（手动点的）：先等它，它写好的那条不再请求', async () => {
    settings.apiSettings.summaryDelayFloors = 2;
    startWith(1);
    await round(); await round(); await round(); await round();   // 第 2–5 条回复;第 1、2 条已有摘要
    settings.apiSettings.summaryDelayFloors = 0;
    send.mockReset();
    let release: (text: string) => void = () => {};
    send.mockImplementationOnce(() => new Promise<string>(resolve => { release = resolve; }));
    send.mockImplementation(answerSummary);
    const manual = summarizeFloor(at(3));          // 用户手动补第 3 条,请求还没回来
    await vi.advanceTimersByTimeAsync(0);
    chat.push(user('第 5 句。'));
    emit('USER_MESSAGE_RENDERED');
    emit('GENERATION_STARTED', 'normal', {}, false);
    const passing = handleGenerationIntercept('normal', vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(1);         // 还在等手动的那一次,没有另发请求
    release(ok('第 3 条回复的摘要。'));
    expect(await passing).toBe(false);
    expect(await manual).toBe('done');
    await settle();
    expect(requestedReplies()).toEqual([3, 4, 5]); // 第 3 条只请求了手动的那一次
    expect(summarized()).toEqual([at(1), at(2), at(3), at(4), at(5)]);
    expect(SUMMARY_DELAY_KEY in ctx.chatMetadata).toBe(false);
  });

  it('补写到第二条时失败：第一条保留，失败的那条这一次不再试，拦截；记录留着', async () => {
    settings.apiSettings.summaryDelayFloors = 2;
    startWith(1);
    await round(); await round(); await round(); await round();   // 第 2–5 条回复;第 1、2 条已有摘要
    settings.apiSettings.summaryDelayFloors = 0;
    send.mockReset();
    send.mockImplementationOnce(async () => ok('第 3 条回复的摘要。'));
    send.mockRejectedValue(new Error('模拟的请求失败'));
    const result = await round();
    expect(result.intercepted).toBe(true);
    expect(requestedReplies()).toEqual([3, 4]);    // 第 4 条只试了一次
    expect(summarized()).toEqual([at(1), at(2), at(3)]);
    expect(ctx.chatMetadata[SUMMARY_DELAY_KEY]).toBe(2);
  });

  it('补写完到期的摘要后，等最新那条回复的摘要请求发出去才放行', async () => {
    settings.apiSettings.summaryDelayFloors = 2;
    startWith(1);
    await round(); await round(); await round(); await round();   // 第 2–5 条回复;第 1、2 条已有摘要
    settings.apiSettings.summaryDelayFloors = 0;
    send.mockClear();
    chat.push(user('第 5 句。'));
    emit('USER_MESSAGE_RENDERED');
    emit('GENERATION_STARTED', 'normal', {}, false);
    expect(await handleGenerationIntercept('normal', vi.fn())).toBe(false);
    // 拦截器放行的这一刻:到期的第 3、4 条已经写完,第 5 条的请求已经发出(摘要本身在后台完成)
    expect(requestedReplies()).toEqual([3, 4, 5]);
    expect(summarized()).toEqual(expect.arrayContaining([at(1), at(2), at(3), at(4)]));
    await settle();
    expect(summarized()).toEqual([at(1), at(2), at(3), at(4), at(5)]);
  });

  it('调小后翻页重新生成最新回复：同样先补上到期的，正在重写的那条不写', async () => {
    settings.apiSettings.summaryDelayFloors = 2;
    startWith(1);
    await round(); await round(); await round(); await round(); await round();   // 第 2–6 条回复;第 1、2、3 条已有摘要
    settings.apiSettings.summaryDelayFloors = 0;
    send.mockClear();
    emit('GENERATION_STARTED', 'swipe', {}, false);
    const abort = vi.fn();
    expect(await handleGenerationIntercept('swipe', abort)).toBe(false);
    emit('GENERATION_ENDED', chat.length);
    await settle();
    expect(abort).not.toHaveBeenCalled();
    expect(requestedReplies()).toEqual([4, 5]);    // 第 6 条正在重写,不写
    expect(summarized()).toEqual([at(1), at(2), at(3), at(4), at(5)]);
    expect(SUMMARY_DELAY_KEY in ctx.chatMetadata).toBe(false);
  });

  it('补写期间换了聊天：不接着补，不放行，也不动现在这个聊天的记录', async () => {
    settings.apiSettings.summaryDelayFloors = 2;
    startWith(1);
    await round(); await round(); await round(); await round();   // 第 2–5 条回复;第 1、2 条已有摘要
    settings.apiSettings.summaryDelayFloors = 0;
    send.mockReset();
    // 请求期间换了聊天:酒馆把同一个消息数组清空重填,这里只模拟「聊天 id 变了、同一下标的楼在新聊天里正好有摘要」
    send.mockImplementation(async () => { chatId = 'another-chat'; chat[at(3)].extra = { bbs_leaf: leaf('别的聊天的摘要') }; return ok('第 3 条回复的摘要。'); });
    vi.mocked(ctx.saveMetadataDebounced).mockClear();
    chat.push(user('第 5 句。'));
    emit('USER_MESSAGE_RENDERED');
    emit('GENERATION_STARTED', 'normal', {}, false);
    const abort = vi.fn();
    expect(await handleGenerationIntercept('normal', abort)).toBe(true);
    await settle();
    expect(abort).toHaveBeenCalledWith(true);
    expect(send).toHaveBeenCalledTimes(1);         // 只发了换聊天之前的那一次
    expect(ctx.chatMetadata[SUMMARY_DELAY_KEY]).toBe(2);
    expect(ctx.saveMetadataDebounced).not.toHaveBeenCalled();
  });

  it('摘要跟随主 API 时调小：到期的在放行前补上，最新的那条仍等这次生成结束', async () => {
    settings.apiSettings.summaryDelayFloors = 2;
    channelFor.mockReturnValue(null);
    vi.spyOn(client, 'mainApiAvailable').mockReturnValue(true);
    const asked: number[] = [];
    const viaMain = vi.spyOn(client, 'requestViaMainApi').mockImplementation(async messages => {
      const all = [...JSON.stringify(messages).matchAll(/第 (\d+) 条回复的正文/g)];
      asked.push(Number(all[all.length - 1]?.[1]));
      return ok(`第 ${all[all.length - 1]?.[1] ?? '?'} 条回复的摘要。`);
    });
    startWith(1);
    await round(); await round(); await round(); await round();   // 第 2–5 条回复;第 1、2 条已有摘要(生成结束后写的)
    expect(asked).toEqual([1, 2]);
    settings.apiSettings.summaryDelayFloors = 0;
    asked.length = 0;
    chat.push(user('第 5 句。'));
    emit('USER_MESSAGE_RENDERED');
    emit('GENERATION_STARTED', 'normal', {}, false);
    body.dataset.generating = 'true';
    expect(await handleGenerationIntercept('normal', vi.fn())).toBe(false);
    expect(asked).toEqual([3, 4]);                 // 放行前补上到期的两条
    await settle();
    expect(asked).toEqual([3, 4]);                 // 生成期间不请求
    replyNo = 6; chat.push(ai(6));
    emit('CHARACTER_MESSAGE_RENDERED', chat.length - 1, 'normal');
    delete body.dataset.generating;
    emit('GENERATION_ENDED', chat.length);
    await settle();
    expect(asked).toEqual([3, 4, 5]);              // 生成结束后照常写上一条
    expect(SUMMARY_DELAY_KEY in ctx.chatMetadata).toBe(false);
    viaMain.mockRestore();
  });

  it('把延后调大：只是少写，不补也不拦', async () => {
    startWith(1);
    await round(); await round();                  // 不延后:第 1、2 条已有摘要
    settings.apiSettings.summaryDelayFloors = 2;
    send.mockClear();
    expect(await round()).toEqual({ intercepted: false, aborted: false, requests: 0 });
    expect((await round()).requests).toBe(0);
    expect((await round()).requests).toBe(1);
    expect(requestedReplies()).toEqual([3]);
  });
});

describe('开场白', () => {
  it('延后时，没有时间标签的开场白仍在第一次发送前先写摘要（确定剧情时间）', async () => {
    settings.apiSettings.summaryDelayFloors = 2;
    chat.push({ name: '角色', is_user: false, is_system: false, mes: '第 1 条回复的正文。（没有时间标签的开场白）', extra: {} });
    replyNo = 1;
    recomputeDerived();
    const first = await round();
    expect(first.intercepted).toBe(false);
    expect(requestedReplies()).toEqual([1]);
    expect(summarized()).toEqual([0]);
  });
});

describe('跟随主 API 时', () => {
  it('延后 1 条：不和正文同时请求，生成结束后写往前数的那条', async () => {
    settings.apiSettings.summaryDelayFloors = 1;
    channelFor.mockReturnValue(null);
    vi.spyOn(client, 'mainApiAvailable').mockReturnValue(true);
    const viaMain = vi.spyOn(client, 'requestViaMainApi').mockImplementation(async messages => {
      const all = [...JSON.stringify(messages).matchAll(/第 (\d+) 条回复的正文/g)];
      return ok(`第 ${all[all.length - 1]?.[1] ?? '?'} 条回复的摘要。`);
    });
    startWith(1);
    await round();
    expect(viaMain).not.toHaveBeenCalled();
    // 第 3 条回复:发消息和拦截器期间都不请求;生成结束后写第 1 条回复的
    chat.push(user('第 2 句。'));
    emit('USER_MESSAGE_RENDERED');
    emit('GENERATION_STARTED', 'normal', {}, false);
    body.dataset.generating = 'true';
    expect(await handleGenerationIntercept('normal', vi.fn())).toBe(false);
    await settle();
    expect(viaMain).not.toHaveBeenCalled();
    replyNo = 3; chat.push(ai(3));
    emit('CHARACTER_MESSAGE_RENDERED', chat.length - 1, 'normal');
    delete body.dataset.generating;
    emit('GENERATION_ENDED', chat.length);
    await settle();
    expect(viaMain).toHaveBeenCalledTimes(1);
    expect(summarized()).toEqual([at(1)]);
    viaMain.mockRestore();
  });
});

describe('当前状态放在提示词的哪里（深度＝它后面还有几条随正文发送的消息）', () => {
  const depthAfter = () => { refreshInjection(); return stateDepth(); };

  it('不延后：最新回复有摘要时放在它之后（1），没有时放在它之前（2），与以前相同', () => {
    startWith(3);
    chat[at(1)].extra = { bbs_leaf: leaf('L1') };
    chat[at(2)].extra = { bbs_leaf: leaf('L2') };
    chat.push(user('第 3 句。'));
    expect(depthAfter()).toBe(2);
    chat[at(3)].extra = { bbs_leaf: leaf('L3') };
    expect(depthAfter()).toBe(1);
    // 再往前缺摘要也只看最新一条
    chat[at(3)].extra = {}; chat[at(2)].extra = {};
    expect(depthAfter()).toBe(2);
  });

  it('延后 1 条：放在最近一条有摘要的回复之后、没有摘要的回复之前', () => {
    settings.apiSettings.summaryDelayFloors = 1;
    startWith(4);
    chat[at(1)].extra = { bbs_leaf: leaf('L1') };
    chat[at(2)].extra = { bbs_leaf: leaf('L2') };
    chat.push(user('第 4 句。'));
    // 第 3、4 条没有摘要:状态之后是 第 3 条、用户、第 4 条、新发的用户消息
    expect(depthAfter()).toBe(4);
    // 这一轮到期的第 3 条写完:状态之后是 第 4 条、新发的用户消息
    chat[at(3)].extra = { bbs_leaf: leaf('L3') };
    expect(depthAfter()).toBe(2);
    chat[at(4)].extra = { bbs_leaf: leaf('L4') };
    expect(depthAfter()).toBe(1);
  });

  it('延后 2 条：最多往前挪三条回复；更早还缺的不再往前挪', () => {
    settings.apiSettings.summaryDelayFloors = 2;
    startWith(5);
    chat[at(1)].extra = { bbs_leaf: leaf('L1') };
    chat[at(2)].extra = { bbs_leaf: leaf('L2') };
    chat.push(user('第 5 句。'));
    expect(depthAfter()).toBe(6);          // 第 3、4、5 条和中间两条用户消息,加新发的一条
    chat[at(2)].extra = {};                // 第 2 条也没有(漏摘):不再往前
    expect(depthAfter()).toBe(6);
  });

  it('延后时，中间隐藏的楼层和插件的提示楼不算；自动摘要关着时位置照旧', () => {
    settings.apiSettings.summaryDelayFloors = 1;
    startWith(4);
    chat[at(1)].extra = { bbs_leaf: leaf('L1') };
    chat[at(2)].extra = { bbs_leaf: leaf('L2') };
    chat.push(user('第 4 句。'));
    chat[at(3) + 1].is_system = true;      // 第 3、4 条之间的用户消息被用户 /hide 了
    expect(depthAfter()).toBe(3);
    chat[at(3) + 1].is_system = false;
    chat.splice(at(4), 0, { name: '棱镜宝书', is_user: false, is_system: false, mes: '【棱镜宝书】本次生成已拦截', extra: { bbs_internal_notice: 'backlog', bbs_omit: true } });
    expect(depthAfter()).toBe(4);
    settings.apiSettings.autoSummaryEnabled = false;
    expect(depthAfter()).toBe(2);
  });

  it('延后时，函数调用的记录在酒馆支持函数调用时照发、要算；不支持时不发、不算', () => {
    settings.apiSettings.summaryDelayFloors = 1;
    startWith(4);
    chat[at(1)].extra = { bbs_leaf: leaf('L1') };
    chat[at(2)].extra = { bbs_leaf: leaf('L2') };
    // 第 4 条回复之前夹着一条函数调用的记录(酒馆把它存成系统消息)
    chat.splice(at(4), 0, { name: '角色', is_user: false, is_system: true, mes: '', extra: { tool_invocations: [{ name: 'lookup', result: 'ok' }] } });
    chat.push(user('第 4 句。'));
    expect(depthAfter()).toBe(4);          // 不支持函数调用:第 3 条、用户、第 4 条、新发的用户消息
    toolCalls = true;
    expect(depthAfter()).toBe(5);          // 支持:中间那条记录也发
    // 普通的隐藏楼(没有调用记录)不管支持不支持都不发
    chat[at(4)].extra = {};
    expect(depthAfter()).toBe(4);
  });

  it('延后时，用户自己隐藏的回复不发、不算，也不当作没写摘要的回复；正文被改写过的提示楼照发、要算', () => {
    settings.apiSettings.summaryDelayFloors = 2;
    startWith(5);
    chat[at(1)].extra = { bbs_leaf: leaf('L1') };
    chat[at(2)].extra = { bbs_leaf: leaf('L2') };
    chat.push(user('第 5 句。'));
    expect(depthAfter()).toBe(6);
    chat[at(4)].is_system = true;          // 用户 /hide 了第 4 条回复:后面是 第 3 条、用户、用户、第 5 条、新发的用户消息
    expect(depthAfter()).toBe(5);
    chat[at(4)].is_system = false;
    const notice: STMessage = { name: '棱镜宝书', is_user: false, is_system: false, mes: '【棱镜宝书】本次生成已拦截', extra: { bbs_internal_notice: 'backlog', bbs_omit: true } };
    chat.splice(at(5), 0, notice);
    expect(depthAfter()).toBe(6);          // 原样的提示楼生成前会从消息里去掉
    notice.mes = '（我把这条提示改成了别的话）';
    expect(depthAfter()).toBe(7);          // 改写过的不去掉,照发
  });

  it('设置调小以后、到期的摘要补写完之前，状态的位置仍照这个聊天记下的条数算；自动摘要关着时照旧', () => {
    startWith(5);
    chat[at(1)].extra = { bbs_leaf: leaf('L1') };
    chat[at(2)].extra = { bbs_leaf: leaf('L2') };
    chat.push(user('第 5 句。'));
    expect(depthAfter()).toBe(2);          // 没有记录、设置为不延后:原来的做法
    ctx.chatMetadata[SUMMARY_DELAY_KEY] = 2;   // 这个聊天按延后 2 条运行过,设置刚改成不延后
    expect(depthAfter()).toBe(6);          // 第 3、4、5 条都还没有摘要:状态放在第 3 条之前
    chat[at(3)].extra = { bbs_leaf: leaf('L3') };
    chat[at(4)].extra = { bbs_leaf: leaf('L4') };
    expect(depthAfter()).toBe(2);          // 补写完:与不延后相同
    chat[at(3)].extra = {}; chat[at(4)].extra = {};
    settings.apiSettings.autoSummaryEnabled = false;
    expect(depthAfter()).toBe(2);
  });

  it('延后时，正在翻页重新生成的末尾回复不发给正文模型，不算', () => {
    settings.apiSettings.summaryDelayFloors = 1;
    startWith(4);
    chat[at(1)].extra = { bbs_leaf: leaf('L1') };
    chat[at(2)].extra = { bbs_leaf: leaf('L2') };
    markRegenerating(chat[at(4)]);
    // 发给正文模型的是到第 4 条之前的用户消息为止:状态之后是 第 3 条、用户
    expect(depthAfter()).toBe(2);
    markRegenerating(null);
  });

  it('改了「延后摘要」后立即按新的位置刷新', async () => {
    startWith(4);
    chat[at(1)].extra = { bbs_leaf: leaf('L1') };
    chat[at(2)].extra = { bbs_leaf: leaf('L2') };
    chat.push(user('第 4 句。'));
    expect(depthAfter()).toBe(2);
    slots.clear();
    settings.apiSettings.summaryDelayFloors = 1;
    await vi.advanceTimersByTimeAsync(0);
    expect(stateDepth()).toBe(4);
  });
});
