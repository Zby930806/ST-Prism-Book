import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as client from '@/api/client';
import * as settings from '@/api/settings';
import * as context from '@/st/context';
import type { STContext, STMessage } from '@/st/context';
import * as notices from '@/st/toast';
import { __setColdSwipeHost, type ColdRef } from '@/st/coldSwipes';
import { bindEngine } from './engine';
import { compatibilityState, loadMemory, memory } from './store';
import { createEmptyMemory, MEMORY_KEY, MEMORY_VERSION, type LeafExtra } from './types';

// 引擎在 TT 酒馆读完没载入的回复分页之后补做的清理(见 engine.ts 的 onColdPagesLoaded、apply.ts 的 pruneBrokenComps)。
// 宿主和事件按酒馆的 eventSource 模拟,冷分页的读回接口照 TT 2.5.1 写。不请求模型,不连网络。
const original = { autoSummaryEnabled: settings.apiSettings.autoSummaryEnabled, vector: settings.apiSettings.vector.enabled };
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const leaf = (id: string, swipe: number): LeafExtra => ({ id, text: `摘要 ${id}`, delta: {}, createdAt: 1, swipe, v: 1 });

/** 一楼 AI 回复:两页,当前在第 2 页。 */
function floor(i: number): STMessage {
  return {
    name: '角色', is_user: false, is_system: false, mes: `第 ${i} 楼第 2 页`, swipe_id: 1,
    swipes: [`第 ${i} 楼第 1 页`, `第 ${i} 楼第 2 页`],
    swipe_info: [{ send_date: '1', extra: { bbs_leaf: leaf(`a${i}`, 0) } }, { send_date: '2', extra: { bbs_leaf: leaf(`b${i}`, 1) } }],
    extra: { bbs_leaf: leaf(`b${i}`, 1) },
  } as unknown as STMessage;
}
/** TT 冷分页载入的样子:只留当前页,其余是空位,带着标记。 */
function cold(message: STMessage, i: number): STMessage {
  const m = clone(message) as unknown as Record<string, unknown>;
  m.swipes = (m.swipes as unknown[]).map((value, page) => (page === 1 ? value : null));
  m.swipe_info = (m.swipe_info as unknown[]).map((value, page) => (page === 1 ? value : null));
  m.tt_swipe_cold = { sourceId: 7, record: i + 1 };
  return m as unknown as STMessage;
}

const handlers = new Map<string, Array<(...args: any[]) => unknown>>();
const eventNames = ['USER_MESSAGE_RENDERED', 'GENERATION_STARTED', 'GENERATION_AFTER_COMMANDS', 'GENERATION_ENDED', 'GENERATION_STOPPED',
  'CHARACTER_MESSAGE_RENDERED', 'MESSAGE_SWIPED', 'MESSAGE_EDITED', 'MESSAGE_DELETED', 'CHAT_CHANGED'];
/** 与酒馆的 eventSource.emit 相同:按注册顺序逐个 await。 */
async function emit(name: string, ...args: unknown[]) {
  for (const fn of [...(handlers.get(name) ?? [])]) await fn(...args);
}
const ctx = {
  chat: [] as STMessage[], chatMetadata: {} as Record<string, unknown>, name1: '用户', name2: '角色',
  saveChat: vi.fn().mockResolvedValue(undefined), saveMetadataDebounced: vi.fn(), saveMetadata: vi.fn().mockResolvedValue(undefined),
  setExtensionPrompt: vi.fn(), getCurrentChatId: () => 'tt-cold-engine',
  eventTypes: Object.fromEntries(eventNames.map(name => [name, name])),
  eventSource: {
    on: (name: string, fn: (...args: any[]) => unknown) => { handlers.set(name, [...(handlers.get(name) ?? []), fn]); },
    off: (name: string, fn: (...args: any[]) => unknown) => { handlers.set(name, (handlers.get(name) ?? []).filter(f => f !== fn)); },
  },
};

beforeAll(() => {
  vi.stubGlobal('document', { body: { dataset: {} } });
  vi.spyOn(context, 'getContext').mockImplementation(() => ctx as unknown as STContext);
  vi.spyOn(context, 'getCheckWorldInfo').mockResolvedValue(null);
  vi.spyOn(settings, 'engineActiveHere').mockReturnValue(true);
  vi.spyOn(settings, 'getChannelForTask').mockReturnValue(null);
  vi.spyOn(client, 'mainApiAvailable').mockReturnValue(true);
  vi.spyOn(client, 'requestViaMainApi').mockRejectedValue(new Error('不该请求模型'));
  vi.spyOn(notices, 'toast').mockImplementation(() => {});
  bindEngine();
});
beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(memory, createEmptyMemory());
  settings.apiSettings.autoSummaryEnabled = false;
  settings.apiSettings.vector.enabled = false;
  vi.mocked(notices.toast).mockClear();
  ctx.saveMetadataDebounced.mockClear();
});
afterEach(() => {
  __setColdSwipeHost(null);
  vi.clearAllTimers();
  vi.useRealTimers();
  settings.apiSettings.autoSummaryEnabled = original.autoSummaryEnabled;
  settings.apiSettings.vector.enabled = original.vector;
});
afterAll(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('删楼后作废总结(TT 酒馆打开了冷分页)', () => {
  it('还有没读过的冷分页时先读入,读完再作废并提示', async () => {
    const full = [floor(0), floor(1), floor(2)];
    // 总结只引用当前页上的摘要:载入时都看得到,不读冷分页
    ctx.chat = [cold(full[0], 0), cold(full[1], 1), clone(full[2])];
    ctx.chatMetadata = { [MEMORY_KEY]: { version: MEMORY_VERSION, summaries: [{ id: 'S1', text: '总结', level: 1, createdAt: 2, auto: false, childIds: ['b0', 'b1', 'b2'] }] } };
    const reads: ColdRef[] = [];
    __setColdSwipeHost({
      readColdSwipeRecord: async ref => { reads.push(ref); return clone(full[ref.record - 1]); },
      hydrateMessageSwipes: async () => { throw new Error('不该补齐'); },
    });
    loadMemory();
    expect(compatibilityState).toMatchObject({ mode: 'ready', coldPending: false });
    expect(reads).toEqual([]);

    ctx.chat.splice(1, 1);
    await emit('MESSAGE_DELETED', 1);
    await vi.advanceTimersByTimeAsync(300);

    expect(reads).toEqual([{ sourceId: 7, record: 1 }]);
    expect(memory.summaries).toEqual([]);
    expect(ctx.saveMetadataDebounced).toHaveBeenCalled();
    expect(notices.toast).toHaveBeenCalledTimes(1);
    expect(notices.toast).toHaveBeenCalledWith('包含已失效摘要的 1 条总结（L1 1 条）已作废；逐楼摘要保留，之后会按设置重新合并。', 'info');
  });

  it('没有冷分页时照旧:删楼后立刻作废并提示', async () => {
    ctx.chat = [floor(0), floor(1), floor(2)];
    ctx.chatMetadata = { [MEMORY_KEY]: { version: MEMORY_VERSION, summaries: [{ id: 'S1', text: '总结', level: 1, createdAt: 2, auto: false, childIds: ['b0', 'b1', 'b2'] }] } };
    loadMemory();
    ctx.chat.splice(1, 1);
    await emit('MESSAGE_DELETED', 1);
    await vi.advanceTimersByTimeAsync(300);
    expect(memory.summaries).toEqual([]);
    expect(notices.toast).toHaveBeenCalledWith(expect.stringContaining('楼层删除后，包含其摘要的 1 条总结（L1 1 条）已作废'), 'info');
  });
});
