import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as settings from '@/api/settings';
import * as context from '@/st/context';
import type { STContext, STMessage } from '@/st/context';
import * as notices from '@/st/toast';
import { __setColdSwipeHost, coldRef, completeCopy, isColdMessage, readColdRecord, type ColdRef, type ColdSwipeHost } from '@/st/coldSwipes';
import { deleteLeafAt, deleteSummarySubtrees, editLeafAt, pruneBrokenComps } from './apply';
import { coldPageInfo, loadColdPages } from './coldPages';
import { checkCompatibility, compatibilityState, loadMemory, memory, memoryWriteIssue, onColdPagesLoaded, waitForColdPages } from './store';
import { createEmptyMemory, MEMORY_KEY, MEMORY_VERSION, type LeafExtra, type MemSummary } from './types';

// TT 酒馆(TauriTavern)的「冷分页」:载入聊天时,除最后一楼外有多个回复分页的楼层只保留当前那一页,
// 其余 swipes[i]、swipe_info[i] 是 null,消息上带 tt_swipe_cold: { sourceId, record }(record 是聊天文件里的序号,0 是文件头)。
// 宿主替身照 TT 2.5.1 的 chat-payload-transport.js 写:readColdSwipeRecord 读出原记录,hydrateMessageSwipes 原地补齐空位并去掉标记。
// 不请求模型,不连网络。
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const savedSettings = JSON.stringify(settings.apiSettings);
type Loose = Record<string, unknown>;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

const leaf = (id: string, swipe: number): LeafExtra => ({ id, text: `摘要 ${id}`, delta: {}, createdAt: 1, swipe, v: 1 });
const summary = (id: string, childIds: string[]): MemSummary => ({ id, text: `总结 ${id}`, level: 1, createdAt: 2, auto: false, childIds });

/** 一楼 AI 回复:两页,当前在第 2 页。第 1 页的摘要是 a<i>,第 2 页的是 b<i>。 */
function floor(i: number): STMessage {
  return {
    name: '角色', is_user: false, is_system: false, mes: `第 ${i} 楼第 2 页`, swipe_id: 1,
    swipes: [`第 ${i} 楼第 1 页`, `第 ${i} 楼第 2 页`],
    swipe_info: [{ send_date: '1', extra: { bbs_leaf: leaf(`a${i}`, 0) } }, { send_date: '2', extra: { bbs_leaf: leaf(`b${i}`, 1) } }],
    extra: { bbs_leaf: leaf(`b${i}`, 1) },
  } as unknown as STMessage;
}

/** TT 冷分页载入的样子:只留当前页,其余是空位,带着标记(聊天文件里的序号 = 楼层 + 1)。 */
function cold(message: STMessage, i: number, sourceId = 7): STMessage {
  const m = clone(message) as unknown as Loose;
  const current = message.swipe_id ?? 0;
  m.swipes = (m.swipes as unknown[]).map((value, page) => (page === current ? value : null));
  m.swipe_info = (m.swipe_info as unknown[]).map((value, page) => (page === current ? value : null));
  m.tt_swipe_cold = { sourceId, record: i + 1 };
  return m as unknown as STMessage;
}

/** 三楼 AI 回复,前两楼是冷分页(TT 不对最后一楼这样做)。总结 S1 引用每楼第 1 页的摘要:其中两条在没载入的分页上。 */
function scenario(more: MemSummary[] = []) {
  const full = [floor(0), floor(1), floor(2)];
  const chat = [cold(full[0], 0), cold(full[1], 1), clone(full[2])];
  const raw = { version: MEMORY_VERSION, summaries: [summary('S1', ['a0', 'a1', 'a2']), ...more] };
  return { full, chat, raw };
}

interface FakeTT extends ColdSwipeHost {
  reads: ColdRef[];
  fail: Error | null;
  gate: Promise<void> | null;
}
/** TT 的读回接口。full 是聊天文件里的原记录(第 i 楼在序号 i + 1)。 */
function fakeTT(full: STMessage[], sourceId = 7): FakeTT {
  const original = (ref: ColdRef) => {
    if (ref.sourceId !== sourceId) throw new Error(`来源 ${ref.sourceId} 已关闭`);
    const record = full[ref.record - 1];
    if (!record) throw new Error(`没有第 ${ref.record} 条记录`);
    return record as unknown as Loose;
  };
  const tt: FakeTT = {
    reads: [], fail: null, gate: null,
    async readColdSwipeRecord(ref) {
      tt.reads.push({ ...ref });
      if (tt.gate) await tt.gate;
      if (tt.fail) throw tt.fail;
      return clone(original(ref));
    },
    async hydrateMessageSwipes(message) {
      const m = message as Loose;
      const ref = coldRef(m);
      if (!ref) return;
      const record = original(ref);
      for (const key of ['swipes', 'swipe_info']) {
        const live = Array.isArray(m[key]) ? m[key] as unknown[] : [];
        m[key] = (record[key] as unknown[]).map((value, page) => live[page] ?? clone(value));
      }
      delete m.tt_swipe_cold;
    },
  };
  __setColdSwipeHost(tt);
  return tt;
}

function useChat(chat: STMessage[], raw: unknown, chatId = 'tt-cold-chat') {
  const host = {
    chat, chatMetadata: { [MEMORY_KEY]: raw } as Loose,
    name1: '用户', name2: '角色', getCurrentChatId: () => chatId,
    saveChat: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    saveMetadata: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    saveMetadataDebounced: vi.fn(), setExtensionPrompt: vi.fn(),
  };
  vi.spyOn(context, 'getContext').mockImplementation(() => host as unknown as STContext);
  return host;
}

function expectNoSave(host: ReturnType<typeof useChat>) {
  expect(host.saveChat).not.toHaveBeenCalled();
  expect(host.saveMetadata).not.toHaveBeenCalled();
  expect(host.saveMetadataDebounced).not.toHaveBeenCalled();
}

const storedIds = (host: ReturnType<typeof useChat>) => ((host.chatMetadata[MEMORY_KEY] as { summaries: MemSummary[] }).summaries).map(s => s.id);

let afterLoad: ReturnType<typeof vi.fn<() => void>>;
beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(memory, createEmptyMemory());
  Object.assign(compatibilityState, {
    mode: 'ready', leaves: 0, summaries: 0, issues: [], conversion: [], repairable: [], frozenFloors: [], coldPending: false, converting: false, coldError: '',
  });
  vi.spyOn(notices, 'toast').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('不该连网络'); }));
  afterLoad = vi.fn<() => void>();
  onColdPagesLoaded(afterLoad);
});
afterEach(() => {
  __setColdSwipeHost(null);
  onColdPagesLoaded(() => {});
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Object.assign(settings.apiSettings, JSON.parse(savedSettings));
});

describe('冷分页的标记和读回', () => {
  it('认标记:来源是非负整数,序号从 1 起;认不出的标记仍算冷分页', () => {
    expect(coldRef({ tt_swipe_cold: { sourceId: 0, record: 1 } })).toEqual({ sourceId: 0, record: 1 });
    for (const marker of [{ sourceId: -1, record: 1 }, { sourceId: 1.5, record: 1 }, { sourceId: '1', record: 1 }, { sourceId: 1, record: 0 }, { sourceId: 1 }, {}, 'cold', [7, 1]]) {
      expect(coldRef({ tt_swipe_cold: marker }), JSON.stringify(marker)).toBeNull();
      expect(isColdMessage({ tt_swipe_cold: marker })).toBe(true);
    }
    expect(isColdMessage({ tt_swipe_cold: null })).toBe(false);
    expect(isColdMessage({ swipes: ['一页'] })).toBe(false);
    expect(isColdMessage(null)).toBe(false);
  });

  it('完整拷贝:在拷贝上补齐空位、去掉标记,原消息不动;没有标记的照样深拷贝', async () => {
    const full = floor(0);
    const message = cold(full, 0);
    const before = JSON.stringify(message);
    fakeTT([full]);
    const copy = await completeCopy(message);
    expect(copy).not.toBe(message);
    expect(copy).toEqual(full);
    expect(JSON.stringify(message)).toBe(before);

    const plain = floor(1);
    const plainCopy = await completeCopy(plain);
    expect(plainCopy).toEqual(plain);
    expect(plainCopy).not.toBe(plain);
  });

  it('完整拷贝:标记认不出来、TT 没有补齐、TT 报错时都抛错', async () => {
    fakeTT([floor(0)]);
    await expect(completeCopy({ ...cold(floor(0), 0), tt_swipe_cold: { sourceId: 'x', record: 1 } })).rejects.toThrow('回复分页的标记认不出来');
    __setColdSwipeHost({ readColdSwipeRecord: async () => null, hydrateMessageSwipes: async () => {} });
    await expect(completeCopy(cold(floor(0), 0))).rejects.toThrow('TT 酒馆没有补齐回复分页');
    await expect(readColdRecord({ sourceId: 7, record: 1 })).rejects.toThrow('TT 酒馆读回的原记录不是一条消息');
    __setColdSwipeHost({ readColdSwipeRecord: async () => ({}), hydrateMessageSwipes: async () => { throw new Error('来源 7 已关闭'); } });
    await expect(completeCopy(cold(floor(0), 0))).rejects.toThrow('来源 7 已关闭');
  });
});

describe('读出没载入的分页上的摘要', () => {
  it('只看原记录里、当前消息上还是空位的分页;读完不再算没读过', async () => {
    const { full, chat } = scenario();
    const tt = fakeTT(full);
    expect(coldPageInfo(chat)).toMatchObject({ unchecked: true, issues: [] });
    await loadColdPages(chat, () => true);
    const info = coldPageInfo(chat);
    expect(info.unchecked).toBe(false);
    expect([...info.valid]).toEqual(['a0', 'a1']);
    expect([...info.intact]).toEqual(['a0', 'a1']);
    expect(tt.reads).toEqual([{ sourceId: 7, record: 1 }, { sourceId: 7, record: 2 }]);
    // 已经读过的不再读
    await loadColdPages(chat, () => true);
    expect(tt.reads).toHaveLength(2);
  });

  it('读的期间标记变了(重新载入了聊天):这条不记,仍算没读过', async () => {
    const { full, chat } = scenario();
    const tt = fakeTT(full);
    const gate = deferred();
    tt.gate = gate.promise;
    const pending = loadColdPages(chat, () => true);
    (chat[0] as unknown as Loose).tt_swipe_cold = { sourceId: 8, record: 1 };
    gate.resolve();
    await pending;
    const info = coldPageInfo(chat);
    expect(info.unchecked).toBe(true);
    expect([...info.valid]).toEqual(['a1']);
  });

  it('读失败时抛错;换了聊天时停下;标记认不出来时一条也不读', async () => {
    const { full, chat } = scenario();
    const tt = fakeTT(full);
    tt.fail = new Error('来源 7 已关闭');
    await expect(loadColdPages(chat, () => true)).rejects.toThrow('来源 7 已关闭');
    expect(coldPageInfo(chat).unchecked).toBe(true);

    tt.fail = null;
    tt.reads.length = 0;
    await loadColdPages(chat, () => false);
    expect(tt.reads).toEqual([]);

    (chat[1] as unknown as Loose).tt_swipe_cold = { sourceId: 7 };
    await expect(loadColdPages(chat, () => true)).rejects.toThrow('有楼层的回复分页标记认不出来');
    expect(tt.reads).toEqual([]);
  });
});

describe('载入记忆(TT 酒馆打开了冷分页)', () => {
  it('总结引用的摘要在没载入的分页上:先只读,读完重新核对后恢复;不保存,消息也不动', async () => {
    const { full, chat, raw } = scenario();
    const host = useChat(chat, raw);
    const tt = fakeTT(full);
    const before = JSON.stringify({ chat, metadata: host.chatMetadata });
    loadMemory();
    expect(compatibilityState).toMatchObject({ mode: 'protected', coldPending: true, repairable: [] });
    expect(compatibilityState.issues).toEqual(['有楼层的其他回复分页还没从 TT 酒馆读入，读入后会重新核对']);
    expect(memoryWriteIssue()).toBe('正在从 TT 酒馆读入未载入的回复分页，读完会自动重新核对，请稍候。');
    expect(memory.summaries).toEqual([]);

    await waitForColdPages(15_000);
    expect(compatibilityState).toMatchObject({ mode: 'ready', coldPending: false, issues: [], coldError: '' });
    expect(memoryWriteIssue()).toBe('');
    expect(memory.summaries.map(s => s.id)).toEqual(['S1']);
    expect(tt.reads).toEqual([{ sourceId: 7, record: 1 }, { sourceId: 7, record: 2 }]);
    expect(afterLoad).toHaveBeenCalledTimes(1);
    await vi.runAllTimersAsync();
    expectNoSave(host);
    expect(JSON.stringify({ chat, metadata: host.chatMetadata })).toBe(before);
    expect(chat.map(isColdMessage)).toEqual([true, true, false]);
    expect(notices.toast).not.toHaveBeenCalled();
  });

  it('分支聊天:读入之前不自动删总结;读完都找到了,什么也不删', async () => {
    const { full, chat, raw } = scenario();
    const host = useChat(chat, raw);
    host.chatMetadata.main_chat = '原聊天';
    fakeTT(full);
    loadMemory();
    expect(compatibilityState).toMatchObject({ mode: 'protected', coldPending: true, repairable: [] });
    expect(storedIds(host)).toEqual(['S1']);
    await waitForColdPages(15_000);
    expect(compatibilityState.mode).toBe('ready');
    expect(memory.summaries.map(s => s.id)).toEqual(['S1']);
    await vi.runAllTimersAsync();
    expectNoSave(host);
    expect(notices.toast).not.toHaveBeenCalled();
  });

  it('读完之后仍找不到的才算残缺:普通聊天提示清理', async () => {
    const { full, chat, raw } = scenario([summary('S2', ['gone'])]);
    const host = useChat(chat, raw);
    fakeTT(full);
    loadMemory();
    expect(compatibilityState).toMatchObject({ mode: 'protected', coldPending: true, repairable: [] });
    await waitForColdPages(15_000);
    expect(compatibilityState).toMatchObject({ mode: 'protected', coldPending: false, repairable: ['S2'] });
    expect(compatibilityState.issues).toEqual(['总结 S2 引用的历史记录缺失：gone']);
    expect(memoryWriteIssue()).toContain('清理残缺的总结');
    expectNoSave(host);
  });

  it('读完之后仍找不到的才算残缺:分支聊天照旧在载入时清理掉', async () => {
    const { full, chat, raw } = scenario([summary('S2', ['gone'])]);
    const host = useChat(chat, raw);
    host.chatMetadata.main_chat = '原聊天';
    fakeTT(full);
    loadMemory();
    expect(host.saveMetadataDebounced).not.toHaveBeenCalled();
    await waitForColdPages(15_000);
    expect(compatibilityState.mode).toBe('ready');
    expect(memory.summaries.map(s => s.id)).toEqual(['S1']);
    expect(storedIds(host)).toEqual(['S1']);
    expect(host.saveMetadataDebounced).toHaveBeenCalledTimes(1);
    expect(notices.toast).toHaveBeenCalledWith(expect.stringContaining('其中 1 条总结'), 'info');
  });

  it('读失败:保持只读并说明原因;重新核对不再读,重新载入聊天(元数据换了对象)才再读', async () => {
    const { full, chat, raw } = scenario();
    const host = useChat(chat, raw);
    const tt = fakeTT(full);
    tt.fail = new Error('来源 7 已关闭');
    loadMemory();
    await waitForColdPages(15_000);
    expect(compatibilityState).toMatchObject({ mode: 'protected', coldPending: true, coldError: '来源 7 已关闭' });
    expect(memoryWriteIssue()).toBe('读取 TT 酒馆未载入的回复分页失败（来源 7 已关闭），旧记忆暂时只读。可以重新载入聊天再试；不要清理总结或全部重新摘要。');
    expect(console.warn).toHaveBeenCalled();
    expect(afterLoad).not.toHaveBeenCalled();

    const reads = tt.reads.length;
    tt.fail = null;
    checkCompatibility();
    expect(compatibilityState.coldError).toBe('来源 7 已关闭');
    expect(tt.reads).toHaveLength(reads);

    host.chatMetadata = { ...host.chatMetadata };
    loadMemory();
    await waitForColdPages(15_000);
    expect(compatibilityState).toMatchObject({ mode: 'ready', coldPending: false, coldError: '' });
    expect(memory.summaries.map(s => s.id)).toEqual(['S1']);
    expectNoSave(host);
  });

  it('没载入的分页上的摘要结构有问题:读完后进入只读保护并说明,不给清理', async () => {
    const { full, chat, raw } = scenario();
    ((full[0] as unknown as { swipe_info: Array<{ extra: { bbs_leaf: LeafExtra } }> }).swipe_info[0].extra.bbs_leaf as unknown as Loose).v = 99;
    useChat(chat, raw);
    fakeTT(full);
    loadMemory();
    await waitForColdPages(15_000);
    expect(compatibilityState).toMatchObject({ mode: 'protected', coldPending: false, repairable: [] });
    expect(compatibilityState.issues).toContain('历史分页摘要：摘要版本尚未支持');
  });

  it('读的期间 TT 补齐了某一楼(翻页、编辑之前会这样):照样核对通过', async () => {
    const { full, chat, raw } = scenario();
    useChat(chat, raw);
    const tt = fakeTT(full);
    const gate = deferred();
    tt.gate = gate.promise;
    loadMemory();
    expect(compatibilityState.coldPending).toBe(true);
    await tt.hydrateMessageSwipes(chat[0]);
    gate.resolve();
    await waitForColdPages(15_000);
    expect(isColdMessage(chat[0])).toBe(false);
    expect(compatibilityState.mode).toBe('ready');
    expect(memory.summaries.map(s => s.id)).toEqual(['S1']);
  });

  it('发送前最多等 15 秒:一直读不完也不会卡住;没有在读的立刻返回', async () => {
    const { full, chat, raw } = scenario();
    useChat(chat, raw);
    const tt = fakeTT(full);
    tt.gate = new Promise(() => {});
    loadMemory();
    let done = false;
    const waiting = waitForColdPages(15_000).then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(14_999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    expect(compatibilityState).toMatchObject({ mode: 'protected', coldPending: true });

    const ready = scenario();
    ready.raw.summaries = [summary('S1', ['b0', 'b1', 'b2'])];
    useChat(ready.chat, ready.raw, 'tt-cold-ready');
    loadMemory();
    expect(compatibilityState).toMatchObject({ mode: 'ready', coldPending: false });
    let quick = false;
    void waitForColdPages(15_000).then(() => { quick = true; });
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(quick).toBe(true);
  });

  it('清理残缺总结时还有没读过的分页:这次先不删,读完之后再清理', async () => {
    // 总结只引用当前页上的摘要:载入时都看得到,不读冷分页
    const { full, chat, raw } = scenario();
    raw.summaries = [summary('S1', ['b0', 'b1', 'b2'])];
    const host = useChat(chat, raw);
    const tt = fakeTT(full);
    loadMemory();
    expect(compatibilityState).toMatchObject({ mode: 'ready', coldPending: false });
    expect(tt.reads).toEqual([]);

    chat.splice(1, 1); // 删掉第 1 楼,b1 没了
    const loaded = new Promise<void>(resolve => onColdPagesLoaded(resolve));
    expect(pruneBrokenComps()).toBe(false);
    expect(memory.summaries.map(s => s.id)).toEqual(['S1']);
    expect(host.saveMetadataDebounced).not.toHaveBeenCalled();
    await loaded;
    expect(tt.reads).toEqual([{ sourceId: 7, record: 1 }]);
    expect(pruneBrokenComps()).toBe(true);
    expect(memory.summaries).toEqual([]);
    expect(host.saveMetadataDebounced).toHaveBeenCalledTimes(1);
  });
});

describe('当前回复上的手动修改', () => {
  const pages = (m: STMessage) => (m as STMessage & { swipe_info: ({ extra: NonNullable<STMessage['extra']> } | null)[] }).swipe_info;

  it('编辑当前页同时更新分页记录，冷页仍为空位，其他插件和另一页不改', async () => {
    const { full, chat, raw } = scenario();
    useChat(chat, raw);
    const tt = fakeTT(full);
    loadMemory();
    await waitForColdPages(15_000);
    const m = chat[0];
    const page = pages(m)[1]!;
    page.extra.foreign = { keep: true };
    expect(editLeafAt(0, '南站会合', '下午', '傍晚')).toBe(true);
    expect(page.extra.bbs_leaf).toMatchObject({ text: '南站会合', timeStart: '下午', delta: { time: '傍晚' } });
    expect(page.extra.bbs_leaf).not.toBe(m.extra!.bbs_leaf);
    expect(page.extra.foreign).toEqual({ keep: true });
    expect(pages(m)[0]).toBeNull();
    await tt.hydrateMessageSwipes(m);
    expect(pages(m)[0]!.extra.bbs_leaf).toEqual(leaf('a0', 0));
    expect(pages(m)[1]!.extra.bbs_leaf?.text).toBe('南站会合');
    expect(memory.summaries.map(s => s.id)).toEqual(['S1']);
  });

  it('删除同步清掉当前页上的同一份摘要，不让它撑住失效的上层总结，保留冷页的总结', async () => {
    const { full, chat, raw } = scenario([summary('S2', ['b0', 'b1']), { ...summary('S3', ['S2']), level: 2 }]);
    useChat(chat, raw);
    const tt = fakeTT(full);
    loadMemory();
    await waitForColdPages(15_000);
    const m = chat[0];
    const page = pages(m)[1]!;
    page.extra.foreign = '其他插件';
    expect(deleteLeafAt(0)).toBe(true);
    expect(page.extra).toEqual({ foreign: '其他插件' });
    expect(memory.summaries.map(s => s.id)).toEqual(['S1']);
    await tt.hydrateMessageSwipes(m);
    expect(pages(m)[0]!.extra.bbs_leaf).toEqual(leaf('a0', 0));
    expect(pages(m)[1]!.extra.bbs_leaf).toBeUndefined();
  });

  it('批量删除也不在原版的当前分页留下旧副本，别页不动', () => {
    const { full, raw } = scenario([summary('S2', ['b0', 'b1'])]);
    useChat(full, raw);
    loadMemory();
    expect(deleteSummarySubtrees(['S2'])).toMatchObject({ leaves: 2, summaries: 1 });
    for (const i of [0, 1]) {
      expect(pages(full[i])[1]!.extra.bbs_leaf).toBeUndefined();
      expect(pages(full[i])[0]!.extra.bbs_leaf).toEqual(leaf('a' + i, 0));
    }
    expect(pages(full[2])[1]!.extra.bbs_leaf).toEqual(leaf('b2', 1));
  });
});
