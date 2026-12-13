import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { STContext, STMessage } from '@/st/context';
import type { LeafForIndex } from './index';

// 重新生成、翻页时的召回:翻页时被换掉的那条回复还留在聊天末尾(酒馆不发它),点「重新生成」时酒馆先把它删掉。
// 这里核对两种重抽看到的是同一个聊天、认的是同一份记着的结果。时间标签、旁注用真实的 timeTag.ts,其余是本地模拟。
const mocks = vi.hoisted(() => ({
  context: null as unknown as STContext,
  settings: {
    memoryBudgetTokens: 0, keepRecent: 4, customStripTags: [] as string[], summaryOnlyMode: false,
    vector: {
      enabled: true,
      embedding: { url: 'u', key: 'k', model: 'emb', timeoutSec: 10, retries: 1 },
      rerank: { url: '', key: '', model: '', timeoutSec: 20, retries: 1 },
      queryRewrite: { url: '', key: '', model: 'chat', timeoutSec: 90, retries: 1 },
      recall: {} as Record<string, unknown>,
    },
  },
  bundles: [] as string[],
  leaves: [] as LeafForIndex[],
  memory: {
    npcs: [] as { name: string }[], items: [] as { name: string }[], scenes: [] as { name: string }[], summaries: [],
    state: { location: '', locationPath: undefined as string[] | undefined, sceneFocus: null },
  },
  index: vi.fn(), rewrite: vi.fn(), embed: vi.fn(), search: vi.fn(), rerank: vi.fn(),
}));
vi.mock('@/st/context', () => ({ getContext: () => mocks.context }));
vi.mock('@/api/settings', () => ({ engineActiveHere: () => true, apiSettings: mocks.settings }));
vi.mock('../store', () => ({ memoryWriteIssue: () => '', memory: mocks.memory }));
// 与 engine.ts 相同的算法:保留最后 keepRecent 条 AI 楼
vi.mock('../engine', () => {
  const isAiFloor = (m: STMessage | undefined) => !!m && !m.is_user && !m.extra?.bbs_omit && typeof m.mes === 'string' && !!m.mes.trim() && !(m.is_system && m.extra?.type);
  return {
    isAiFloor,
    resolveKeepStart: (chat: STMessage[]) => {
      const ai = chat.flatMap((m, i) => (isAiFloor(m) ? [i] : []));
      const keep = mocks.settings.keepRecent;
      if (!ai.length) return 0;
      if (keep <= 0) return chat.length;
      return ai.length <= keep ? 0 : ai[ai.length - keep];
    },
  };
});
// 摘要按页码认,与 apply.ts 的 leafValid 相同
vi.mock('../apply', () => ({
  getLeaf: (m: STMessage | undefined) => m?.extra?.bbs_leaf ?? null,
  leafValid: (m: STMessage | undefined) => !!m?.extra?.bbs_leaf && ((m.extra.bbs_leaf as { swipe?: number }).swipe ?? 0) === (typeof m.swipe_id === 'number' ? m.swipe_id : 0),
  classifyNpcPresence: () => 'absent',
}));
vi.mock('../budget', () => ({ estimateTokens: (s: string) => s.length, slotBudget: () => 5000, BUDGET_NOTICE: '[预算提示]' }));
vi.mock('../inject', () => ({ selectInjectionNodes: () => [] }));
vi.mock('../prompts', () => ({ MEMORY_BRIEFING_NOTE: '〔开头说明〕' }));
vi.mock('../timeRel', () => ({ relativeTimeLabel: () => '' }));
vi.mock('./index', () => ({ ensureRecallIndex: mocks.index, collectLeaves: (chat: STMessage[]) => [...mocks.leaves, ...chat.flatMap((m, msgIndex) => {
  const l = m.extra?.bbs_leaf;
  if (!l || (l.swipe ?? 0) !== (m.swipe_id ?? 0) || m.extra?.bbs_omit) return [];
  return [{ leafId: l.id, msgIndex, document: l.text, mesFull: m.mes, storyTime: '', docHash: l.text, payloadHash: m.mes }];
})] }));
vi.mock('./rewrite', () => ({ rewriteQuery: mocks.rewrite }));
vi.mock('./embed', () => ({ embedTexts: mocks.embed, encodeFloat32Base64: () => 'v', rerankDocuments: mocks.rerank }));
vi.mock('./store', () => ({ vecSearch: mocks.search }));
vi.mock('./scope', () => ({
  currentVectorDb: () => 'db', currentBundleHashes: () => mocks.bundles,
  currentChatId: () => 'A', currentChatScope: () => 'chat:A',
  recallScopes: () => ['chat:A', ...mocks.bundles.map(h => `bundle:${h}`)],
}));

import { clearRecallInjection, dropRecallInjection, runVectorRecall } from './recall';
import { snapshotRecallDebug } from './debug';
import { markRegenerating, writeItemLogTag, writeVarLogTag } from '../timeTag';

const RECALL = {
  injectionDepth: 1, minAiFloors: 0, rerankCandidates: 10, embeddingThreshold: 0.8,
  rerankThreshold: 0.9, fullTextCount: 2, finalRecallCount: 5, keywordRoute: false, presentBoost: false, stickyTurns: 0,
};
const CACHE_KEY = 'bbs_vec_recall_cache';
const timed = (n: number, text: string) => `<bbs_start>1998/3/${n} 09:00</bbs_start>\n${text}\n<bbs_end>1998/3/${n} 10:00</bbs_end>`;
const user = (n: number): STMessage => ({ name: '林舟', is_user: true, is_system: false, mes: `第 ${n} 句。` });
/** 第 n 条回复;默认在第一页、带这一页的摘要。 */
const ai = (n: number, patch: Partial<STMessage> = {}): STMessage => ({
  name: '角色', is_user: false, is_system: false, mes: timed(n, `第 ${n} 条回复的正文。`), swipe_id: 0,
  extra: { bbs_leaf: { id: `L${n}`, text: `L${n}的摘要`, delta: {}, swipe: 0, v: 1 } as never }, ...patch,
});
/** 聊到第 n 条回复(每条都有摘要),再发出第 n+1 句。 */
function sentAfter(replies: number): STMessage[] {
  const chat: STMessage[] = [];
  for (let n = 1; n <= replies; n++) chat.push(user(n), ai(n));
  chat.push(user(replies + 1));
  return chat;
}
/** 第 n 条回复被换掉的那一页:酒馆已把页码翻到新的一页,正文还是旧页的,它的摘要属于旧页。 */
const oldPage = (n: number): STMessage => ai(n, { mes: timed(n, `第 ${n} 条回复被换掉的那一页。`), swipe_id: 1 });
const hit = (leafId: string, scope = 'chat:A') => ({ leafId, scope, similarity: 0.9, queryIndex: 0, document: `${leafId}的摘要`, mesFull: null, storyTime: null, msgIndex: 1 });

const slot = vi.fn();
const injected = () => String(slot.mock.lastCall?.[1] ?? '');
let chat: STMessage[];
function useChat(messages: STMessage[]) {
  chat = messages;
  mocks.context = { chat, chatMetadata: {}, name1: '林舟', name2: '角色', getCurrentChatId: () => 'A', setExtensionPrompt: slot } as unknown as STContext;
}
/** 翻页:末尾放上被换掉的那一页并标记(酒馆翻页生成开始时的样子)。 */
function swipeTail(n: number) {
  chat.push(oldPage(n));
  markRegenerating(chat[chat.length - 1]);
}
const excluded = (call = 0): string[] => mocks.search.mock.calls[call][3].excludeLeafIds;
const status = () => snapshotRecallDebug().status;

let storage: Map<string, string>;
beforeEach(() => {
  vi.resetAllMocks();
  mocks.settings.keepRecent = 4;
  mocks.settings.vector.recall = { ...RECALL };
  mocks.bundles = [];
  mocks.leaves = [];
  Object.assign(mocks.memory, { npcs: [], items: [], scenes: [] });
  useChat(sentAfter(6));
  clearRecallInjection();
  slot.mockClear();
  mocks.index.mockResolvedValue(undefined);
  mocks.rewrite.mockResolvedValue({ intent: '回忆', queries: ['旧事'] });
  mocks.embed.mockResolvedValue([new Float32Array([1, 0])]);
  mocks.search.mockResolvedValue({ results: [hit('L1')] });
  mocks.rerank.mockRejectedValue(new Error('rerank 未配置'));
  storage = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
    removeItem: (k: string) => storage.delete(k),
  });
});
afterEach(() => {
  markRegenerating(null);
  clearRecallInjection();
  vi.unstubAllGlobals();
});

describe('翻页重新生成时,被换掉的那条回复不算', () => {
  it('仍发全文的最早那条回复照样排除,不会再被召回一遍', async () => {
    // 保留最近 4 条:发消息生成第 7 条时,第 3–6 条发全文
    await runVectorRecall();
    expect(excluded()).toEqual(['L3', 'L4', 'L5', 'L6']);

    // 翻页重抽第 7 条:酒馆不发末尾这条,发全文的仍是第 3–6 条(第 7 条旧页的摘要不属于新的一页,本来就不在其中)
    storage.clear();
    mocks.search.mockClear();
    swipeTail(7);
    await runVectorRecall();
    expect(excluded()).toEqual(['L3', 'L4', 'L5', 'L6']);
  });

  it('点「重新生成」和翻页排除的楼层相同', async () => {
    // 第 7 条已经写完,点「重新生成」:酒馆先删掉它
    await runVectorRecall();
    const regenerate = excluded();
    storage.clear();
    mocks.search.mockClear();
    swipeTail(7);
    await runVectorRecall();
    expect(excluded()).toEqual(regenerate);
  });

  it('没有在翻页时,末尾已经写完的回复照常算进窗口', async () => {
    chat.push(ai(7));           // 第 7 条写完了,不发用户消息、接着生成下一条
    await runVectorRecall();
    expect(excluded()).toEqual(['L4', 'L5', 'L6', 'L7']);
  });

  it('开始召回的 AI 楼数:被换掉的那条不算在内,与发消息、重新生成时数到的相同', async () => {
    mocks.settings.vector.recall = { ...RECALL, minAiFloors: 7 };
    await runVectorRecall();                      // 发消息:6 条回复,不到 7
    expect(status()).toContain('未召回');
    swipeTail(7);
    await runVectorRecall();                      // 翻页重抽第 7 条:仍是 6 条
    expect(status()).toContain('未召回');
    expect(mocks.rewrite).not.toHaveBeenCalled();
    markRegenerating(null);                       // 第 7 条定稿后接着生成下一条:7 条
    await runVectorRecall();
    expect(mocks.rewrite).toHaveBeenCalledTimes(1);
  });
});

describe('一次召回从头到尾读同一份聊天', () => {
  it('交给查询重写的就是开始时取好的那份(翻页时不含被换掉的那一页)', async () => {
    swipeTail(7);
    await runVectorRecall();
    const passed = mocks.rewrite.mock.calls[0][1] as STMessage[];
    expect(passed).toHaveLength(chat.length - 1);
    expect(passed[passed.length - 1]).toBe(chat[chat.length - 2]);   // 末尾是第 7 句用户发言
  });

  it('召回进行到一半「正在翻页」的标记被清掉(别的生成结束了):排除的楼层仍按开始时的聊天算', async () => {
    swipeTail(7);
    let release!: (value: { intent: string; queries: string[] }) => void;
    mocks.rewrite.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const running = runVectorRecall();
    await vi.waitFor(() => expect(mocks.rewrite).toHaveBeenCalledTimes(1));
    markRegenerating(null);
    release({ intent: '回忆', queries: ['旧事'] });
    await running;
    expect(excluded()).toEqual(['L3', 'L4', 'L5', 'L6']);
    // 记下的结果仍在发消息、重新生成用的那个 key 下:清掉标记之前算的 key 没有变
    chat.pop();
    await runVectorRecall();
    expect(status()).toContain('复用缓存');
  });

  it('聊天里只有正在翻页的那一条:没有可读的对话,不召回也不写槽', async () => {
    mocks.bundles = ['old'];
    useChat([oldPage(1)]);
    markRegenerating(chat[0]);
    await runVectorRecall();
    expect(mocks.rewrite).not.toHaveBeenCalled();
    expect(slot).not.toHaveBeenCalled();
  });
});

describe('重新生成、翻页认的是同一份召回结果', () => {
  it('发消息之后重新生成、再翻页:都沿用发消息时那一次的结果', async () => {
    await runVectorRecall();                      // 发消息
    expect(injected()).toContain('L1的摘要');
    await runVectorRecall();                      // 重新生成(末尾回复已被酒馆删掉,聊天与发消息时相同)
    expect(status()).toContain('复用缓存');
    swipeTail(7);
    slot.mockClear();
    await runVectorRecall();                      // 翻页
    expect(status()).toContain('复用缓存');
    expect(injected()).toContain('L1的摘要');
    expect(mocks.rewrite).toHaveBeenCalledTimes(1);
    expect(mocks.search).toHaveBeenCalledTimes(1);
  });

  it('被换掉那一页写的是什么,不影响认哪一份结果', async () => {
    await runVectorRecall();
    swipeTail(7);
    await runVectorRecall();
    markRegenerating(null);
    chat[chat.length - 1].mes = timed(7, '又一页,正文完全不同。');
    markRegenerating(chat[chat.length - 1]);
    await runVectorRecall();
    expect(mocks.rewrite).toHaveBeenCalledTimes(1);
  });

  it('摘要给上一条回复加了物品、变量旁注,重新生成时仍认得出上一次的结果', async () => {
    await runVectorRecall();
    const prev = chat[chat.length - 2];           // 第 6 条回复
    const before = prev.mes;
    prev.mes = writeVarLogTag(writeItemLogTag(prev.mes, '获得 铜钱 ×1'), '变更 好感 3→4');
    expect(prev.mes).not.toBe(before);
    expect(prev.mes).toContain('<bbs_items');
    await runVectorRecall();
    expect(status()).toContain('复用缓存');
    expect(mocks.rewrite).toHaveBeenCalledTimes(1);
  });

  it('没有时间标签的旧回复,旁注接在正文末尾,同样认得出', async () => {
    chat[chat.length - 2].mes = '第 6 条回复，没有时间标签。';
    await runVectorRecall();
    chat[chat.length - 2].mes = writeItemLogTag(chat[chat.length - 2].mes, '失去 钥匙 ×1');
    await runVectorRecall();
    expect(mocks.rewrite).toHaveBeenCalledTimes(1);
  });

  it('上一条回复的正文改了、用户这句话改了:重新召回', async () => {
    await runVectorRecall();
    chat[chat.length - 2].mes = timed(6, '第 6 条回复改写过了。');
    await runVectorRecall();
    expect(mocks.rewrite).toHaveBeenCalledTimes(2);
    chat[chat.length - 1].mes = '第 7 句改了。';
    await runVectorRecall();
    expect(mocks.rewrite).toHaveBeenCalledTimes(3);
  });

  it('不发用户消息、接着生成下一条回复:多了一条定稿的回复,重新召回;之后翻页这条新回复沿用', async () => {
    await runVectorRecall();                      // 生成第 7 条
    chat.push(ai(7));                             // 第 7 条定稿
    await runVectorRecall();                      // 接着生成第 8 条:读到的对话多了第 7 条
    expect(mocks.rewrite).toHaveBeenCalledTimes(2);
    swipeTail(8);
    await runVectorRecall();                      // 翻页重抽第 8 条
    expect(mocks.rewrite).toHaveBeenCalledTimes(2);
    expect(status()).toContain('复用缓存');
  });

  it('用户这句话之后不发给正文模型的消息(番外楼、隐藏的楼层、函数调用的调用记录)不算,不影响认哪一份结果', async () => {
    await runVectorRecall();
    chat.push({ name: '棱镜宝书', is_user: false, is_system: false, mes: '【棱镜宝书】本次生成已拦截', extra: { bbs_internal_notice: 'backlog', bbs_omit: true } });
    await runVectorRecall();
    expect(mocks.rewrite).toHaveBeenCalledTimes(1);
    chat.push({ name: '角色', is_user: false, is_system: true, mes: '用户用 /hide 藏起来的一段。' });
    await runVectorRecall();
    expect(mocks.rewrite).toHaveBeenCalledTimes(1);
    // 酒馆的函数调用:模型要求调用工具时,调用记录作为一条系统消息加进聊天,酒馆接着再生成一次(同一轮,又过一遍拦截器)
    chat.push({ name: 'SillyTavern System', is_user: false, is_system: true, mes: '<details><summary>Tool calls</summary>查天气</details>', extra: { isSmallSys: true, tool_invocations: [{ name: 'weather' }] } as never });
    await runVectorRecall();
    expect(mocks.rewrite).toHaveBeenCalledTimes(1);
    expect(status()).toContain('复用缓存');
  });

  it('用户这句话之后发给正文模型的旁白(/sys,不是系统消息)算读到的对话,重新召回', async () => {
    await runVectorRecall();
    chat.push({ name: '旁白', is_user: false, is_system: false, mes: '（远处传来钟声。）', extra: { type: 'narrator' } as never });
    await runVectorRecall();
    expect(mocks.rewrite).toHaveBeenCalledTimes(2);
  });

  it('故事里的「现在」变了(上一条回复没有时间标签、它的摘要后来才写下):重新召回,召回块的相对时间按新的算', async () => {
    const prev = chat[chat.length - 2];                     // 第 6 条回复
    prev.mes = '第 6 条回复，模型漏写了时间标签。';
    prev.extra = {};                                        // 还没有摘要:「现在」取第 5 条回复的结束时间
    await runVectorRecall();
    expect(mocks.rewrite).toHaveBeenCalledTimes(1);
    await runVectorRecall();                                // 什么都没变:沿用
    expect(mocks.rewrite).toHaveBeenCalledTimes(1);
    prev.extra = { bbs_leaf: { id: 'L6', text: '第 6 条摘要', delta: {}, swipe: 0, v: 1, timeEnd: '1998/3/9 10:00' } as never };
    await runVectorRecall();                                // 摘要写下,「现在」变成它的结束时间
    expect(mocks.rewrite).toHaveBeenCalledTimes(2);
  });

  it('上一条回复有时间标签时,给它写下摘要不改变「现在」,照样沿用', async () => {
    const prev = chat[chat.length - 2];
    prev.extra = {};
    await runVectorRecall();
    prev.extra = { bbs_leaf: { id: 'L6', text: '第 6 条摘要', delta: {}, swipe: 0, v: 1, timeEnd: '1998/3/9 10:00' } as never };
    await runVectorRecall();
    expect(mocks.rewrite).toHaveBeenCalledTimes(1);
    expect(status()).toContain('复用缓存');
  });

  it('改了「保留最近 AI 消息数」:仍发全文的楼层变了,重新召回', async () => {
    await runVectorRecall();
    mocks.settings.keepRecent = 2;
    await runVectorRecall();
    expect(mocks.rewrite).toHaveBeenCalledTimes(2);
    expect(excluded(1)).toEqual(['L5', 'L6']);
  });

  it('旧版本记下的结果不沿用', async () => {
    await runVectorRecall();
    const saved = JSON.parse(storage.get(CACHE_KEY)!);
    expect(saved.key).toContain('prompt-v6');
    storage.set(CACHE_KEY, JSON.stringify({ ...saved, key: saved.key.replace('prompt-v6', 'prompt-v5') }));
    await runVectorRecall();
    expect(mocks.rewrite).toHaveBeenCalledTimes(2);
  });

  it('随结果记下聊天和本聊天的候选;旧档里的不记', async () => {
    mocks.bundles = ['old'];
    mocks.search.mockResolvedValue({ results: [hit('L1'), hit('B9', 'bundle:old'), { ...hit('L2'), similarity: 0.1 }] });
    await runVectorRecall();
    const saved = JSON.parse(storage.get(CACHE_KEY)!);
    expect(saved.chatId).toBe('A');
    expect(saved.leafIds).toEqual(['L1', 'L2']);   // 没达到阈值、没有注入的候选也记下
    expect(injected()).toContain('B9的摘要');
  });

  it('关键词一路命中的摘要也记进候选,即使重排没有给它打分', async () => {
    mocks.settings.vector.recall = { ...RECALL, keywordRoute: true };
    mocks.memory.scenes = [{ name: '灰塔' }];
    mocks.leaves = [{ leafId: 'K1', docHash: '', payloadHash: '', document: '灰塔顶层的旧事', mesFull: '灰塔原文', storyTime: '', msgIndex: 1 }];
    mocks.rewrite.mockResolvedValue({ intent: '去灰塔', queries: ['灰塔'] });
    mocks.search.mockResolvedValue({ results: [hit('L1'), hit('L2')] });
    mocks.rerank.mockResolvedValue([{ index: 0, score: 0.95 }]);   // 三个候选,重排只回了一条
    await runVectorRecall();
    const d = snapshotRecallDebug();
    expect(d.keyword.map(k => k.leafId)).toEqual(['K1']);
    expect(d.rerank).toHaveLength(1);
    // 重排没有打分的另外两条(向量、关键词各一路检索到的)同样是候选
    expect([...JSON.parse(storage.get(CACHE_KEY)!).leafIds].sort()).toEqual(['K1', 'L1', 'L2']);
  });

  it('上一轮保留下来、这一轮靠补位注入的摘要也记进候选', async () => {
    mocks.settings.vector.recall = { ...RECALL, stickyTurns: 1 };
    await runVectorRecall();                      // 这一轮注入 L1
    chat.push(ai(7), user(8));
    mocks.search.mockResolvedValue({ results: [hit('L2')] });
    await runVectorRecall();                      // 下一轮只检索到 L2,L1 靠保留补位
    expect(injected()).toContain('L1的摘要');
    expect(injected()).toContain('L2的摘要');
    expect([...JSON.parse(storage.get(CACHE_KEY)!).leafIds].sort()).toEqual(['L1', 'L2']);
  });
});

describe('删掉楼层后清掉上一次召回注入的内容', () => {
  it('槽里有内容才清;清过或本来就没有时不再写槽', async () => {
    dropRecallInjection();
    expect(slot).not.toHaveBeenCalled();
    await runVectorRecall();
    expect(injected()).toContain('L1的摘要');
    slot.mockClear();
    dropRecallInjection();
    expect(slot).toHaveBeenCalledTimes(1);
    expect(injected()).toBe('');
    dropRecallInjection();
    expect(slot).toHaveBeenCalledTimes(1);
    // 记着的结果还在:接下来重新生成时沿用并重新写入
    await runVectorRecall();
    expect(status()).toContain('复用缓存');
    expect(injected()).toContain('L1的摘要');
  });

  it('不取消正在进行的召回', async () => {
    await runVectorRecall();
    chat[chat.length - 1].mes = '第 7 句改了。';   // 换一句,下一次要重新召回
    let release!: (value: { intent: string; queries: string[] }) => void;
    mocks.rewrite.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    mocks.search.mockResolvedValue({ results: [hit('L2')] });
    const running = runVectorRecall();
    await vi.waitFor(() => expect(mocks.rewrite).toHaveBeenCalledTimes(2));
    dropRecallInjection();
    expect(injected()).toBe('');
    release({ intent: '回忆', queries: ['旧事'] });
    await running;
    expect(injected()).toContain('L2的摘要');
  });

  it('这一次没有注入内容时(没有达到阈值的),删楼不写槽', async () => {
    mocks.search.mockResolvedValue({ results: [{ ...hit('L1'), similarity: 0.1 }] });
    await runVectorRecall();
    expect(injected()).toBe('');
    slot.mockClear();
    dropRecallInjection();
    expect(slot).not.toHaveBeenCalled();
  });
});
