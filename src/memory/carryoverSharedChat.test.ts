import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as context from '@/st/context';
import type { STContext, STMessage } from '@/st/context';
import { __setColdSwipeHost } from '@/st/coldSwipes';
import * as notices from '@/st/toast';
import * as vectorApi from '@/api/baibaoku';
import { apiSettings } from '@/api/settings';
import { deriveMemory } from './apply';
import * as inject from './inject';
import { computeCarryoverPlan, createNewChatWithCarryover } from './carryover';
import { loadMemory, memory } from './store';
import { MEMORY_KEY, MEMORY_VERSION, type LeafExtra } from './types';

// 「带数据创建新对话」在酒馆里的归属判断。宿主替身照酒馆 1.12.13、1.15.0 的 public/script.js 写:
// 消息数组在整个页面生命周期里是同一个对象,换聊天、新建聊天、重新载入都只是清空重填;
// 每次换聊天元数据换成新对象、聊天文件名换成新的;getContext() 每次返回新对象,其中的函数是全局函数,总是作用在「现在的聊天」上。
// 不请求模型,不连网络。
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const savedSettings = JSON.stringify(apiSettings);
const SOURCE = '角色 - 原聊天';
const OTHER = '角色 - 别的聊天';

const leaf = (id: string, text: string, delta: LeafExtra['delta'] = {}): LeafExtra => ({ id, text, delta, createdAt: 1, v: 1, swipe: 0 });
const ai = (mes: string, bbs_leaf?: LeafExtra): STMessage => ({ name: '角色', is_user: false, is_system: false, mes, swipe_id: 0, extra: bbs_leaf ? { bbs_leaf } : {} });
const user = (mes: string): STMessage => ({ name: '用户', is_user: true, is_system: false, mes, extra: {} });
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function makeTavern() {
  const chat: STMessage[] = [];
  let metadata: Record<string, unknown> = {};
  let chatId: string | undefined;
  let created = 0;
  const files = new Map<string, { chat: STMessage[]; metadata: Record<string, unknown> }>();
  const write = () => { if (chatId) files.set(chatId, clone({ chat, metadata })); };
  const fill = (id: string) => {
    chat.length = 0;
    chatId = id;
    const file = files.get(id);
    metadata = file ? clone(file.metadata) : {};
    if (file) chat.push(...clone(file.chat));
    loadMemory(); // 插件在 CHAT_CHANGED 上重新载入记忆
  };
  const saveChat = vi.fn(async () => { write(); });
  const saveMetadata = vi.fn(async () => { write(); });
  const saveMetadataDebounced = vi.fn();
  const reloadCurrentChat = vi.fn(async () => { if (chatId) fill(chatId); });
  /** 酒馆的 doNewChat:清空数组、换元数据对象、起新文件名,放进开场白并存盘。 */
  const doNewChat = vi.fn(async (_opts?: { deleteCurrentChat?: boolean }) => {
    chat.length = 0;
    metadata = {};
    chatId = `角色 - 新对话 ${++created}`;
    chat.push(ai('新对话的开场白。'));
    write();
    loadMemory();
  });
  return {
    chat, files, write, saveChat, saveMetadata, saveMetadataDebounced, reloadCurrentChat, doNewChat,
    get id() { return chatId; },
    get metadata() { return metadata; },
    context: (): STContext => ({
      chat, chatMetadata: metadata, name1: '用户', name2: '角色', characterId: 0, groupId: undefined,
      characters: [{ name: '角色', avatar: 'role.png' }],
      getCurrentChatId: () => chatId, saveChat, saveMetadata, saveMetadataDebounced, reloadCurrentChat,
    } as unknown as STContext),
    /** 写一个聊天文件(不打开)。 */
    seed(id: string, messages: STMessage[], meta: Record<string, unknown>) { files.set(id, clone({ chat: messages, metadata: meta })); },
    /** 用户打开另一个聊天。 */
    open: fill,
    file: (id: string) => JSON.stringify(files.get(id)),
  };
}
let tavern: ReturnType<typeof makeTavern>;
const view = () => JSON.stringify({ id: tavern.id, chat: tavern.chat, metadata: tavern.metadata });

beforeEach(() => {
  vi.restoreAllMocks();
  Object.assign(apiSettings, JSON.parse(savedSettings));
  apiSettings.keepRecent = 1;
  apiSettings.vector.enabled = false;
  tavern = makeTavern();
  tavern.seed(SOURCE, [
    ai('开场白。', leaf('L0', '旧叙事-0', { time: '2031/4/12 19:10', location: '旧厨房', items: { add: [{ name: '地图', qty: 2 }] }, plans: { add: [{ kind: 'plan', content: '归还地图' }] } })),
    user('第一句。'), ai('第一条回复。', leaf('L1', '旧叙事-1')),
    user('第二句。'), ai('第二条回复。', leaf('L2', '旧叙事-2', { items: { add: [{ name: '地图', qty: 1 }] } })),
  ], { [MEMORY_KEY]: { version: MEMORY_VERSION, summaries: [{ id: 'S1', text: '窗口外的旧剧情', level: 1, createdAt: 9, auto: false, childIds: ['L0', 'L1'] }] }, integrity: 'source' });
  tavern.seed(OTHER, [ai('别的开场白。'), user('别的聊天里说的话。'), ai('别的回复。', leaf('X1', '别的叙事'))],
    { [MEMORY_KEY]: { version: MEMORY_VERSION, summaries: [] }, integrity: 'other' });
  vi.spyOn(context, 'getContext').mockImplementation(() => tavern.context());
  vi.spyOn(context, 'getDoNewChat').mockImplementation(async () => tavern.doNewChat);
  vi.spyOn(notices, 'toast').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(inject, 'refreshInjection').mockImplementation(() => {});
  vi.spyOn(vectorApi, 'isBaiBaoKuAvailable').mockResolvedValue(true);
  vi.spyOn(vectorApi, 'vecBundleCreate').mockResolvedValue({ hash: 'new-hash' } as Awaited<ReturnType<typeof vectorApi.vecBundleCreate>>);
  tavern.open(SOURCE);
});
afterEach(() => {
  vi.restoreAllMocks();
  Object.assign(apiSettings, JSON.parse(savedSettings));
});

describe('消息数组始终是同一个对象的宿主', () => {
  it('照常带入：新对话写进新的聊天文件，原聊天的文件不变', async () => {
    const sameArray = tavern.chat;
    const sourceFile = tavern.file(SOURCE);
    const before = deriveMemory(tavern.chat);
    expect(computeCarryoverPlan()).toMatchObject({ hasData: true, carryStart: 4, carryCount: 1, aiCount: 1 });

    expect(await createNewChatWithCarryover()).toBe(true);

    expect(tavern.context().chat).toBe(sameArray);
    expect(tavern.id).toBe('角色 - 新对话 1');
    expect(tavern.doNewChat).toHaveBeenCalledWith({ deleteCurrentChat: false });
    // 第 0 楼是隐藏的种子摘要，后面是保留窗口里的楼层；开场白被种子摘要取代
    expect(tavern.chat).toHaveLength(2);
    expect(tavern.chat[0]).toMatchObject({ is_system: true, mes: '' });
    expect(tavern.chat[0].extra!.bbs_leaf).toMatchObject({ seed: true, text: expect.stringContaining('窗口外的旧剧情') });
    expect(tavern.chat[1]).toMatchObject({ mes: '第二条回复。', is_user: false });
    expect((tavern.metadata[MEMORY_KEY] as { summaries: unknown[] }).summaries).toHaveLength(1);
    // 状态带过去了
    const carried = deriveMemory(tavern.chat);
    expect(carried.state).toEqual(before.state);
    expect(carried.items.map(i => [i.name, i.qty])).toEqual(before.items.map(i => [i.name, i.qty]));
    expect(carried.plans.map(p => [p.content, p.status])).toEqual([['归还地图', 'open']]);
    // 存盘：建新对话前存一次原聊天，之后新对话的聊天和元数据各存一次，最后重新载入一次
    expect(tavern.saveChat).toHaveBeenCalledTimes(2);
    expect(tavern.saveMetadata).toHaveBeenCalledTimes(1);
    expect(tavern.reloadCurrentChat).toHaveBeenCalledTimes(1);
    expect(tavern.file(SOURCE)).toBe(sourceFile);
    expect(clone(tavern.files.get('角色 - 新对话 1')!.chat)).toEqual(clone(tavern.chat));
    expect(inject.refreshInjection).toHaveBeenCalledTimes(1);
    expect(notices.toast).toHaveBeenLastCalledWith(expect.stringContaining('已创建新对话'), 'success');
  });

  it('启用向量记忆时把原聊天的快照登记到新对话', async () => {
    apiSettings.vector.enabled = true;
    expect(await createNewChatWithCarryover()).toBe(true);
    expect(vectorApi.vecBundleCreate).toHaveBeenCalledWith(expect.any(String), SOURCE);
    expect(tavern.metadata.bbs_bundles).toEqual(['new-hash']);
  });

  it('建聊接口没有换聊天（聊天文件名没变）时不写入', async () => {
    tavern.doNewChat.mockImplementationOnce(async () => {});
    const before = view();
    const sourceFile = tavern.file(SOURCE);
    expect(await createNewChatWithCarryover()).toBe(false);
    expect(view()).toBe(before);
    expect(tavern.file(SOURCE)).toBe(sourceFile);
    expect(tavern.saveChat).toHaveBeenCalledTimes(1);
    expect(tavern.saveMetadata).not.toHaveBeenCalled();
    expect(notices.toast).toHaveBeenLastCalledWith(expect.stringContaining('无法确认新对话归属'), 'error');
  });

  it('建聊接口换到的是已有历史的聊天时拒绝覆盖', async () => {
    tavern.doNewChat.mockImplementationOnce(async () => { tavern.open(OTHER); });
    const otherFile = tavern.file(OTHER);
    expect(await createNewChatWithCarryover()).toBe(false);
    expect(tavern.id).toBe(OTHER);
    expect(tavern.chat.map(m => m.mes)).toEqual(['别的开场白。', '别的聊天里说的话。', '别的回复。']);
    expect(tavern.file(OTHER)).toBe(otherFile);
    expect(tavern.saveChat).toHaveBeenCalledTimes(1);
    expect(notices.toast).toHaveBeenLastCalledWith(expect.stringContaining('目标对话已有历史'), 'error');
  });

  for (const boundary of ['interface', 'available', 'bundle', 'sourceSave'] as const) {
    it(`建新对话之前（${boundary}）聊天被换走：不建新对话，不动换到的聊天`, async () => {
      apiSettings.vector.enabled = true;
      const gate = deferred();
      const entered = vi.fn();
      const wait = async () => { entered(); await gate.promise; };
      if (boundary === 'interface') vi.mocked(context.getDoNewChat).mockImplementationOnce(async () => { await wait(); return tavern.doNewChat; });
      if (boundary === 'available') vi.mocked(vectorApi.isBaiBaoKuAvailable).mockImplementationOnce(async () => { await wait(); return true; });
      if (boundary === 'bundle') vi.mocked(vectorApi.vecBundleCreate).mockImplementationOnce(async () => { await wait(); return { hash: 'new-hash' } as Awaited<ReturnType<typeof vectorApi.vecBundleCreate>>; });
      if (boundary === 'sourceSave') tavern.saveChat.mockImplementationOnce(async () => { tavern.write(); await wait(); });
      const sourceFile = tavern.file(SOURCE);
      const pending = createNewChatWithCarryover();
      await vi.waitFor(() => expect(entered).toHaveBeenCalledTimes(1));
      tavern.open(OTHER);
      const switched = view();
      const otherFile = tavern.file(OTHER);
      gate.resolve();
      expect(await pending).toBe(false);
      expect(tavern.doNewChat).not.toHaveBeenCalled();
      expect(view()).toBe(switched);
      expect(tavern.file(OTHER)).toBe(otherFile);
      expect(tavern.file(SOURCE)).toBe(sourceFile);
      expect(tavern.saveMetadata).not.toHaveBeenCalled();
      expect(notices.toast).toHaveBeenLastCalledWith(expect.stringContaining('源聊天归属已变化'), 'error');
    });
  }

  it('建新对话之前原聊天被重新载入（元数据对象换了）也停下', async () => {
    const gate = deferred();
    const entered = vi.fn();
    vi.mocked(context.getDoNewChat).mockImplementationOnce(async () => { entered(); await gate.promise; return tavern.doNewChat; });
    const pending = createNewChatWithCarryover();
    await vi.waitFor(() => expect(entered).toHaveBeenCalledTimes(1));
    await tavern.reloadCurrentChat();
    gate.resolve();
    expect(await pending).toBe(false);
    expect(tavern.doNewChat).not.toHaveBeenCalled();
    expect(tavern.id).toBe(SOURCE);
  });

  for (const boundary of ['saveChat', 'saveMetadata'] as const) {
    it(`新对话保存期间（${boundary}）聊天被换走：不动换到的聊天，不回滚到它头上`, async () => {
      const gate = deferred();
      const entered = vi.fn();
      // 建新对话前先存一次原聊天，所以新对话的聊天保存是第 2 次 saveChat
      if (boundary === 'saveChat') tavern.saveChat.mockImplementationOnce(async () => { tavern.write(); }).mockImplementationOnce(async () => { tavern.write(); entered(); await gate.promise; });
      else tavern.saveMetadata.mockImplementationOnce(async () => { tavern.write(); entered(); await gate.promise; });
      const pending = createNewChatWithCarryover();
      await vi.waitFor(() => expect(entered).toHaveBeenCalledTimes(1));
      expect(tavern.id).toBe('角色 - 新对话 1');
      tavern.open(OTHER);
      const switched = view();
      const otherFile = tavern.file(OTHER);
      const otherForest = clone(memory.summaries);
      gate.resolve();
      expect(await pending).toBe(false);
      // 共用的消息数组里现在是换到的那个聊天的楼层：既没有被写入，也没有被「恢复」成新对话原来的内容
      expect(view()).toBe(switched);
      expect(tavern.file(OTHER)).toBe(otherFile);
      expect(clone(memory.summaries)).toEqual(otherForest);
      if (boundary === 'saveChat') expect(tavern.saveMetadata).not.toHaveBeenCalled();
      expect(tavern.reloadCurrentChat).not.toHaveBeenCalled();
      expect(inject.refreshInjection).not.toHaveBeenCalled();
      expect(notices.toast).toHaveBeenLastCalledWith(expect.stringContaining('未执行磁盘回滚'), 'error');
    });
  }

  it('新对话保存失败时恢复内存里的开场白，不留下半份携带数据', async () => {
    tavern.saveChat.mockImplementationOnce(async () => { tavern.write(); }).mockImplementationOnce(async () => { throw new Error('保存失败'); });
    expect(await createNewChatWithCarryover()).toBe(false);
    expect(tavern.id).toBe('角色 - 新对话 1');
    expect(tavern.chat.map(m => m.mes)).toEqual(['新对话的开场白。']);
    expect(tavern.metadata[MEMORY_KEY]).toBeUndefined();
    expect(memory.summaries).toEqual([]);
  });

  it('最后重新载入时换到了别的聊天：不刷新注入', async () => {
    tavern.reloadCurrentChat.mockImplementationOnce(async () => { tavern.open(OTHER); });
    expect(await createNewChatWithCarryover()).toBe(false);
    expect(inject.refreshInjection).not.toHaveBeenCalled();
    // 新对话已经保存好，磁盘上的携带数据保留
    expect(tavern.files.get('角色 - 新对话 1')!.chat[0].extra!.bbs_leaf).toMatchObject({ seed: true });
  });
});

describe('TT 酒馆打开了冷分页（见 st/coldSwipes.ts）', () => {
  // 第 2 楼（第一条回复）有两页，TT 只载入了当前的第 1 页，第 2 页还在聊天文件里。
  // 切换聊天后 TT 就关掉了原聊天文件：要在建新对话之前补齐，否则新对话里那一页只剩空位。
  const rerolled = { ...leaf('L1b', '重抽那页的叙事'), swipe: 1 };
  const coldReply = (): STMessage => ({
    ...tavern.chat[2],
    swipes: ['第一条回复。', null],
    swipe_info: [{ send_date: '1', extra: { bbs_leaf: tavern.chat[2].extra!.bbs_leaf } }, null],
    tt_swipe_cold: { sourceId: 3, record: 3 },
  }) as unknown as STMessage;
  afterEach(() => { __setColdSwipeHost(null); });

  it('带过去的楼层在建新对话之前补齐没载入的分页，新对话里不留标记；原聊天里的消息不动', async () => {
    apiSettings.keepRecent = 2;
    const message = coldReply();
    tavern.chat[2] = message;
    const before = JSON.stringify(message);
    const hydrate = vi.fn(async (target: unknown) => {
      const m = target as Record<string, unknown>;
      m.swipes = ['第一条回复。', '第一条回复（重抽）。'];
      m.swipe_info = [(m.swipe_info as unknown[])[0], { send_date: '2', extra: { bbs_leaf: rerolled } }];
      delete m.tt_swipe_cold;
    });
    __setColdSwipeHost({ readColdSwipeRecord: vi.fn(), hydrateMessageSwipes: hydrate });
    expect(computeCarryoverPlan()).toMatchObject({ carryStart: 2, carryCount: 3, aiCount: 2 });

    expect(await createNewChatWithCarryover()).toBe(true);

    expect(hydrate).toHaveBeenCalledTimes(1);
    expect(hydrate.mock.invocationCallOrder[0]).toBeLessThan(tavern.doNewChat.mock.invocationCallOrder[0]);
    const carried = tavern.chat.find(m => m.mes === '第一条回复。') as unknown as { swipes: unknown[]; swipe_info: Array<{ extra: { bbs_leaf: LeafExtra } }> };
    expect(carried.swipes).toEqual(['第一条回复。', '第一条回复（重抽）。']);
    expect(carried.swipe_info[1].extra.bbs_leaf).toMatchObject({ id: 'L1b', swipe: 1 });
    expect(tavern.chat.some(m => 'tt_swipe_cold' in m)).toBe(false);
    expect(JSON.stringify(message)).toBe(before);
  });

  it('补齐失败：不建新对话，说明原因', async () => {
    apiSettings.keepRecent = 2;
    tavern.chat[2] = coldReply();
    __setColdSwipeHost({ readColdSwipeRecord: vi.fn(), hydrateMessageSwipes: async () => { throw new Error('来源 3 已关闭'); } });
    const sourceFile = tavern.file(SOURCE);
    expect(await createNewChatWithCarryover()).toBe(false);
    expect(tavern.doNewChat).not.toHaveBeenCalled();
    expect(tavern.saveChat).not.toHaveBeenCalled();
    expect(tavern.id).toBe(SOURCE);
    expect(tavern.file(SOURCE)).toBe(sourceFile);
    expect(notices.toast).toHaveBeenLastCalledWith('带数据创建新对话失败：读取 TT 酒馆未载入的回复分页失败，未创建新对话：来源 3 已关闭', 'error');
  });
});
