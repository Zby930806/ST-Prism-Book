import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import * as settings from '@/api/settings';
import * as context from '@/st/context';
import * as client from '@/api/client';
import * as notices from '@/st/toast';
import type { ApiChannel } from '@/api/settings';
import type { STContext, STMessage } from '@/st/context';
import { budgetLayout, recallMayRun } from './budget';
import { bindEngine, currentSummaryPromise, engineState, handleGenerationIntercept, regenerateFloor, setFloorOmit, summarizeFloor, summaryFailedOnPage } from './engine';
import { refreshInjection } from './inject';
import { LEDGER_PROTOCOL } from './ledgerProtocol';
import { getLeaf, leafValid } from './apply';
import { compatibilityState, memory, memoryWriteIssue, recomputeDerived, scheduleLeafFlush } from './store';
import { markRegenerating, writeItemLogTag } from './timeTag';
import { createEmptyMemory, MEMORY_KEY, MEMORY_VERSION, type LeafExtra } from './types';
import * as vector from './vector';
import * as recall from './vector/recall';

// 翻页重抽时,被换掉的那条回复还留在聊天末尾(正文是旧页的),酒馆不把它发给正文模型;点「重新生成」时酒馆先把它删掉。
// 这里按酒馆的事件顺序核对:两种重抽下「当前状态」的位置和内容相同;以及哪些摘要写下时要作废记着的召回结果。
const saved = JSON.stringify(settings.apiSettings);
const channel: ApiChannel = {
  id: 'reroll', name: '摘要渠道', url: 'https://relay.example/v1', key: 'k', model: 'm', temperature: 1,
  maxTokens: 4096, timeoutSec: 60, stream: false, prefill: false, excludeParams: [], reasoningEffort: '',
};
const CACHE_KEY = 'bbs_vec_recall_cache';
const timed = (n: number, text: string) => `<bbs_start>1998/3/${n} 09:00</bbs_start>\n${text}\n<bbs_end>1998/3/${n} 10:00</bbs_end>`;
const ai = (n: number, text = `第 ${n} 条回复的正文，捡到一枚第 ${n} 号铜钱。`): STMessage => ({ name: '角色', is_user: false, is_system: false, mes: timed(n, text), swipe_id: 0, extra: {} });
const user = (text: string): STMessage => ({ name: '林舟', is_user: true, is_system: false, mes: text, extra: {} });
const leaf = (id: string): LeafExtra => ({ id, text: `${id} 的摘要`, delta: {}, createdAt: 0, swipe: 0, v: 1 });

const handlers = new Map<string, Array<(...args: any[]) => unknown>>();
const eventNames = ['USER_MESSAGE_RENDERED', 'GENERATION_STARTED', 'GENERATION_AFTER_COMMANDS', 'GENERATION_ENDED', 'GENERATION_STOPPED',
  'CHARACTER_MESSAGE_RENDERED', 'MESSAGE_SWIPED', 'MESSAGE_SWIPE_DELETED', 'MESSAGE_EDITED', 'MESSAGE_DELETED', 'CHAT_CHANGED'];
/** 与酒馆的 eventSource.emit 相同:按注册顺序逐个 await。 */
async function emit(name: string, ...args: unknown[]) {
  for (const fn of [...(handlers.get(name) ?? [])]) await fn(...args);
}
const slots = new Map<string, { value: string; depth: number }>();
let chat: STMessage[] = [];
const exec = vi.fn(async (command: string) => {
  const m = /^\/(hide|unhide) (\d+)(?:-(\d+))?$/.exec(command);
  if (!m) throw new Error(`unexpected command ${command}`);
  for (let i = Number(m[2]); i <= Number(m[3] ?? m[2]); i++) chat[i].is_system = m[1] === 'hide';
});
const ctx = {
  chat, name1: '林舟', name2: '角色', getCurrentChatId: () => 'reroll-test', chatMetadata: {} as Record<string, unknown>,
  executeSlashCommandsWithOptions: exec,
  saveChat: vi.fn().mockResolvedValue(undefined), saveMetadataDebounced: vi.fn(),
  setExtensionPrompt: (key: string, value: string, _position: number, depth: number) => { slots.set(key, { value, depth }); },
  eventTypes: Object.fromEntries(eventNames.map(name => [name, name])),
  eventSource: {
    on: (name: string, fn: (...args: any[]) => unknown) => { handlers.set(name, [...(handlers.get(name) ?? []), fn]); },
    off: (name: string, fn: (...args: any[]) => unknown) => { handlers.set(name, (handlers.get(name) ?? []).filter(f => f !== fn)); },
  },
} as unknown as STContext;
let send: MockInstance<typeof client.requestCompletion>;
let storage: Map<string, string>;

/** 第 n 条回复在聊天里的下标(开场白是第 1 条,下标 0)。 */
const at = (n: number) => (n - 1) * 2;
/** 开场白(第 1 条)加上已经聊过的 n-1 轮;summarized 里的回复带摘要。 */
function startWith(replies: number, summarized: number[] = []) {
  chat.length = 0;
  chat.push(ai(1));
  for (let n = 2; n <= replies; n++) chat.push(user(`第 ${n - 1} 句。`), ai(n));
  for (const n of summarized) chat[at(n)].extra = { bbs_leaf: leaf(`L${n}`) };
  recomputeDerived();
}
const state = () => slots.get('baibai_book_memory_state');
const ledger = () => slots.get('baibai_book_ledger_protocol')?.value;
/** 等定时器和在飞的摘要都走完。 */
async function settle() {
  for (let i = 0; i < 8; i++) {
    await vi.advanceTimersByTimeAsync(600);
    const run = currentSummaryPromise();
    if (run) await run;
  }
}
/** 酒馆翻页生成:页码翻到新的一页(正文还是被换掉那一页的)→ 翻页事件 → 生成开始 → 选楼层之前 → 拦截器。 */
async function stSwipe() {
  const tail = chat[chat.length - 1];
  tail.swipe_id = (typeof tail.swipe_id === 'number' ? tail.swipe_id : 0) + 1;
  await emit('MESSAGE_SWIPED', chat.length - 1);
  await emit('GENERATION_STARTED', 'swipe', {}, false);
  await emit('GENERATION_AFTER_COMMANDS', 'swipe', {}, false);
  expect(await handleGenerationIntercept('swipe', vi.fn())).toBe(false);
}
type Paged = STMessage & { gen_started?: unknown; swipe_info: Array<{ send_date?: string; gen_started?: unknown; extra?: Record<string, unknown> }> };
/**
 * 第 n 条回复带着几页:texts 是各页正文,leaves 是各页分页记录里的摘要(null 是没有),shown 是显示中的页(消息上的数据取这一页的)。
 * 各页的生成时间各不相同(酒馆载入一页时和正文、extra 一起换上)。
 */
function withPages(n: number, texts: string[], leaves: Array<LeafExtra | null>, shown: number): Paged {
  const m = ai(n, texts[shown]) as Paged;
  m.swipes = texts.map(t => timed(n, t));
  m.swipe_info = texts.map((_, i) => ({ send_date: '', gen_started: `第 ${n} 条回复第 ${i + 1} 页的生成时间`, extra: leaves[i] ? { bbs_leaf: structuredClone(leaves[i]!) } : {} }));
  m.swipe_id = shown;
  m.gen_started = m.swipe_info[shown].gen_started;
  m.extra = structuredClone(m.swipe_info[shown].extra ?? {});
  return m;
}
/** 第 page 页(从 0 起)的摘要,记一个地点:从「当前状态」的地点能看出用的是哪一页的摘要。 */
const pageLeaf = (id: string, page: number, place: string, more: Partial<LeafExtra> = {}): LeafExtra => ({ ...leaf(id), swipe: page, delta: { location: place }, ...more });
/**
 * 酒馆删掉第 id 楼(默认末尾那条回复)的第 index 页(deleteSwipe),四种做法(各自的源码核对过):
 *  - st114:原版 1.13.5、1.14。去掉那一页 → 按分页记录载入第 min(index, 剩下页数-1) 页 → 删页事件 → 存盘、重载聊天。
 *  - st115:原版 1.15。去掉那一页 → 删页事件(swipe_id 还是删之前的)→ 按分页记录载入第 min(index, 剩下页数-1) 页 → 翻页事件。
 *  - st-new:原版较新的版本。新页号相对显示中的页算,发事件之前就改 swipe_id;删的是显示中那一页时事件之后载入新页、发翻页事件,删别的页时都不做。
 *  - tt:TT 酒馆 2.5.1。同 st-new,只是删的是显示中那一页时,发事件之前就载入了新页(事件之后再载入一次)。
 * swipedLate:载入新页之后先过 300 毫秒(宝书刷新的定时器先到)再发翻页事件(翻页动画慢、开着词元计数时会这样)。
 */
type Host = 'st114' | 'st115' | 'st-new' | 'tt';
async function stDeleteSwipe(index: number, host: Host = 'st115', { id = chat.length - 1, swipedLate = false } = {}) {
  const m = chat[id] as Paged;
  const current = m.swipe_id ?? 0;
  const deletedCurrent = index === current;
  m.swipes!.splice(index, 1);
  m.swipe_info.splice(index, 1);
  const len = m.swipes!.length;
  const next = host === 'st114' || host === 'st115' ? Math.min(index, len - 1)
    : index < current ? current - 1 : index > current ? current : Math.min(index, len - 1);
  const load = () => {
    const page = m.swipe_info[next];
    m.swipe_id = next; m.mes = m.swipes![next]; m.gen_started = page?.gen_started; m.extra = structuredClone(page?.extra ?? {});
  };
  if (host !== 'st115') m.swipe_id = next;
  if (host === 'st114' || (host === 'tt' && deletedCurrent)) load();
  await emit('MESSAGE_SWIPE_DELETED', { messageId: id, swipeId: index, newSwipeId: next });
  if (host === 'st114') {
    await emit('CHAT_CHANGED');
  } else if (host === 'st115' || deletedCurrent) {
    load();
    if (swipedLate) await vi.advanceTimersByTimeAsync(300);
    await emit('MESSAGE_SWIPED', id);
  }
  await vi.advanceTimersByTimeAsync(300);
}
const HOSTS: Host[] = ['st114', 'st115', 'st-new', 'tt'];
/** 酒馆翻到已有的第 page 页(不生成):先把消息上的数据存回当前页的分页记录,再载入那一页 → 翻页事件。 */
async function stSwipeTo(page: number, id = chat.length - 1) {
  const m = chat[id] as Paged;
  const cur = m.swipe_id ?? 0;
  m.swipes![cur] = m.mes;
  m.swipe_info[cur] = { ...m.swipe_info[cur], gen_started: m.gen_started, extra: structuredClone(m.extra ?? {}) };
  m.swipe_id = page; m.mes = m.swipes![page]; m.gen_started = m.swipe_info[page].gen_started; m.extra = structuredClone(m.swipe_info[page].extra ?? {});
  await emit('MESSAGE_SWIPED', id);
  await vi.advanceTimersByTimeAsync(300);
}
/** 酒馆「重新生成」:生成开始 → 选楼层之前 → 删掉末尾回复 → 拦截器。 */
async function stRegenerate() {
  await emit('GENERATION_STARTED', 'regenerate', {}, false);
  await emit('GENERATION_AFTER_COMMANDS', 'regenerate', {}, false);
  chat.length -= 1;
  await emit('MESSAGE_DELETED', chat.length);
  expect(await handleGenerationIntercept('regenerate', vi.fn())).toBe(false);
}
/**
 * 发一条消息并生成下一条回复。按酒馆 Generate 的顺序:生成开始 → 选楼层之前 → 用户消息进聊天并渲染 → 拦截器 →
 * 回复写入、渲染 → 生成结束(非流式时回复渲染在生成结束之前)。
 */
async function round(n: number) {
  await emit('GENERATION_STARTED', 'normal', {}, false);
  await emit('GENERATION_AFTER_COMMANDS', 'normal', {}, false);
  chat.push(user(`第 ${n - 1} 句。`));
  await emit('USER_MESSAGE_RENDERED', chat.length - 1);
  expect(await handleGenerationIntercept('normal', vi.fn())).toBe(false);
  chat.push(ai(n));
  await emit('CHARACTER_MESSAGE_RENDERED', chat.length - 1, 'normal');
  await emit('GENERATION_ENDED', chat.length);
  await settle();
}
/** 摘要模型:按请求里最后出现的那条回复写一句摘要,并记下那条回复里捡到的铜钱。 */
const answerWithItem: typeof client.requestCompletion = async (_channel, messages) => {
  const all = [...JSON.stringify(messages).matchAll(/第 (\d+) 条回复的正文/g)];
  const n = all[all.length - 1]?.[1] ?? '?';
  return JSON.stringify({ summary: `第 ${n} 条回复的摘要。`, stateChanges: ['items'], items: { add: [{ name: `第 ${n} 号铜钱`, qty: 1 }] } });
};

beforeAll(() => {
  vi.stubGlobal('document', { body: { dataset: {} } });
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
  Object.assign(settings.apiSettings, {
    summaryOnlyMode: false, verbosity: 'detailed', summaryMaxRetries: 0, leafBatchThreshold: 100, autoSummaryEnabled: true,
    summarizeOnReplyEnd: false, summaryDelayFloors: 0, keepRecent: 4, npcEnrichAuto: false, memoryBudgetTokens: 0,
  });
  Object.assign(settings.apiSettings.prompts, { summary: '', resummary: '', resummary2: '' });
  settings.apiSettings.vector.enabled = false;
  chat = [];
  Object.assign(ctx, { chat, chatMetadata: {}, streamingProcessor: undefined, characterId: undefined, characters: undefined });
  exec.mockClear();
  send.mockReset();
  send.mockImplementation(answerWithItem);
  slots.clear();
  storage = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
    removeItem: (k: string) => storage.delete(k),
  });
  markRegenerating(null);
  recomputeDerived();
  Object.assign(engineState, { lastError: '', lastFailure: null });
});
afterEach(async () => {
  await emit('GENERATION_STOPPED');
  await settle();
  await emit('CHAT_CHANGED');
  await vi.advanceTimersByTimeAsync(10);
  vi.clearAllTimers(); vi.useRealTimers();
});
afterAll(() => {
  Object.assign(settings.apiSettings, JSON.parse(saved));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('翻页重抽时「当前状态」的位置', () => {
  it('上一条回复有摘要：放在它之后（深度 1），与点「重新生成」相同', async () => {
    startWith(4, [1, 2, 3, 4]);
    chat.push(user('第 4 句。'), ai(5));
    await stSwipe();
    expect(state()?.depth).toBe(1);

    await emit('GENERATION_STOPPED');
    await stRegenerate();
    expect(state()?.depth).toBe(1);
  });

  it('上一条回复还没有摘要：放在它之前（深度 2），两种重抽仍相同', async () => {
    settings.apiSettings.autoSummaryEnabled = false;   // 不让这次生成顺手把它补上
    startWith(4, [1, 2, 3]);
    chat.push(user('第 4 句。'), ai(5));
    await stSwipe();
    expect(state()?.depth).toBe(2);

    await emit('GENERATION_STOPPED');
    await stRegenerate();
    expect(state()?.depth).toBe(2);
  });

  it('新的一页写进来之后，这条回复照常算最新一条', async () => {
    startWith(4, [1, 2, 3, 4]);
    chat.push(user('第 4 句。'), ai(5));
    await stSwipe();
    chat[chat.length - 1].mes = timed(5, '新的一页。');
    refreshInjection();
    expect(state()?.depth).toBe(2);   // 最新一条(第 5 条)还没有摘要:状态放在它之前
  });
});

describe('翻页重抽时「当前状态」的内容不看被换掉的那一页', () => {
  it('那一页里的话不触发生活小档案', () => {
    startWith(3, [1, 2, 3]);
    chat.push(user('第 3 句。'), ai(4, '第 4 条回复被换掉的那一页，桌上有一盘香菜。'));
    memory.lifeDetails = [{ id: 'd1', text: '不吃香菜', topics: [], anchors: ['香菜'], tier: 'active', createdAt: 1 }];
    refreshInjection();
    expect(state()?.value).toContain('不吃香菜');        // 末尾是写完的回复时照常触发
    markRegenerating(chat[chat.length - 1]);
    refreshInjection();
    expect(state()?.value).not.toContain('不吃香菜');
    chat.length -= 1;                                    // 点「重新生成」时酒馆删掉这条:同样不触发
    markRegenerating(null);
    refreshInjection();
    expect(state()?.value).not.toContain('不吃香菜');
  });

  it('伤势提醒数回复楼层时不算那一条', () => {
    startWith(11);
    memory.protagonist = { condition: '左臂骨折', conditionFloor: at(1) };
    refreshInjection();
    expect(state()?.value).toContain('记录后已过 10 个回复楼层');
    markRegenerating(chat[at(11)]);
    refreshInjection();
    expect(state()?.value).not.toContain('个回复楼层');   // 只过了 9 条,还不到提醒的楼层数
    markRegenerating(null);
    chat.length -= 1;
    refreshInjection();
    expect(state()?.value).not.toContain('个回复楼层');
  });

  it('只有那一页带物品旁注时，不注入只读账本说明，也不为它预留预算', () => {
    settings.apiSettings.memoryBudgetTokens = 6000;
    startWith(2);
    const tail = ai(3);
    tail.mes = writeItemLogTag(tail.mes, '获得 第 3 号铜钱 ×1');
    chat.push(user('第 2 句。'), tail);
    refreshInjection();
    expect(ledger()).toBe(LEDGER_PROTOCOL);
    expect(budgetLayout().ledgerReserved).toBeGreaterThan(0);
    markRegenerating(tail);
    refreshInjection();
    expect(ledger()).toBe('');
    expect(budgetLayout().ledgerReserved).toBe(0);
    chat[at(2)].mes = writeItemLogTag(chat[at(2)].mes, '获得 第 2 号铜钱 ×1');   // 前面仍发全文的回复带旁注:照常注入
    refreshInjection();
    expect(ledger()).toBe(LEDGER_PROTOCOL);
  });

  it('给向量召回留不留预算份额：数楼层时同样不算那一条', () => {
    settings.apiSettings.vector.enabled = true;
    const before = settings.apiSettings.vector.recall.minAiFloors;
    Object.assign(ctx, { characterId: 0, characters: [{ avatar: 'reroll.png' }] });
    try {
      // 「开始召回的 AI 楼数」6:第 6 条写完后算 6 条;它正在翻页重抽时只算 5 条,与点「重新生成」(酒馆先删掉它)相同
      settings.apiSettings.vector.recall.minAiFloors = 6;
      startWith(6, [1, 2, 3, 4, 5]);
      expect(recallMayRun()).toBe(true);
      markRegenerating(chat[at(6)]);
      expect(recallMayRun()).toBe(false);
      markRegenerating(null);
      chat.length -= 1;
      expect(recallMayRun()).toBe(false);
      // 保留最近 4 条:5 条回复时有一条滑出窗口;第 5 条正在翻页重抽时只算 4 条,全在窗口里,没有可召回的旧楼
      settings.apiSettings.vector.recall.minAiFloors = 0;
      startWith(5, [1, 2, 3, 4]);
      expect(recallMayRun()).toBe(true);
      markRegenerating(chat[at(5)]);
      expect(recallMayRun()).toBe(false);
    } finally {
      settings.apiSettings.vector.recall.minAiFloors = before;
    }
  });
});

describe('写下摘要时要不要作废记着的召回结果', () => {
  const remember = () => storage.set(CACHE_KEY, JSON.stringify({ key: 'reroll-test|8|aa|bb|p', text: '[相关回忆]', debug: {} }));

  it('每一轮照常为上一条回复写的摘要（仍发全文）不作废；记了物品、往正文里加了旁注也一样', async () => {
    startWith(5, [1, 2, 3, 4]);
    remember();
    await round(6);                                      // 发第 5 句:写第 5 条回复的摘要
    expect(chat[at(5)].extra?.bbs_leaf).toBeTruthy();
    expect(chat[at(5)].mes).toContain('<bbs_items');
    expect(storage.has(CACHE_KEY)).toBe(true);
  });

  it('翻页重抽期间为上一条回复补写的摘要同样不作废', async () => {
    settings.apiSettings.keepRecent = 1;                 // 只保留 1 条:不算被换掉的那条,上一条回复才在窗口里
    startWith(4, [1, 2, 3]);
    chat.push(user('第 4 句。'), ai(5));
    remember();
    await stSwipe();                                     // 第 4 条还没有摘要,这次生成前补上
    await settle();
    expect(chat[at(4)].extra?.bbs_leaf).toBeTruthy();
    expect(storage.has(CACHE_KEY)).toBe(true);
  });

  it('给保留窗口之外的楼层补写摘要：照旧作废', async () => {
    settings.apiSettings.keepRecent = 2;
    startWith(5, [2, 3, 4, 5]);
    remember();
    expect(await summarizeFloor(at(1))).toBe('done');
    expect(storage.has(CACHE_KEY)).toBe(false);
  });

  it('重新摘要已有的一条（即使仍发全文）：照旧作废', async () => {
    startWith(5, [1, 2, 3, 4, 5]);
    remember();
    expect(await regenerateFloor(at(5))).toBe(true);
    expect(storage.has(CACHE_KEY)).toBe(false);
  });

  it('手动给仍发全文的楼层补写摘要：不作废', async () => {
    startWith(5, [1, 2, 3, 5]);
    remember();
    expect(await summarizeFloor(at(4))).toBe('done');
    expect(storage.has(CACHE_KEY)).toBe(true);
  });

  it('把楼层标为番外、取消番外：保留窗口跟着变，作废，清掉上一次召回注入的内容，并让向量索引对一次账', async () => {
    const sync = vi.spyOn(vector, 'scheduleVectorIndex').mockImplementation(() => {});
    const drop = vi.spyOn(recall, 'dropRecallInjection').mockImplementation(() => {});
    startWith(6, [1, 2, 3, 4, 5, 6]);
    remember();
    await setFloorOmit(at(5), true);
    expect(chat[at(5)].extra?.bbs_omit).toBe(true);
    expect(storage.has(CACHE_KEY)).toBe(false);
    expect(sync).toHaveBeenCalledTimes(1);
    expect(drop).toHaveBeenCalledTimes(1);
    remember();
    await setFloorOmit(at(5), true);      // 已经是番外:什么也没变,不作废
    expect(storage.has(CACHE_KEY)).toBe(true);
    expect(sync).toHaveBeenCalledTimes(1);
    expect(drop).toHaveBeenCalledTimes(1);
    await setFloorOmit(at(5), false);
    expect(chat[at(5)].extra?.bbs_omit).toBeUndefined();
    expect(storage.has(CACHE_KEY)).toBe(false);
    expect(sync).toHaveBeenCalledTimes(2);
    expect(drop).toHaveBeenCalledTimes(2);
    sync.mockRestore();
    drop.mockRestore();
  });
});

describe('删掉楼层', () => {
  it('清掉上一次召回注入的内容；翻页、编辑不清', async () => {
    const drop = vi.spyOn(recall, 'dropRecallInjection').mockImplementation(() => {});
    startWith(3, [1, 2]);
    await emit('MESSAGE_SWIPED', at(3));
    await emit('MESSAGE_EDITED', at(3));
    await vi.advanceTimersByTimeAsync(10);
    expect(drop).not.toHaveBeenCalled();
    chat.length -= 1;
    await emit('MESSAGE_DELETED', chat.length);
    expect(drop).toHaveBeenCalledTimes(1);
    drop.mockRestore();
  });
});

describe('删掉一条回复的某一页之后', () => {
  it.each(HOSTS)('%s：提前补摘失败后删除前一页，失败标记仍跟随原回复', async host => {
    startWith(3, [1, 2]);
    const m = chat[at(3)] = withPages(3, ['旧的一页。', '这页暂时失败。'], [null, null], 1);
    send.mockRejectedValue(new Error('测试：模拟暂时失败'));
    expect(await summarizeFloor(at(3))).toBe('failed');
    expect(summaryFailedOnPage(m)).toBe(true);
    await stDeleteSwipe(0, host);
    expect(m.swipe_id).toBe(0);
    expect(summaryFailedOnPage(m)).toBe(true);
  });

  it.each(HOSTS)('%s：删除失败的那一页，换上来的回复不继承失败状态', async host => {
    startWith(3, [1, 2]);
    const m = chat[at(3)] = withPages(3, ['这页暂时失败。', '新的一页。'], [null, null], 0);
    send.mockRejectedValue(new Error('测试：模拟暂时失败'));
    expect(await summarizeFloor(at(3))).toBe('failed');
    await stDeleteSwipe(0, host);
    expect(m.swipe_id).toBe(0);
    expect(summaryFailedOnPage(m)).toBe(false);
  });

  it('两页分别失败，补摘任一页成功只清理自己的失败标记', async () => {
    startWith(3, [1, 2]);
    const m = chat[at(3)] = withPages(3, ['第一个回答。', '第二个回答。'], [null, null], 0);
    const show = (i: number) => {
      m.swipe_id = i;
      m.mes = m.swipes![i];
      m.extra = structuredClone(m.swipe_info[i].extra ?? {});
    };
    send.mockRejectedValue(new Error('测试：模拟暂时失败'));
    expect(await summarizeFloor(at(3))).toBe('failed');
    show(1);
    expect(await summarizeFloor(at(3))).toBe('failed');
    show(0);
    expect(summaryFailedOnPage(m)).toBe(true);
    send.mockImplementation(answerWithItem);
    expect(await summarizeFloor(at(3))).toBe('done');
    expect(summaryFailedOnPage(m)).toBe(false);
    show(1);
    expect(summaryFailedOnPage(m)).toBe(true);
  });

  it.each(['st114', 'st-new', 'tt'] as Host[])('%s：删别的页时酒馆不再发翻页事件，宝书自己刷新：被删那页的摘要上面有总结时，总结作废', async host => {
    const sync = vi.spyOn(vector, 'scheduleVectorIndex').mockImplementation(() => {});
    startWith(4, [1, 2, 3, 4]);
    // 第 5 条回复两页:甲(有摘要 L5甲,第 1 页,已并进总结 S1)、乙(显示中,有摘要 L5乙);删掉甲
    chat.push(user('第 4 句。'), withPages(5, ['第 5 条回复的正文，第一页。', '第 5 条回复的正文，第二页。'], [pageLeaf('L5甲', 0, '第5号码头'), pageLeaf('L5乙', 1, '第5号茶楼')], 1));
    memory.summaries = [{ id: 'S1', level: 1, text: '第 4、5 条回复的总结', childIds: ['L4', 'L5甲'], createdAt: 1 } as never];
    recomputeDerived();
    await stDeleteSwipe(0, host);
    expect(leafValid(chat[at(5)])).toBe(true);
    expect(memory.state.location).toBe('第5号茶楼');
    expect(memory.summaries.map(x => x.id)).not.toContain('S1');
    expect(sync).toHaveBeenCalled();                    // 被删那页的摘要要从向量索引里对掉
    sync.mockRestore();
  });

  it.each(HOSTS)('%s：删掉显示中的那一页，后面那一页带着它的摘要副本挪上来，不当成这一页的摘要；发下一句时给它写摘要', async host => {
    startWith(4, [1, 2, 3, 4]);
    // 第 5 条回复三页:甲没有摘要;乙有摘要(第 2 页);丙是从乙翻出来的,带着乙的摘要副本
    const copy = pageLeaf('L5乙', 1, '第5号茶楼');
    chat.push(user('第 4 句。'), withPages(5, ['第 5 条回复的正文，第一页。', '第 5 条回复的正文，第二页。', '第 5 条回复的正文，第三页。'], [null, copy, copy], 1));
    recomputeDerived();
    expect(memory.state.location).toBe('第5号茶楼');
    await stDeleteSwipe(1, host);
    expect(chat[at(5)].mes).toContain('第三页');
    expect(leafValid(chat[at(5)])).toBe(false);
    expect(memory.state.location).not.toBe('第5号茶楼');
    await round(6);
    expect(leafValid(chat[at(5)])).toBe(true);
    expect(getLeaf(chat[at(5)])?.id).not.toBe('L5乙');
    expect(JSON.stringify(send.mock.calls[0][1])).toContain('第三页');
  });

  it.each(HOSTS)('%s：删掉前面一页，挪上来那一页自己的摘要照样算数；再往右翻出新的一页，生成时和生成后都不沿用它', async host => {
    startWith(4, [1, 2, 3, 4]);
    chat.push(user('第 4 句。'), withPages(5, ['第 5 条回复的正文，第一页。', '第 5 条回复的正文，第二页。', '第 5 条回复的正文，第三页。'], [null, null, pageLeaf('L5丙', 2, '第5号当铺')], 1));
    recomputeDerived();
    await stDeleteSwipe(1, host);
    expect(chat[at(5)].mes).toContain('第三页');
    expect(leafValid(chat[at(5)])).toBe(true);
    expect(memory.state.location).toBe('第5号当铺');
    await stSwipe();                                   // 往右翻出新的一页(第 3 页),消息上还是第三页那份数据
    expect(state()?.value).not.toContain('第5号当铺');
    expect(leafValid(chat[at(5)])).toBe(false);
  });

  // st114 在通知插件之前就按分页记录载入了新的一页,只在消息上的摘要已经丢了(1.4.24 也一样),不在这一项里
  it.each(HOSTS.filter(h => h !== 'st114'))('%s：用 /delswipe 删掉没在显示的那一页，显示中那一页只在消息上的摘要保留下来，手动修改也留在原处', async host => {
    startWith(4, [1, 2, 3, 4]);
    const m = withPages(5, ['第 5 条回复的正文，第一页。', '第 5 条回复的正文，第二页。'], [null, null], 1);
    // 发下一句时写的,还没同步进分页记录;上面还有一条手动修改
    m.extra = { bbs_leaf: pageLeaf('L5乙', 1, '第5号茶楼', { manualOps: { items: { add: [{ name: '手动加的灯笼', qty: 1 }] } } }) };
    chat.push(user('第 4 句。'), m);
    recomputeDerived();
    await stDeleteSwipe(0, host);
    expect(chat[at(5)].mes).toContain('第二页');
    expect(leafValid(chat[at(5)])).toBe(true);
    expect(getLeaf(chat[at(5)])?.id).toBe('L5乙');
    expect(memory.state.location).toBe('第5号茶楼');
    expect(JSON.stringify(getLeaf(chat[at(5)])?.manualOps)).toContain('手动加的灯笼');
    expect(getLeaf(chat[at(4)])?.manualOps).toBeUndefined();
  });

  it('st-new：删掉显示中的最后一页(新页是前一页)时，手动修改照样移到前一条有效摘要', async () => {
    startWith(4, [1, 2, 3, 4]);
    const manual = pageLeaf('L5乙', 1, '第5号茶楼', { manualOps: { items: { add: [{ name: '手动加的灯笼', qty: 1 }] } } });
    chat.push(user('第 4 句。'), withPages(5, ['第 5 条回复的正文，第一页。', '第 5 条回复的正文，第二页。'], [null, manual], 1));
    recomputeDerived();
    await stDeleteSwipe(1, 'st-new');
    expect(chat[at(5)].mes).toContain('第一页');
    expect(JSON.stringify(getLeaf(chat[at(4)])?.manualOps)).toContain('手动加的灯笼');
  });

  it.each(['st115', 'st-new'] as Host[])('%s：删掉显示中的那一页时，它摘要上的手动修改移到前一条有效摘要', async host => {
    startWith(4, [1, 2, 3, 4]);
    const manual = pageLeaf('L5甲', 0, '第5号码头', { manualOps: { items: { add: [{ name: '手动加的灯笼', qty: 1 }] } } });
    chat.push(user('第 4 句。'), withPages(5, ['第 5 条回复的正文，第一页。', '第 5 条回复的正文，第二页。'], [manual, null], 0));
    recomputeDerived();
    expect(memory.items.map(i => i.name)).toContain('手动加的灯笼');
    await stDeleteSwipe(0, host);
    expect(JSON.stringify(getLeaf(chat[at(4)])?.manualOps)).toContain('手动加的灯笼');
    expect(memory.items.map(i => i.name)).toContain('手动加的灯笼');
  });

  it.each([['st114', false], ['st115', false], ['st115', true], ['st-new', false], ['st-new', true], ['tt', false]] as Array<[Host, boolean]>)(
    '%s(翻页事件在刷新之后才到：%s)：删掉的那一页的摘要已并进总结时，那条总结作废，不进只读保护', async (host, late) => {
      startWith(4, [1, 2, 3, 4]);
      chat.push(user('第 4 句。'), withPages(5, ['第 5 条回复的正文，第一页。', '第 5 条回复的正文，第二页。'], [pageLeaf('L5甲', 0, '第5号码头'), pageLeaf('L5乙', 1, '第5号茶楼')], 0));
      const s1 = { id: 'S1', level: 1, text: '第 4、5 条回复的总结', childIds: ['L4', 'L5甲'], createdAt: 1 };
      memory.summaries = [structuredClone(s1)] as never;
      (ctx.chatMetadata as Record<string, unknown>)[MEMORY_KEY] = { version: MEMORY_VERSION, summaries: [s1] };
      recomputeDerived();
      expect(memoryWriteIssue()).toBe('');
      vi.mocked(notices.toast).mockClear();
      await stDeleteSwipe(0, host, { swipedLate: late });
      expect(memory.summaries.map(x => x.id)).not.toContain('S1');
      expect(memoryWriteIssue()).toBe('');
      expect(compatibilityState.mode).toBe('ready');
      expect(vi.mocked(notices.toast).mock.calls.filter(([text]) => String(text).startsWith('删掉回复的一页后'))).toHaveLength(1);
      expect(leafValid(chat[at(5)])).toBe(true);           // 乙挪到第 1 页,自己的摘要照样算数
      expect(memory.state.location).toBe('第5号茶楼');
    });

  it.each(['st-new', 'tt'] as Host[])('%s：在选页窗口里删掉开场白没在显示的页(开场白正文里的宏已经换成名字)，开场白的摘要照样算数', async host => {
    startWith(4, [1, 2, 3, 4]);
    const g = chat[0] as Paged;
    const texts = ['{{char}}在码头等{{user}}。', '{{char}}在茶楼等{{user}}。', '{{char}}在当铺等{{user}}。'];
    g.swipes = texts.map(t => timed(1, t));
    g.swipe_info = texts.map((_, i) => ({ send_date: '', gen_started: `开场白第 ${i + 1} 页`, extra: i === 2 ? { bbs_leaf: pageLeaf('L1丙', 2, '第1号当铺') } : {} }));
    g.swipe_id = 2;
    g.gen_started = '开场白第 3 页';
    g.mes = timed(1, '角色在当铺等林舟。');
    g.extra = { bbs_leaf: pageLeaf('L1丙', 2, '第1号当铺') };
    recomputeDerived();
    expect(leafValid(chat[0])).toBe(true);
    await stDeleteSwipe(0, host, { id: 0 });          // 删第 1 页:显示中的那一页挪到第 2 页
    expect(chat[0].swipe_id).toBe(1);
    expect(leafValid(chat[0])).toBe(true);
    await stDeleteSwipe(0, host, { id: 0 });          // 再删紧挨在它前面的那一页:新页号等于删的页
    expect(chat[0].swipe_id).toBe(0);
    expect(leafValid(chat[0])).toBe(true);
    expect(getLeaf(chat[0])?.id).toBe('L1丙');
  });

  it('st115：删掉显示中的那一页、后面那一页正文与它相同：后面那一页挪上来后用的是它自己的摘要', async () => {
    startWith(4, [1, 2, 3, 4]);
    const same = '第 5 条回复的正文，两页一样。';
    chat.push(user('第 4 句。'), withPages(5, ['第 5 条回复的正文，第一页。', same, same], [null, pageLeaf('L5乙', 1, '第5号茶楼'), pageLeaf('L5丙', 2, '第5号当铺')], 1));
    recomputeDerived();
    await stDeleteSwipe(1, 'st115');
    expect(getLeaf(chat[at(5)])?.id).toBe('L5丙');
    expect(leafValid(chat[at(5)])).toBe(true);
    expect(memory.state.location).toBe('第5号当铺');
  });

  it('st-new：删掉显示中的最后一页、它的正文与前一页相同、带着前一页的旧副本：前一页后来重写的摘要不被旧副本盖掉', async () => {
    startWith(4, [1, 2, 3, 4]);
    const same = '第 5 条回复的正文，两页一样。';
    // 丙是从乙翻出来的(带着乙当时的摘要 L5乙);之后翻回乙重新摘要成 L5乙新,再翻到丙删掉它
    chat.push(user('第 4 句。'), withPages(5, ['第 5 条回复的正文，第一页。', same, same], [null, pageLeaf('L5乙新', 1, '第5号新茶楼'), pageLeaf('L5乙', 1, '第5号茶楼')], 2));
    recomputeDerived();
    await stDeleteSwipe(2, 'st-new');
    expect(chat[at(5)].swipe_id).toBe(1);
    expect(getLeaf(chat[at(5)])?.id).toBe('L5乙新');
    expect(leafValid(chat[at(5)])).toBe(true);
    expect(memory.state.location).toBe('第5号新茶楼');
  });

  it('st115：用 /delswipe 删掉第一页、显示随后跳到新的第一页：之前显示的那一页只在消息上的摘要存回它挪到的位置，翻回去照样算数', async () => {
    startWith(4, [1, 2, 3, 4]);
    const m = withPages(5, ['第 5 条回复的正文，第一页。', '第 5 条回复的正文，第二页。', '第 5 条回复的正文，第三页。'], [null, pageLeaf('L5乙', 1, '第5号茶楼'), null], 2);
    m.extra = { bbs_leaf: pageLeaf('L5丙', 2, '第5号当铺') };   // 发下一句时写的,还没同步进分页记录
    chat.push(user('第 4 句。'), m);
    recomputeDerived();
    await stDeleteSwipe(0, 'st115');
    expect(chat[at(5)].mes).toContain('第二页');
    expect(getLeaf(chat[at(5)])?.id).toBe('L5乙');
    expect(leafValid(chat[at(5)])).toBe(true);
    await stSwipeTo(1);
    expect(chat[at(5)].mes).toContain('第三页');
    expect(getLeaf(chat[at(5)])?.id).toBe('L5丙');
    expect(leafValid(chat[at(5)])).toBe(true);
    expect(memory.state.location).toBe('第5号当铺');
  });

  it('st114：删完酒馆存盘、重载聊天，重载期间聊天是空的：到点的定时器不清理总结、不存盘，重载完照常', async () => {
    startWith(4, [1, 2, 3, 4]);
    chat.push(user('第 4 句。'), withPages(5, ['第 5 条回复的正文，第一页。', '第 5 条回复的正文，第二页。'], [pageLeaf('L5甲', 0, '第5号码头'), pageLeaf('L5乙', 1, '第5号茶楼')], 1));
    const s1 = { id: 'S1', level: 1, text: '第 1、2 条回复的总结', childIds: ['L1', 'L2'], createdAt: 1 };
    const s2 = { id: 'S2', level: 1, text: '第 4、5 条回复的总结', childIds: ['L4', 'L5甲'], createdAt: 2 };
    memory.summaries = [structuredClone(s1), structuredClone(s2)] as never;
    (ctx.chatMetadata as Record<string, unknown>)[MEMORY_KEY] = { version: MEMORY_VERSION, summaries: [s1, s2] };
    recomputeDerived();
    expect(memoryWriteIssue()).toBe('');
    const saveChat = (ctx as unknown as { saveChat: ReturnType<typeof vi.fn> }).saveChat;
    saveChat.mockClear();
    vi.mocked(notices.toast).mockClear();
    // 1.14:去掉第 1 页(甲)→ 载入新的第 1 页(乙)→ 删页事件 → 存盘 → 重载聊天:先把聊天清空,读回来以后再填
    const m = chat[at(5)] as Paged;
    m.swipes!.splice(0, 1);
    m.swipe_info.splice(0, 1);
    m.swipe_id = 0; m.mes = m.swipes![0]; m.gen_started = m.swipe_info[0].gen_started; m.extra = structuredClone(m.swipe_info[0].extra ?? {});
    await emit('MESSAGE_SWIPE_DELETED', { messageId: at(5), swipeId: 0, newSwipeId: 0 });
    expect(memory.summaries.map(s => s.id)).toEqual(['S1']);       // 甲页的摘要已经不在了:S2 当场作废
    scheduleLeafFlush();                                            // 比如刚写完一条摘要、还没落盘
    const stored = JSON.parse(JSON.stringify({ chat, metadata: ctx.chatMetadata }));
    chat.length = 0;
    await vi.advanceTimersByTimeAsync(3000);                        // 读回来之前,刷新和落盘的定时器都到点了
    expect(memory.summaries.map(s => s.id)).toEqual(['S1']);       // 没有把 S1 当成残缺的清掉
    expect(vi.mocked(notices.toast).mock.calls.filter(([text]) => String(text).includes('已作废'))).toHaveLength(1);
    expect(saveChat).not.toHaveBeenCalled();                        // 没有存成一份空聊天
    chat.push(...stored.chat);
    Object.assign(ctx, { chatMetadata: stored.metadata });
    await emit('CHAT_CHANGED');
    await vi.advanceTimersByTimeAsync(300);
    expect(leafValid(chat[at(5)])).toBe(true);
    expect(memoryWriteIssue()).toBe('');
  });

  it('st115：只读保护期间照样换算页码(没记页码的旧摘要也一样)，只是不移手动修改、不清理总结', async () => {
    startWith(4, [1, 2, 3, 4]);
    const manual = pageLeaf('L5甲', 0, '第5号码头', { manualOps: { items: { add: [{ name: '手动加的灯笼', qty: 1 }] } } });
    const legacy: Partial<LeafExtra> = pageLeaf('L5旧', 0, '第5号旧码头');
    delete legacy.swipe;                                // 旧版本写的、没记页码的摘要(在第 2 页上,本来就不算数)
    chat.push(user('第 4 句。'), withPages(5, ['第 5 条回复的正文，第一页。', '第 5 条回复的正文，第二页。', '第 5 条回复的正文，第三页。'], [manual, legacy as LeafExtra, pageLeaf('L5丙', 2, '第5号当铺')], 0));
    const broken = { id: 'S0', level: 1, text: '引用了不存在的摘要', childIds: ['不存在的摘要'], createdAt: 1 };
    memory.summaries = [structuredClone(broken)] as never;
    (ctx.chatMetadata as Record<string, unknown>)[MEMORY_KEY] = { version: MEMORY_VERSION, summaries: [broken] };
    expect(memoryWriteIssue()).not.toBe('');
    await stDeleteSwipe(0, 'st115');
    const pages = (chat[at(5)] as Paged).swipe_info;
    expect(pages[0].extra?.bbs_leaf).toMatchObject({ id: 'L5旧', swipe: 1 });   // 挪到第 1 页,仍不算数
    expect(leafValid(chat[at(5)])).toBe(false);
    expect(pages[1].extra?.bbs_leaf).toMatchObject({ id: 'L5丙', swipe: 1 });
    expect(getLeaf(chat[at(4)])?.manualOps).toBeUndefined();
    expect(memory.summaries.map(s => s.id)).toEqual(['S0']);
    expect(memoryWriteIssue()).not.toBe('');
  });
});
