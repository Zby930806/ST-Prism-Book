import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { STContext, STMessage } from '@/st/context';

// 查询重写读到的最近对话:翻页重抽时不含被换掉的那一页,与点「重新生成」(酒馆先删掉末尾回复)时发出的请求相同。
// 时间标签和「正在翻页」的标记用真实的 timeTag.ts,其余是本地模拟。
const mocks = vi.hoisted(() => ({
  ctx: null as unknown as STContext,
  keepRecent: 2,
  /** 每次取状态快照时截到哪一楼 */
  snapshotCuts: [] as number[],
  /** 每次取历史摘要时窗口的起点 */
  historyBefore: [] as number[],
  settings: {
    customStripTags: [] as string[], summaryOnlyMode: false,
    vector: {
      embedding: { url: 'https://example.test/v1', key: 'k', model: 'emb', timeoutSec: 10, retries: 1 },
      rerank: { url: '', key: '', model: 'rr', timeoutSec: 20, retries: 1 },
      queryRewrite: { url: '', key: '', model: 'chat-model', timeoutSec: 90, retries: 1 },
      queryRewriteMaxTokens: 8192,
      queryRewriteJailbreak: false,
      queryRewriteContextChars: 0,
    },
  },
}));
vi.mock('@/st/context', () => ({ getContext: () => mocks.ctx }));
vi.mock('@/api/settings', () => ({
  apiSettings: mocks.settings,
  resolveVectorModel: (role: 'embedding' | 'rerank' | 'queryRewrite') => {
    const v = mocks.settings.vector;
    const cfg = v[role];
    return { url: cfg.url || v.embedding.url, key: cfg.key || v.embedding.key, model: cfg.model, timeoutSec: cfg.timeoutSec, retries: cfg.retries };
  },
}));
vi.mock('../apply', () => ({
  deriveMemory: (_chat: STMessage[], upTo: number) => {
    mocks.snapshotCuts.push(upTo);
    return { protagonist: { identity: '记者' }, items: [], npcs: [], plans: [], scenes: [], state: { location: '' } };
  },
  classifyNpcPresence: () => 'absent',
  getLeaf: (m: STMessage | undefined) => m?.extra?.bbs_leaf ?? null,
  // 摘要按页码认,与 apply.ts 的 leafValid 相同
  leafValid: (m: STMessage | undefined) => !!m?.extra?.bbs_leaf && ((m.extra.bbs_leaf as { swipe?: number }).swipe ?? 0) === (typeof m.swipe_id === 'number' ? m.swipe_id : 0),
}));
// 与 engine.ts 相同的算法:保留最后 keepRecent 条 AI 楼
vi.mock('../engine', () => ({
  resolveKeepStart: (chat: STMessage[]) => {
    const ai = chat.flatMap((m, i) => (!m.is_user && typeof m.mes === 'string' && m.mes.trim() ? [i] : []));
    if (!ai.length) return 0;
    return ai.length <= mocks.keepRecent ? 0 : ai[ai.length - mocks.keepRecent];
  },
}));
vi.mock('../inject', () => ({
  selectHistoryNodesBefore: (_summaries: unknown, _chat: STMessage[], before: number) => { mocks.historyBefore.push(before); return []; },
  renderHistoryNodes: () => '',
}));
vi.mock('../prompts', () => ({
  fmtItems: () => '', fmtNpcs: () => '', fmtPlans: () => '', fmtProtagonist: () => '  - 身份:记者',
  QUERY_REWRITE_SYSTEM: '系统提示', QUERY_REWRITE_TAIL: '收尾提示',
}));
vi.mock('../store', () => ({ memory: { summaries: [] } }));
vi.mock('@/memory/taskContext', () => ({ taskContextPrompt: () => '' }));

import { resetRewriteParamMemory, rewriteQuery } from './rewrite';
import { markRegenerating } from '../timeTag';

const fetchMock = vi.fn();
const sentMessages = (call = 0) => JSON.parse(String((fetchMock.mock.calls[call][1] as RequestInit).body)).messages as Array<{ role: string; content: string }>;
const timed = (n: number, text: string) => `<bbs_start>1998/3/${n} 09:00</bbs_start>\n${text}\n<bbs_end>1998/3/${n} 10:00</bbs_end>`;
const user = (n: number): STMessage => ({ name: '林舟', is_user: true, is_system: false, mes: `第 ${n} 句。` });
const ai = (n: number, patch: Partial<STMessage> = {}): STMessage => ({
  name: '角色', is_user: false, is_system: false, mes: timed(n, `第 ${n} 条回复的正文。`), swipe_id: 0,
  extra: { bbs_leaf: { id: `L${n}`, text: `第 ${n} 条摘要`, delta: {}, swipe: 0, v: 1 } as never }, ...patch,
});
/** 聊到第 n 条回复(每条都有摘要),再发出第 n+1 句。 */
function sentAfter(replies: number): STMessage[] {
  const chat: STMessage[] = [];
  for (let n = 1; n <= replies; n++) chat.push(user(n), ai(n));
  chat.push(user(replies + 1));
  return chat;
}
let chat: STMessage[];
function useChat(messages: STMessage[]) {
  chat = messages;
  mocks.ctx = { chat } as unknown as STContext;
}

beforeEach(() => {
  resetRewriteParamMemory();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => new Response(JSON.stringify({ choices: [{ message: { content: 'INTENT: 意图\nQ: 查询' }, finish_reason: 'stop' }] }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  mocks.keepRecent = 2;
  mocks.snapshotCuts = [];
  mocks.historyBefore = [];
  useChat(sentAfter(4));
});
afterEach(() => {
  markRegenerating(null);
  vi.unstubAllGlobals();
});

describe('查询重写读到的最近对话:翻页重抽', () => {
  it('不含被换掉的那一页,发出的请求与点「重新生成」时相同', async () => {
    // 点「重新生成」重写第 5 条:酒馆已删掉它,聊天到第 5 句为止
    await rewriteQuery();
    const regenerate = sentMessages(0);
    const dialog = regenerate.map(m => m.content).join('\n');
    expect(dialog).toContain('第 3 条回复的正文');          // 保留最近 2 条:第 3、4 条发全文
    expect(dialog).toContain('第 4 条回复的正文');
    expect(dialog).not.toContain('第 2 条回复的正文');
    expect(regenerate[regenerate.length - 1]).toEqual({ role: 'user', content: '第 5 句。\n\n收尾提示' });

    // 翻页重抽第 5 条:末尾留着被换掉的那一页(页码已翻到新的一页)
    chat.push(ai(5, { mes: timed(5, '第 5 条回复被换掉的那一页,提到了灯塔。'), swipe_id: 1 }));
    markRegenerating(chat[chat.length - 1]);
    await rewriteQuery();
    const swipe = sentMessages(1);
    expect(swipe).toEqual(regenerate);
    expect(JSON.stringify(swipe)).not.toContain('灯塔');
    // 窗口起点、状态快照截到的楼层也与重新生成时相同
    expect(mocks.historyBefore[1]).toBe(mocks.historyBefore[0]);
    expect(mocks.snapshotCuts[1]).toBe(mocks.snapshotCuts[0]);
  });

  it('末尾的回复已经写完、不是正在翻页时,照常读到它', async () => {
    chat.push(ai(5, { mes: timed(5, '第 5 条回复,提到了灯塔。') }));   // 不发用户消息、接着生成下一条
    await rewriteQuery();
    const dialog = sentMessages(0);
    const text = dialog.map(m => m.content).join('\n');
    expect(text).toContain('灯塔');
    expect(text).toContain('第 4 条回复的正文');
    expect(text).not.toContain('第 3 条回复的正文');
    expect(dialog[dialog.length - 1]).toEqual({ role: 'user', content: '收尾提示' });
  });

  it('新的一页开始写入后(正文变了)不再当作被换掉的那一页', async () => {
    chat.push(ai(5, { mes: timed(5, '旧页。'), swipe_id: 1 }));
    markRegenerating(chat[chat.length - 1]);
    chat[chat.length - 1].mes = timed(5, '新的一页,提到了灯塔。');
    await rewriteQuery();
    expect(JSON.stringify(sentMessages(0))).toContain('灯塔');
  });

  it('召回把开始时取好的聊天交过来时,用交过来的那份,不再自己取', async () => {
    const given = chat.slice(0, 5);                         // 到第 3 句为止
    chat.push(ai(5, { mes: timed(5, '第 5 条回复,提到了灯塔。') }));
    await rewriteQuery(undefined, given);
    const text = sentMessages(0).map(m => m.content).join('\n');
    expect(text).not.toContain('灯塔');
    expect(text).not.toContain('第 4 句');
    expect(sentMessages(0).at(-1)).toEqual({ role: 'user', content: '第 3 句。\n\n收尾提示' });
  });

  it('聊天里只有正在翻页的那一条时,没有可读的对话', async () => {
    useChat([ai(1, { swipe_id: 1 })]);
    markRegenerating(chat[0]);
    await expect(rewriteQuery()).rejects.toThrow('无对话上下文可重写');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
