import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import * as settings from '@/api/settings';
import * as context from '@/st/context';
import * as client from '@/api/client';
import * as notices from '@/st/toast';
import type { ApiChannel } from '@/api/settings';
import type { STContext, STMessage } from '@/st/context';
import { bindEngine, currentSummaryPromise, engineState } from './engine';
import { memory, recomputeDerived } from './store';
import { latestStoryTime } from './timeTag';
import { createEmptyMemory } from './types';

// 「回复结束后立即摘要」:按酒馆的事件顺序模拟生成开始、回复渲染、生成结束,核对摘要时机和续写、编辑、重抽后的处理。
const saved = JSON.stringify(settings.apiSettings);
const channel: ApiChannel = {
  id: 'reply-end', name: '摘要渠道', url: 'https://relay.example/v1', key: 'k', model: 'm', temperature: 1,
  maxTokens: 4096, timeoutSec: 60, stream: false, prefill: false, excludeParams: [], reasoningEffort: '',
};
const ai = (text: string): STMessage => ({ name: '角色', is_user: false, is_system: false, mes: text, extra: {} });
const user = (text: string): STMessage => ({ name: '林舟', is_user: true, is_system: false, mes: text, extra: {} });
const ok = (summary: string) => JSON.stringify({ summary, stateChanges: [] });
const sent = (call: number) => JSON.stringify(send.mock.calls[call]?.[1] ?? []);
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}

const handlers = new Map<string, Set<(...args: any[]) => void>>();
const eventNames = ['USER_MESSAGE_RENDERED', 'GENERATION_STARTED', 'GENERATION_ENDED', 'GENERATION_STOPPED', 'CHARACTER_MESSAGE_RENDERED',
  'MESSAGE_SWIPED', 'MESSAGE_EDITED', 'MESSAGE_DELETED', 'CHAT_CHANGED'];
const emit = (name: string, ...args: unknown[]) => handlers.get(name)?.forEach(fn => fn(...args));
let chatId = 'reply-end-test';
const ctx = {
  chat: [] as STMessage[], name1: '林舟', name2: '角色', getCurrentChatId: () => chatId, chatMetadata: {},
  saveChat: vi.fn().mockResolvedValue(undefined), saveMetadataDebounced: vi.fn(),
  eventTypes: Object.fromEntries(eventNames.map(name => [name, name])),
  eventSource: {
    on: (name: string, fn: (...args: any[]) => void) => { if (!handlers.has(name)) handlers.set(name, new Set()); handlers.get(name)!.add(fn); },
    off: (name: string, fn: (...args: any[]) => void) => handlers.get(name)?.delete(fn),
  },
} as unknown as STContext;
let chat: STMessage[];
let send: MockInstance<typeof client.requestCompletion>;

/** 等定时器和在飞的摘要都走完。 */
async function settle() {
  for (let i = 0; i < 8; i++) {
    await vi.advanceTimersByTimeAsync(600);
    const run = currentSummaryPromise();
    if (run) await run;
  }
}
/** 一次产出新正文的生成:开始 → 改动聊天(新增或改写回复)→ 渲染 → 结束。 */
async function generate(type: string, change: () => void, options: { stop?: boolean; settle?: boolean } = {}) {
  emit('GENERATION_STARTED', type, {}, false);
  change();
  emit('CHARACTER_MESSAGE_RENDERED', chat.length - 1, type);
  if (options.stop) emit('GENERATION_STOPPED');
  emit('GENERATION_ENDED', chat.length);
  if (options.settle !== false) await settle();
}
const leafOf = (floor: number) => chat[floor].extra?.bbs_leaf as { id: string; text: string } | undefined;
/** 照酒馆的事件发射器:逐个调用监听器,每个都等它结束。 */
const emitAwaited = async (name: string, ...args: unknown[]) => { for (const fn of [...(handlers.get(name) ?? [])]) await fn(...args); };
/**
 * 流式输出的一次生成。收尾照酒馆的 onFinishStreaming:先收起停止按钮(发「生成结束」,不等监听器),再发「回复已收到」「回复已渲染」。
 * stop:写到一半点停止,当时发「生成结束」「生成已停止」,之后酒馆仍把半截回复渲染出来。
 */
async function generateStream(type: string, change: () => void, options: { stop?: boolean; settle?: boolean } = {}) {
  await emitAwaited('GENERATION_STARTED', type, {}, false);
  change();
  void emitAwaited('GENERATION_ENDED', chat.length);
  if (options.stop) void emitAwaited('GENERATION_STOPPED');
  await emitAwaited('MESSAGE_RECEIVED', chat.length - 1, type);
  await emitAwaited('CHARACTER_MESSAGE_RENDERED', chat.length - 1, type);
  if (options.settle !== false) await settle();
}

beforeAll(() => {
  vi.spyOn(context, 'getContext').mockImplementation(() => ctx);
  vi.spyOn(context, 'getCheckWorldInfo').mockResolvedValue(null);
  vi.spyOn(settings, 'engineActiveHere').mockReturnValue(true);
  vi.spyOn(settings, 'getChannelForTask').mockReturnValue(channel);
  vi.spyOn(notices, 'toast').mockImplementation(() => {});
  send = vi.spyOn(client, 'requestCompletion');
  bindEngine();
});
beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(memory, createEmptyMemory());
  Object.assign(settings.apiSettings, { summaryOnlyMode: false, verbosity: 'detailed', summaryMaxRetries: 0, leafBatchThreshold: 100, autoSummaryEnabled: true, summarizeOnReplyEnd: true });
  Object.assign(settings.apiSettings.prompts, { summary: '', resummary: '', resummary2: '' });
  settings.apiSettings.vector.enabled = false;
  chat = [user('出发吧。')];
  chatId = 'reply-end-test';
  Object.assign(ctx, { chat, chatMetadata: {}, streamingProcessor: undefined });
  send.mockReset();
  recomputeDerived();
  Object.assign(engineState, { lastError: '', lastFailure: null });
});
afterEach(async () => {
  await settle();
  vi.clearAllTimers(); vi.useRealTimers();
});
afterAll(() => {
  Object.assign(settings.apiSettings, JSON.parse(saved));
  vi.restoreAllMocks();
});

describe('回复结束后立即摘要', () => {
  it('关闭时（默认）回复结束不摘要，发送下一条消息时才摘要上一条回复', async () => {
    settings.apiSettings.summarizeOnReplyEnd = false;
    send.mockResolvedValue(ok('林舟推门出发。'));
    await generate('normal', () => chat.push(ai('林舟推开门，雨已经停了。')));
    expect(send).not.toHaveBeenCalled(); expect(leafOf(1)).toBeUndefined();
    chat.push(user('继续。')); emit('USER_MESSAGE_RENDERED'); await settle();
    expect(send).toHaveBeenCalledTimes(1); expect(leafOf(1)?.text).toBe('林舟推门出发。');
  });

  it('打开后回复一结束就摘要这条回复；之后发送下一条消息不再重复请求', async () => {
    send.mockResolvedValue(ok('林舟推门出发。'));
    await generate('normal', () => chat.push(ai('林舟推开门，雨已经停了。')));
    expect(send).toHaveBeenCalledTimes(1); expect(sent(0)).toContain('林舟推开门，雨已经停了。');
    expect(leafOf(1)?.text).toBe('林舟推门出发。'); expect(engineState.lastError).toBe('');
    chat.push(user('继续。')); emit('USER_MESSAGE_RENDERED'); await settle();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('停止生成、安静生成、扮演，以及关闭自动摘要时都不触发', async () => {
    send.mockResolvedValue(ok('不应写入'));
    await generate('normal', () => chat.push(ai('写到一半被停下的回复。')), { stop: true });
    await generate('quiet', () => {});
    await generate('impersonate', () => {});
    settings.apiSettings.autoSummaryEnabled = false;
    await generate('swipe', () => { chat[1].mes = '另一页回复。'; chat[1].swipe_id = 1; });
    expect(send).not.toHaveBeenCalled(); expect(leafOf(1)).toBeUndefined();
  });

  it('重抽时旧回复的摘要放弃写入且不报错，新回复结束后重新摘要', async () => {
    const first = deferred<string>();
    send.mockReturnValueOnce(first.promise).mockResolvedValueOnce(ok('林舟留在屋里。'));
    await generate('normal', () => chat.push(ai('林舟推开门，雨已经停了。')), { settle: false });
    await vi.advanceTimersByTimeAsync(600);
    expect(send).toHaveBeenCalledTimes(1);
    // 酒馆重抽:删掉旧回复,同一位置生成新回复
    await generate('regenerate', () => chat.splice(1, 1, ai('林舟没有出门，留在屋里看雨。')), { settle: false });
    await vi.advanceTimersByTimeAsync(600);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    first.resolve(ok('林舟推门出发。'));
    await settle();
    expect(log.mock.calls.some(args => String(args[0]).includes('放弃写入'))).toBe(true);
    expect(send).toHaveBeenCalledTimes(2); expect(sent(1)).toContain('林舟没有出门');
    expect(leafOf(1)?.text).toBe('林舟留在屋里。'); expect(engineState.lastError).toBe('');
  });

  it('手动补摘期间正文被改，照常提示没有写入（只有立即摘要才静默放弃）', async () => {
    settings.apiSettings.summarizeOnReplyEnd = false;
    const pending = deferred<string>();
    send.mockReturnValueOnce(pending.promise);
    chat.push(ai('林舟推开门，雨已经停了。'));
    const { summarizeFloor } = await import('./engine');
    const task = summarizeFloor(1);
    await vi.advanceTimersByTimeAsync(0);
    chat[1].mes = '林舟推开门，外面在下雪。';
    pending.resolve(ok('林舟推门出发。'));
    await task;
    expect(engineState.lastError).toContain('摘要期间聊天或这层正文发生变化'); expect(leafOf(1)).toBeUndefined();
  });

  it('续写结束后按续写后的正文重写这层摘要，保留摘要 id', async () => {
    send.mockResolvedValueOnce(ok('林舟推门出发。')).mockResolvedValueOnce(ok('林舟推门出发，回头把门带上。'));
    await generate('normal', () => chat.push(ai('林舟推开门，雨已经停了。')));
    const id = leafOf(1)!.id;
    await generate('continue', () => { chat[1].mes += '她回头看了一眼，把门带上。'; });
    expect(send).toHaveBeenCalledTimes(2); expect(sent(1)).toContain('把门带上');
    expect(leafOf(1)).toMatchObject({ id, text: '林舟推门出发，回头把门带上。' }); expect(engineState.lastError).toBe('');
  });

  it('编辑过的回复在发送下一条消息时按新内容重写；已并入总结的不自动重写', async () => {
    send.mockResolvedValueOnce(ok('林舟推门出发。')).mockResolvedValueOnce(ok('林舟推门，外面在下雪。'));
    await generate('normal', () => chat.push(ai('林舟推开门，雨已经停了。')));
    chat[1].mes = '林舟推开门，外面在下雪。';
    chat.push(user('继续。')); emit('USER_MESSAGE_RENDERED'); await settle();
    expect(send).toHaveBeenCalledTimes(2); expect(sent(1)).toContain('外面在下雪');
    expect(leafOf(1)?.text).toBe('林舟推门，外面在下雪。');

    // 下一轮:回复已并入总结时,编辑后不自动重写,以免拆掉总结
    send.mockReset().mockResolvedValueOnce(ok('两人走到码头。'));
    await generate('normal', () => chat.push(ai('两人走到码头，船已经靠岸。')));
    memory.summaries.push({ id: 'l1-test', text: '总结', level: 1, createdAt: 1, auto: true, childIds: [leafOf(3)!.id] });
    chat[3].mes = '两人走到码头，船还没有来。';
    chat.push(user('等一等。')); emit('USER_MESSAGE_RENDERED'); await settle();
    expect(send).toHaveBeenCalledTimes(1); expect(leafOf(3)?.text).toBe('两人走到码头。');
  });

  it('设置缺失或类型不符时按关闭处理', () => {
    expect(settings.normalizeApiSettings(null).summarizeOnReplyEnd).toBe(false);
    expect(settings.normalizeApiSettings({ keepRecent: 3 }).summarizeOnReplyEnd).toBe(false);
    expect(settings.normalizeApiSettings({ summarizeOnReplyEnd: 'true' }).summarizeOnReplyEnd).toBe(false);
    expect(settings.normalizeApiSettings({ summarizeOnReplyEnd: true }).summarizeOnReplyEnd).toBe(true);
  });
});

describe('流式输出时的回复结束后立即摘要（酒馆先发生成结束、后发回复已渲染）', () => {
  it('回复一结束就摘要这条回复，一次生成只请求一次', async () => {
    send.mockResolvedValue(ok('林舟推门出发。'));
    await generateStream('normal', () => chat.push(ai('林舟推开门，雨已经停了。')));
    expect(send).toHaveBeenCalledTimes(1); expect(sent(0)).toContain('林舟推开门，雨已经停了。');
    expect(leafOf(1)?.text).toBe('林舟推门出发。'); expect(engineState.lastError).toBe('');
    chat.push(user('继续。')); emit('USER_MESSAGE_RENDERED'); await settle();
    expect(send).toHaveBeenCalledTimes(1);
    send.mockResolvedValue(ok('两人走到码头。'));
    await generateStream('normal', () => chat.push(ai('两人走到码头，船已经靠岸。')));
    expect(send).toHaveBeenCalledTimes(2); expect(sent(1)).toContain('船已经靠岸');
    expect(leafOf(3)?.text).toBe('两人走到码头。');
  });

  it('关闭时（默认）流式下同样不在回复结束时摘要', async () => {
    settings.apiSettings.summarizeOnReplyEnd = false;
    send.mockResolvedValue(ok('林舟推门出发。'));
    await generateStream('normal', () => chat.push(ai('林舟推开门，雨已经停了。')));
    expect(send).not.toHaveBeenCalled(); expect(leafOf(1)).toBeUndefined();
  });

  it('「生成结束」的监听器被排在前面的监听器拖到「回复已渲染」之后才执行，同样只摘要一次', async () => {
    const ended = handlers.get('GENERATION_ENDED')!;
    const own = [...ended];
    ended.clear();
    ended.add(() => new Promise<void>(resolve => { setTimeout(resolve, 50); }));
    own.forEach(fn => ended.add(fn));
    try {
      send.mockResolvedValue(ok('林舟推门出发。'));
      await generateStream('normal', () => chat.push(ai('林舟推开门，雨已经停了。')));
      expect(send).toHaveBeenCalledTimes(1); expect(leafOf(1)?.text).toBe('林舟推门出发。');
    } finally {
      ended.clear();
      own.forEach(fn => ended.add(fn));
    }
  });

  it('重新生成、翻页、续写各在结束时摘要一次', async () => {
    send.mockResolvedValueOnce(ok('林舟推门出发。')).mockResolvedValueOnce(ok('林舟留在屋里。'))
      .mockResolvedValueOnce(ok('林舟去了后院。')).mockResolvedValueOnce(ok('林舟去了后院，顺手关了门。'));
    await generateStream('normal', () => chat.push(ai('林舟推开门，雨已经停了。')));
    await generateStream('regenerate', () => chat.splice(1, 1, ai('林舟没有出门，留在屋里看雨。')));
    expect(send).toHaveBeenCalledTimes(2); expect(sent(1)).toContain('林舟没有出门'); expect(leafOf(1)?.text).toBe('林舟留在屋里。');
    await generateStream('swipe', () => {
      chat[1].swipes = ['林舟没有出门，留在屋里看雨。', '林舟绕到后院去了。']; chat[1].swipe_id = 1; chat[1].mes = '林舟绕到后院去了。';
    });
    expect(send).toHaveBeenCalledTimes(3); expect(sent(2)).toContain('绕到后院'); expect(leafOf(1)?.text).toBe('林舟去了后院。');
    const id = leafOf(1)!.id;
    await generateStream('continue', () => { chat[1].mes += '她顺手把门带上。'; chat[1].swipes![1] = chat[1].mes; });
    expect(send).toHaveBeenCalledTimes(4); expect(sent(3)).toContain('顺手把门带上');
    expect(leafOf(1)).toMatchObject({ id, text: '林舟去了后院，顺手关了门。' }); expect(engineState.lastError).toBe('');
  });

  it('停止、静默生成、代写、试算都不触发', async () => {
    send.mockResolvedValue(ok('不应写入'));
    await generateStream('normal', () => chat.push(ai('写到一半被停下的回复。')), { stop: true });
    await generateStream('quiet', () => {});
    await generateStream('impersonate', () => {});
    await emitAwaited('GENERATION_STARTED', 'normal', {}, true);
    await settle();
    expect(send).not.toHaveBeenCalled(); expect(leafOf(1)).toBeUndefined();
  });

  it('生成拦截器等待期间点停止：同一次生成的两次「生成结束」都不触发，之后重绘楼层也不触发', async () => {
    send.mockResolvedValue(ok('林舟推门出发。'));
    await generateStream('normal', () => chat.push(ai('林舟推开门，雨已经停了。')));
    expect(send).toHaveBeenCalledTimes(1);
    emit('GENERATION_STARTED', 'normal', {}, false);
    chat.push(user('再走一段。'));
    emit('GENERATION_ENDED', chat.length); emit('GENERATION_STOPPED'); // 点停止的那一刻
    emit('GENERATION_ENDED', chat.length);                             // 拦截器放行后，生成走到发请求那一步失败
    emit('CHARACTER_MESSAGE_RENDERED', 1);                             // 之后有脚本重绘旧楼层
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('请求失败的生成（只有生成结束、没有回复）之后，别处发来的渲染事件不触发；下一次生成照常', async () => {
    send.mockResolvedValue(ok('林舟推门出发。'));
    emit('GENERATION_STARTED', 'normal', {}, false);
    emit('GENERATION_ENDED', chat.length);
    chat.push({ name: '旁白', is_user: false, is_system: true, mes: '（旁白）', extra: { type: 'narrator' } });
    emit('CHARACTER_MESSAGE_RENDERED', chat.length - 1, 'command');
    emit('CHARACTER_MESSAGE_RENDERED', 0);
    await settle();
    expect(send).not.toHaveBeenCalled();
    await generateStream('normal', () => chat.push(ai('林舟推开门，雨已经停了。')));
    expect(send).toHaveBeenCalledTimes(1); expect(leafOf(2)?.text).toBe('林舟推门出发。');
  });

  it('流式回复中途出错留下的半截回复不触发', async () => {
    send.mockResolvedValue(ok('不应写入'));
    await emitAwaited('GENERATION_STARTED', 'normal', {}, false);
    chat.push(ai('林舟推开门，雨'));
    Object.assign(ctx, { streamingProcessor: { isStopped: true, isFinished: false } });
    void emitAwaited('GENERATION_ENDED', chat.length);
    void emitAwaited('MESSAGE_RECEIVED', chat.length - 1, 'normal');
    void emitAwaited('CHARACTER_MESSAGE_RENDERED', chat.length - 1, 'normal');
    await settle();
    expect(send).not.toHaveBeenCalled(); expect(leafOf(1)).toBeUndefined();
  });

  it('流式回复中途出错、「生成结束」的监听器被拖到「回复已渲染」之后才执行：同样不触发；下一次写完的回复照常摘要', async () => {
    const ended = handlers.get('GENERATION_ENDED')!;
    const own = [...ended];
    ended.clear();
    ended.add(() => new Promise<void>(resolve => { setTimeout(resolve, 50); }));
    own.forEach(fn => ended.add(fn));
    try {
      send.mockResolvedValue(ok('林舟推门出发。'));
      await emitAwaited('GENERATION_STARTED', 'normal', {}, false);
      chat.push(ai('林舟推开门，雨'));
      const broken = { isStopped: true, isFinished: false };
      Object.assign(ctx, { streamingProcessor: broken });
      // 酒馆出错时三个事件连着发出、都不等监听器
      void emitAwaited('GENERATION_ENDED', chat.length);
      void emitAwaited('MESSAGE_RECEIVED', chat.length - 1, 'normal');
      void emitAwaited('CHARACTER_MESSAGE_RENDERED', chat.length - 1, 'normal');
      await settle();
      expect(send).not.toHaveBeenCalled(); expect(leafOf(1)).toBeUndefined();
      // 重新生成：出错的流式状态酒馆一直留到新的流式回复开始
      await emitAwaited('GENERATION_STARTED', 'regenerate', {}, false);
      chat.splice(1, 1, ai('林舟推开门，雨已经停了。'));
      Object.assign(ctx, { streamingProcessor: { isStopped: false, isFinished: true } });
      void emitAwaited('GENERATION_ENDED', chat.length);
      await emitAwaited('MESSAGE_RECEIVED', chat.length - 1, 'regenerate');
      await emitAwaited('CHARACTER_MESSAGE_RENDERED', chat.length - 1, 'regenerate');
      await settle();
      expect(send).toHaveBeenCalledTimes(1); expect(sent(0)).toContain('雨已经停了'); expect(leafOf(1)?.text).toBe('林舟推门出发。');
    } finally {
      ended.clear();
      own.forEach(fn => ended.add(fn));
    }
  });

  it('上一次流式回复出错后关掉流式：下一条非流式回复照常在结束时摘要（酒馆这时还留着出错的流式状态）', async () => {
    send.mockResolvedValue(ok('林舟推门出发。'));
    Object.assign(ctx, { streamingProcessor: { isStopped: true, isFinished: false } });
    await generate('normal', () => chat.push(ai('林舟推开门，雨已经停了。')));
    expect(send).toHaveBeenCalledTimes(1); expect(leafOf(1)?.text).toBe('林舟推门出发。');
  });

  it('非流式下一次生成发出两次「生成结束」也只摘要一次', async () => {
    send.mockResolvedValue(ok('林舟推门出发。'));
    emit('GENERATION_STARTED', 'normal', {}, false);
    chat.push(ai('林舟推开门，雨已经停了。'));
    emit('CHARACTER_MESSAGE_RENDERED', chat.length - 1, 'normal');
    emit('GENERATION_ENDED', chat.length); emit('GENERATION_ENDED', chat.length);
    emit('CHARACTER_MESSAGE_RENDERED', chat.length - 1, 'normal');
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('等上一次摘要期间换到了别的聊天（酒馆里消息数组还是同一个对象）：不在换到的聊天上请求摘要', async () => {
    const first = deferred<string>();
    send.mockReturnValueOnce(first.promise).mockResolvedValue(ok('不应请求'));
    await generateStream('normal', () => chat.push(ai('林舟推开门，雨已经停了。')), { settle: false });
    await vi.advanceTimersByTimeAsync(600);
    expect(send).toHaveBeenCalledTimes(1);
    // 重新生成的回复结束时，上一条回复的摘要还在请求，先等它
    await generateStream('regenerate', () => chat.splice(1, 1, ai('林舟没有出门，留在屋里看雨。')), { settle: false });
    await vi.advanceTimersByTimeAsync(600);
    // 这时换到另一个聊天：酒馆清空同一个数组、填进另一个聊天的楼层，聊天文件名和元数据对象换成新的
    chatId = 'another-chat';
    chat.splice(0, chat.length, user('另一个聊天。'), ai('另一个聊天里还没有摘要的回复。'));
    Object.assign(ctx, { chatMetadata: {} });
    emit('CHAT_CHANGED');
    first.resolve(ok('林舟推门出发。'));
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
    expect(leafOf(1)).toBeUndefined();
  });

  it('生成没有收尾就换了聊天：换到的聊天里的渲染事件不触发', async () => {
    send.mockResolvedValue(ok('不应请求'));
    emit('GENERATION_STARTED', 'normal', {}, false);
    emit('GENERATION_ENDED', chat.length); // 请求失败，没有回复
    chatId = 'another-chat';
    chat.splice(0, chat.length, user('另一个聊天。'), ai('另一个聊天里还没有摘要的回复。'));
    Object.assign(ctx, { chatMetadata: {} });
    emit('CHAT_CHANGED');
    emit('CHARACTER_MESSAGE_RENDERED', 1);
    await settle();
    expect(send).not.toHaveBeenCalled();
    expect(leafOf(1)).toBeUndefined();
  });
});

describe('只有新发出的用户消息才触发摘要上一条回复', () => {
  it('关闭立即摘要时，重绘楼层和 /comment 发出的用户消息事件不让刚写完的回复开始摘要；真正发送消息才摘要', async () => {
    settings.apiSettings.summarizeOnReplyEnd = false;
    send.mockResolvedValue(ok('林舟推门出发。'));
    await generate('normal', () => chat.push(ai('林舟推开门，雨已经停了。')));
    // 酒馆助手重绘全部楼层时，对每一楼都发一次用户消息事件，楼层号是字符串
    chat.forEach((_, i) => emit('USER_MESSAGE_RENDERED', String(i)));
    chat.push({ name: '注释', is_user: false, is_system: true, mes: '（作者注）', extra: { type: 'comment' } });
    emit('USER_MESSAGE_RENDERED', chat.length - 1);
    await settle();
    expect(send).not.toHaveBeenCalled(); expect(leafOf(1)).toBeUndefined();

    chat.push(user('继续。')); emit('USER_MESSAGE_RENDERED', chat.length - 1); await settle();
    expect(send).toHaveBeenCalledTimes(1); expect(sent(0)).toContain('林舟推开门'); expect(leafOf(1)?.text).toBe('林舟推门出发。');
    // 同一条用户消息被重绘再发一次事件，不重复处理
    emit('USER_MESSAGE_RENDERED', String(chat.length - 1)); await settle();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('/sys 旁白和插在中间的用户消息不触发', async () => {
    settings.apiSettings.summarizeOnReplyEnd = false;
    send.mockResolvedValue(ok('林舟推门出发。'));
    await generate('normal', () => chat.push(ai('林舟推开门，雨已经停了。')));
    chat.push({ name: '旁白', is_user: false, is_system: false, mes: '【状态栏】雨停', extra: { type: 'narrator' } });
    emit('USER_MESSAGE_RENDERED', chat.length - 1);
    chat.splice(1, 0, user('（补在中间的一句）'));
    emit('USER_MESSAGE_RENDERED', 1);
    await settle();
    expect(send).not.toHaveBeenCalled();
  });
});

describe('翻页重新生成时的当前故事时间', () => {
  const tagged = (start: string, body: string, end: string) => `<bbs_start>${start}</bbs_start>${body}<bbs_end>${end}</bbs_end>`;
  beforeEach(() => {
    send.mockResolvedValue(ok('摘要。'));
    chat.push(ai(tagged('2026/4/12 15:30', '林舟推开门。', '2026/4/12 15:40')), user('继续。'),
      ai(tagged('2026/4/12 15:40', '两人走到码头。', '2026/4/12 15:57')));
  });

  it('新回复写入前不从被换掉的那一页取时间；新回复写入后照常取', async () => {
    expect(latestStoryTime(chat)).toBe('2026/4/12 15:57');
    // 翻页:酒馆先把页码加一，新回复写入前这条消息里还是旧一页的正文
    chat[3].swipe_id = 1;
    emit('GENERATION_STARTED', 'swipe', {}, false);
    expect(latestStoryTime(chat)).toBe('2026/4/12 15:40');
    chat[3].mes = tagged('2026/4/12 15:40', '两人改走小路。', '2026/4/12 15:50');
    expect(latestStoryTime(chat)).toBe('2026/4/12 15:50');
    emit('CHARACTER_MESSAGE_RENDERED', 3, 'swipe');
    emit('GENERATION_ENDED', chat.length);
    expect(latestStoryTime(chat)).toBe('2026/4/12 15:50');
    await settle();
  });

  it('翻页生成失败、页码退回原页时，原页的时间照常使用', async () => {
    chat[3].swipe_id = 1;
    emit('GENERATION_STARTED', 'swipe', {}, false);
    chat[3].swipe_id = 0;
    expect(latestStoryTime(chat)).toBe('2026/4/12 15:57');
    emit('GENERATION_STOPPED');
    await settle();
  });

  it('续写不跳过末尾回复', async () => {
    emit('GENERATION_STARTED', 'continue', {}, false);
    expect(latestStoryTime(chat)).toBe('2026/4/12 15:57');
    emit('GENERATION_ENDED', chat.length);
    await settle();
  });
});
