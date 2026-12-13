import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as settings from '@/api/settings';
import * as context from '@/st/context';
import type { STContext, STMessage } from '@/st/context';
import type { VecHit } from '@/api/baibaoku';
import { BUDGET_NOTICE, budgetLayout, estimateTokens, slotBudget } from '../budget';
import { getLeaf, editLeafAt } from '../apply';
import { invalidateRecallCache, RECALL_CACHE_STORAGE_KEY } from './cache';
import { memory } from '../store';
import { createEmptyMemory } from '../types';
import * as rewrite from './rewrite';
import * as scope from './scope';
import * as vectorIndex from './index';
import * as vectorStore from './store';
import * as embed from './embed';
import { RECALL_DONE_OVER_BUDGET, recallDebug } from './debug';
import { recallStatusText } from './recallView';
import { buildRecallText, clearRecallInjection, RECALL_BRIEFING_END, runVectorRecall } from './recall';

const { apiSettings } = settings;
const saved = JSON.stringify(apiSettings);
const cfg = () => ({ ...apiSettings.vector.recall, embeddingThreshold: 0.8, rerankThreshold: 0.9, fullTextCount: 2, finalRecallCount: 5 });
const hit = (leafId: string, patch: Partial<VecHit> & { rerankScore?: number } = {}) => ({
  leafId, scope: 'test', similarity: 0.85, rerankScore: 0.5, queryIndex: 0, document: `${leafId}的摘要。`, mesFull: null, storyTime: null, msgIndex: 3, ...patch,
});

beforeEach(() => {
  Object.assign(memory, createEmptyMemory());
  apiSettings.memoryBudgetTokens = 6000;
});
afterEach(() => {
  clearRecallInjection();
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.clearAllTimers(); vi.useRealTimers();
  Object.assign(apiSettings, JSON.parse(saved));
});

describe('召回内容放进预算', () => {
  it('全部放得下时照常发原文和摘要', () => {
    const r = buildRecallText([hit('甲', { rerankScore: 0.95, mesFull: '甲的原文，短。' }), hit('乙')], cfg(), 'test', '');
    expect([...r.tiers]).toEqual([['甲', 'full'], ['乙', 'brief']]);
    expect(r.text).toContain('甲的原文，短。');
    expect(r.text).toContain('乙的摘要。');
    expect(r.text).not.toContain(BUDGET_NOTICE);
    expect(r.cut.size + r.downgraded.size).toBe(0);
  });

  it('原文放不进召回预算时改发这一段的摘要，排在摘要档最前', () => {
    const r = buildRecallText([hit('甲', { rerankScore: 0.95, mesFull: '甲的原文。'.repeat(400) }), hit('乙')], cfg(), 'test', '');
    expect(r.tiers.get('甲')).toBe('brief');
    expect([...r.downgraded]).toEqual(['甲']);
    expect(r.text).not.toContain('甲的原文。');
    expect(r.text.indexOf('甲的摘要。')).toBeLessThan(r.text.indexOf('乙的摘要。'));
    expect(r.text).not.toContain(BUDGET_NOTICE);
    expect(estimateTokens(r.text)).toBeLessThanOrEqual(slotBudget('recall'));
  });

  it('没有原文或原文已降为摘要均不占全文名额，下一条仍能发送全文', () => {
    const config = { ...cfg(), fullTextCount: 1 };
    const r = buildRecallText([
      hit('甲', { rerankScore: 0.99 }),
      hit('乙', { rerankScore: 0.98, mesFull: '太长'.repeat(800) }),
      hit('丙', { rerankScore: 0.97, mesFull: '丙的原文。' }),
    ], config, 'test', '');
    expect([...r.tiers]).toEqual([['甲', 'brief'], ['乙', 'brief'], ['丙', 'full']]);
    expect(r.text).toContain('丙的原文。');
    expect(r.downgraded).toEqual(new Set(['乙']));
  });

  it('历史已包含的段落不能靠无原文的全文档重复发送', () => {
    const config = { ...cfg(), fullTextCount: 1, finalRecallCount: 1 };
    const r = buildRecallText([hit('已在历史', { rerankScore: 0.99 }), hit('可用')], config, 'test', '', { inHistory: new Set(['已在历史']) });
    expect(r.dropped.get('已在历史')).toBe('history');
    expect([...r.tiers.keys()]).toEqual(['可用']);
  });

  it('预算提示不能挤掉刚好可放下的有效候选', () => {
    apiSettings.memoryBudgetTokens = 2000;
    const limit = slotBudget('recall');
    const config = { ...cfg(), finalRecallCount: 2 };
    const skipped = hit('过长', { document: '过长'.repeat(600) });
    let text = '补位';
    const make = () => buildRecallText([hit('短'), hit('次', { document: text })], config, 'test', '');
    while (estimateTokens(text) <= limit && make().tiers.size === 2) text += '补';
    expect(make().tiers.size).toBe(1);
    text = text.slice(0, -1);
    expect(make().tiers.size).toBe(2);
    const r = buildRecallText([skipped, hit('短'), hit('次', { document: text })], config, 'test', '');
    expect([...r.tiers.keys()]).toEqual(['短', '次']);
    expect(r.text).not.toContain(BUDGET_NOTICE);
    expect(estimateTokens(r.text)).toBeLessThanOrEqual(limit);
  });

  it('放不下的段落不注入，其余照常注入并附预算提示', () => {
    const long = (id: string) => hit(id, { document: `${id}：` + '旧事。'.repeat(130) });
    const r = buildRecallText([long('甲'), long('乙'), long('丙')], cfg(), 'test', '');
    expect([...r.tiers.keys()]).toEqual(['甲']);
    expect([...r.cut]).toEqual(['乙', '丙']);
    expect(r.text).toContain(BUDGET_NOTICE);
    expect(estimateTokens(r.text)).toBeLessThanOrEqual(slotBudget('recall'));
  });

  it('一段都放不下时不注入，不留只有说明文字的空框', () => {
    const r = buildRecallText([hit('甲', { rerankScore: 0.95, mesFull: '原文。'.repeat(800), document: '摘要。'.repeat(800) })], cfg(), 'test', '');
    expect(r.text).toBe('');
    expect([...r.cut]).toEqual(['甲']);
  });

  it('召回块换用短结束语后，预算填最低值 2000 时短摘要也能注入，长摘要仍按预算省略', () => {
    apiSettings.memoryBudgetTokens = 2000;
    const small = buildRecallText([hit('乙')], cfg(), 'test', '');
    expect(small.text).toContain('乙的摘要。');
    expect(small.text).toContain(RECALL_BRIEFING_END);
    expect(small.text).not.toContain('〔私密简报结束〕');
    expect(estimateTokens(small.text)).toBeLessThanOrEqual(slotBudget('recall'));
    const long = buildRecallText([hit('丙', { document: '丙的旧事。'.repeat(200) })], cfg(), 'test', '');
    expect(long.text).toBe('');
    expect([...long.cut]).toEqual(['丙']);
  });
});

describe('召回流程里的预算结果', () => {
  function setup(results: VecHit[], rerank: 'ok' | 'fail' = 'ok') {
    const slots = new Map<string, string>();
    const chat: STMessage[] = [{ name: '主角', is_user: true, is_system: false, mes: '还记得那个约定吗？' }];
    const ctx = { chat, chatMetadata: {}, name1: '主角', name2: '角色', getCurrentChatId: () => 'budget',
      setExtensionPrompt: vi.fn((key: string, text: string) => slots.set(key, text)) } as unknown as STContext;
    vi.spyOn(context, 'getContext').mockReturnValue(ctx);
    const data = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => data.set(k, v), removeItem: (k: string) => data.delete(k) });
    apiSettings.vector.enabled = true;
    apiSettings.vector.rerank.model = '模拟重排';
    vi.spyOn(settings, 'engineActiveHere').mockReturnValue(true);
    vi.spyOn(scope, 'currentVectorDb').mockReturnValue('test');
    vi.spyOn(scope, 'recallScopes').mockReturnValue(['chat:budget', 'test']);
    vi.spyOn(scope, 'currentBundleHashes').mockReturnValue(['bundle']);
    // 测试命中来自继承的旧档，本聊天只包含一次输入。
    vi.spyOn(scope, 'currentChatScope').mockReturnValue('chat:budget');
    vi.spyOn(scope, 'currentChatId').mockReturnValue('budget');
    vi.spyOn(vectorIndex, 'ensureRecallIndex').mockResolvedValue({});
    vi.spyOn(rewrite, 'rewriteQuery').mockResolvedValue({ intent: '约定', queries: ['约定'] });
    vi.spyOn(embed, 'embedTexts').mockResolvedValue([new Float32Array([1, 0])]);
    vi.spyOn(embed, 'encodeFloat32Base64').mockReturnValue('AA');
    if (rerank === 'ok') vi.spyOn(embed, 'rerankDocuments').mockResolvedValue(results.map((_, index) => ({ index, score: 0.95 })));
    else vi.spyOn(embed, 'rerankDocuments').mockRejectedValue(new Error('测试:未配重排'));
    vi.spyOn(vectorStore, 'vecSearch').mockResolvedValue({ results });
    return slots;
  }

  it('达标的段落都放不下：不注入，状态和第 4 步写明超出预算', async () => {
    const slots = setup([{ leafId: 'old', scope: 'test', similarity: 0.99, queryIndex: 0, document: '先前的约定。'.repeat(300), mesFull: null, storyTime: null, msgIndex: 0 }]);
    await runVectorRecall();
    expect(slots.get('baibai_book_vector_recall')).toBe('');
    expect(recallDebug.status).toBe(RECALL_DONE_OVER_BUDGET);
    expect(recallDebug.rerank.map(h => h.tier)).toEqual(['cut']);
    expect(recallStatusText(recallDebug)).toBe('召回完成，达到阈值的 1 段超出召回预算，本次未注入。可在「设置 → 注入设置」中调高「记忆注入预算」，或填 0 不限制。');
  });

  it('原文放不下改发摘要：第 4 步标为摘要并注明原文超出预算', async () => {
    const slots = setup([{ leafId: 'old', scope: 'test', similarity: 0.99, queryIndex: 0, document: '先前约定周五还书。', mesFull: '那天他们约定……'.repeat(300), storyTime: null, msgIndex: 0 }]);
    await runVectorRecall();
    expect(slots.get('baibai_book_vector_recall')).toContain('先前约定周五还书。');
    expect(recallDebug.status).toBe('召回完成');
    expect(recallDebug.rerank[0]).toMatchObject({ tier: 'brief', downgraded: true });
  });

  it('没有重排时不发原文，只按相似度发摘要，并写明原因', async () => {
    const slots = setup([{ leafId: 'old', scope: 'test', similarity: 0.99, queryIndex: 0, document: '先前约定周五还书。', mesFull: '那天他们约定周五还书。', storyTime: null, msgIndex: 0 }], 'fail');
    await runVectorRecall();
    const text = slots.get('baibai_book_vector_recall') ?? '';
    expect(text).toContain('先前约定周五还书。');
    expect(text).not.toContain('那天他们约定');
    expect(recallDebug.rerank[0]).toMatchObject({ tier: 'brief', reranked: false });
    expect(recallDebug.rerankIssue).toContain('重排失败');
    expect(recallStatusText(recallDebug)).toBe('召回 1 段，已注入本次生成。重排失败，已按 embedding 相似度分档，只发送摘要。原因：测试:未配重排。');
  });

  const slot = 'baibai_book_vector_recall';
  const old = () => hit('old', { document: '旧档中的凭条', mesFull: '这里有一张凭条。' });

  function setupLocal() {
    const slots = setup([hit('id', { scope: 'chat:budget', document: '南站', mesFull: '过时原文' }), old()]);
    const chat = context.getContext()!.chat;
    const message: STMessage = { name: '角色', is_user: false, is_system: true, mes: '核对后改在南站接头。',
      extra: { bbs_hidden: true, bbs_leaf: { id: 'id', v: 1, text: '南站', createdAt: 1, swipe: 0, delta: {} } } };
    chat.unshift(message, { name: '角色', is_user: false, is_system: false, mes: '今天是星期一。' });
    apiSettings.keepRecent = 1;
    apiSettings.vector.recall.keywordRoute = false;
    return { message, slots, chat };
  }

  it('最终条数改为零后清掉上轮注入，释放预算，生成前所有查询都不再调用', async () => {
    const slots = setup([old()]);
    await runVectorRecall();
    const previous = budgetLayout();
    expect(previous.recallActive).toBe(true);
    expect(slots.get(slot)).toContain('凭条');
    apiSettings.vector.recall.finalRecallCount = 0;
    await runVectorRecall();
    expect(slots.get(slot)).toBe('');
    expect(budgetLayout().recallActive).toBe(false);
    expect(budgetLayout().history).toBeGreaterThan(previous.history);
    for (const f of [vectorIndex.ensureRecallIndex, rewrite.rewriteQuery, embed.embedTexts, vectorStore.vecSearch, embed.rerankDocuments]) {
      expect(f).toHaveBeenCalledTimes(1);
    }
  });

  it.each(['摘要变更', '翻页', '标为番外', '原文变更', '删除楼层'])('重排过程中发生%s，排除变化的本地候选，仍允许合法旧档', async change => {
    const { message, slots, chat } = setupLocal();
    vi.mocked(embed.rerankDocuments).mockImplementationOnce(async (_q, docs) => {
      expect(docs.join('')).toContain('核对后改在南站接头');
      expect(docs.join('')).not.toContain('过时原文');
      if (change === '摘要变更') getLeaf(message)!.text = '西站';
      if (change === '翻页') message.swipe_id = 1;
      if (change === '标为番外') message.extra!.bbs_omit = true;
      if (change === '原文变更') message.mes = '现场再次改约。';
      if (change === '删除楼层') chat.shift();
      return docs.map((_, index) => ({ index, score: 0.99 }));
    });
    await runVectorRecall();
    expect(slots.get(slot)).toContain('凭条');
    expect(slots.get(slot)).not.toContain('南站');
    expect(localStorage.getItem(RECALL_CACHE_STORAGE_KEY)).toBeNull();
  });

  it('同编号正文和时间有更新，旧库只提供摘要相关度，按当前正文重排和写入', async () => {
    const { message, slots } = setupLocal();
    await runVectorRecall();
    expect(slots.get(slot)).toContain('核对后改在南站接头');
    message.mes = '换到南站二楼候车室。';
    getLeaf(message)!.timeStart = '2030年5月1日';
    await runVectorRecall();
    expect(slots.get(slot)).toContain('换到南站二楼候车室');
    expect(slots.get(slot)).not.toContain('核对后');
    expect(embed.rerankDocuments).toHaveBeenCalledTimes(2);
  });

  it('手动编辑之后立即清掉已写给宿主的旧内容，继续写不会带出旧文', async () => {
    vi.useFakeTimers();
    const { slots } = setupLocal();
    await runVectorRecall();
    expect(slots.get(slot)).toContain('南站');
    expect(editLeafAt(0, '西站', '', '')).toBe(true);
    expect(slots.get(slot)).toBe('');
    expect(localStorage.getItem(RECALL_CACHE_STORAGE_KEY)).toBeNull();
  });

  it('变更角色库、连接或模型时重新计算，连接地址和密钥不写进缓存', async () => {
    setup([old()]);
    apiSettings.vector.rerank.url = 'https://private-url.example/api';
    apiSettings.vector.rerank.key = 'DEMO_NEVER_CACHE';
    await runVectorRecall();
    const cached = localStorage.getItem(RECALL_CACHE_STORAGE_KEY);
    expect(cached).toBeTruthy();
    expect(cached).not.toContain('private-url');
    expect(cached).not.toContain('DEMO_NEVER_CACHE');
    vi.mocked(scope.currentVectorDb).mockReturnValue('different-character');
    await runVectorRecall();
    apiSettings.vector.rerank.url = 'https://different.example/api';
    await runVectorRecall();
    apiSettings.vector.queryRewrite.model = '另一重写模型';
    await runVectorRecall();
    expect(embed.rerankDocuments).toHaveBeenCalledTimes(4);
  });

  it('临时重排失败后只复用已成功的检索词和查询向量，候选重新查，恢复成功后复用结果', async () => {
    const slots = setup([old()]);
    vi.mocked(embed.rerankDocuments).mockRejectedValueOnce(new Error('timeout'));
    await runVectorRecall();
    expect(localStorage.getItem(RECALL_CACHE_STORAGE_KEY)).toBeNull();
    expect(slots.get(slot)).not.toContain('这里有一张');
    await runVectorRecall();
    expect(slots.get(slot)).toContain('这里有一张');
    expect(recallDebug.indexNote).toContain('复用');
    await runVectorRecall();
    expect(rewrite.rewriteQuery).toHaveBeenCalledTimes(1);
    expect(embed.embedTexts).toHaveBeenCalledTimes(1);
    expect(vectorStore.vecSearch).toHaveBeenCalledTimes(2);
    expect(embed.rerankDocuments).toHaveBeenCalledTimes(2);
  });

  it.each(['手动失效', '换问题', '换档', '改摘要'])('重排失败后%s，不能复用先前检索词', async change => {
    const { chat, message } = setupLocal();
    vi.mocked(embed.rerankDocuments).mockRejectedValueOnce(new Error('timeout'));
    await runVectorRecall();
    if (change === '手动失效') invalidateRecallCache();
    if (change === '换问题') chat[chat.length - 1].mes = '新的问题';
    if (change === '换档') vi.mocked(scope.recallScopes).mockReturnValue(['chat:budget', 'another']);
    if (change === '改摘要') getLeaf(message)!.text = '南站作废';
    await runVectorRecall();
    expect(rewrite.rewriteQuery).toHaveBeenCalledTimes(2);
  });
});
