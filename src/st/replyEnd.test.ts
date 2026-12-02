import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as context from './context';
import type { STContext, STMessage } from './context';
import { ReplyEndTracker } from './replyEnd';

// 一次正文生成的收尾判断。事件的先后照酒馆 public/script.js 的两条路径给:
// 非流式是「回复已渲染 → 生成结束」,流式是「生成结束 → 回复已渲染」。
const ai = (mes: string, extra: Partial<STMessage> = {}): STMessage => ({ name: '角色', is_user: false, is_system: false, mes, ...extra });
const user = (mes: string): STMessage => ({ name: '用户', is_user: true, is_system: false, mes });
let chat: STMessage[];
let host: { chat: STMessage[]; streamingProcessor?: unknown };
let tracker: ReplyEndTracker;

beforeEach(() => {
  chat = [ai('开场白。'), user('第一句。'), ai('第一条回复。', { swipe_id: 0, swipes: ['第一条回复。'] })];
  host = { chat };
  vi.spyOn(context, 'getContext').mockImplementation(() => host as unknown as STContext);
  tracker = new ReplyEndTracker();
});
afterEach(() => { vi.restoreAllMocks(); });

/** 各种生成写出回复的方式;返回渲染事件带的楼层号。 */
const writes: Record<string, () => number> = {
  normal: () => { chat.push(user('第二句。'), ai('第二条回复。')); return chat.length - 1; },
  regenerate: () => { chat.pop(); chat.push(ai('重新生成的回复。')); return chat.length - 1; },
  swipe: () => { const last = chat[chat.length - 1]; last.swipes!.push('另一页回复。'); last.swipe_id = 1; last.mes = '另一页回复。'; return chat.length - 1; },
  continue: () => { chat[chat.length - 1].mes += '接着写下去。'; return chat.length - 1; },
};

describe('两种收尾顺序都算一次', () => {
  it.each(['normal', 'regenerate', 'swipe', 'continue'])('%s：先渲染后结束（非流式）', type => {
    expect(tracker.start(type, false)).toBe(true);
    const floor = writes[type]();
    expect(tracker.render(floor, type)).toBe(false);
    expect(tracker.end()).toBe(true);
    // 同一次生成之后再来的事件不再算
    expect(tracker.end()).toBe(false);
    expect(tracker.render(floor, type)).toBe(false);
  });

  it.each(['normal', 'regenerate', 'swipe', 'continue'])('%s：先结束后渲染（流式）', type => {
    expect(tracker.start(type, false)).toBe(true);
    const floor = writes[type]();
    expect(tracker.end()).toBe(false);
    expect(tracker.render(floor, type)).toBe(true);
    expect(tracker.render(floor, type)).toBe(false);
    expect(tracker.end()).toBe(false);
  });

  it('生成类型缺省、楼层号是字符串或缺省时同样认', () => {
    tracker.start(undefined, undefined);
    const floor = writes.normal();
    expect(tracker.end()).toBe(false);
    expect(tracker.render(String(floor), undefined)).toBe(true);

    tracker.start('normal', false);
    writes.normal();
    tracker.end();
    expect(tracker.render(undefined, 'normal')).toBe(true);
  });

  it('翻到的新一页与旧一页文字相同、流式续写没有写出新内容', () => {
    tracker.start('swipe', false);
    const last = chat[chat.length - 1];
    last.swipes!.push(last.mes); last.swipe_id = 1;
    tracker.end();
    expect(tracker.render(chat.length - 1, 'swipe')).toBe(true);

    tracker.start('continue', false);
    tracker.end();
    expect(tracker.render(chat.length - 1, 'continue')).toBe(false);
  });
});

describe('不算数的情况', () => {
  it('试算、静默生成、代写不开始，也不打断正在进行的那次生成', () => {
    expect(tracker.start('normal', true)).toBe(false);
    expect(tracker.start('quiet', false)).toBe(false);
    expect(tracker.start('impersonate', false)).toBe(false);
    expect(tracker.end()).toBe(false);

    tracker.start('normal', false);
    const floor = writes.normal();
    expect(tracker.start('quiet', false)).toBe(false);
    expect(tracker.start('normal', true)).toBe(false);
    expect(tracker.render(floor, 'normal')).toBe(false);
    expect(tracker.end()).toBe(true);
  });

  it('不认识的生成类型：开始了，但不收尾', () => {
    expect(tracker.start('group_chat', false)).toBe(true);
    const floor = writes.normal();
    expect(tracker.render(floor, 'group_chat')).toBe(false);
    expect(tracker.end()).toBe(false);
  });

  it.each(['quiet', 'impersonate', 'first_message'])('渲染事件的类型是 %s', type => {
    tracker.start('normal', false);
    const floor = writes.normal();
    expect(tracker.render(floor, type)).toBe(false);
    expect(tracker.end()).toBe(false);
  });

  it('停止：先渲染后结束时在结束之前停止', () => {
    tracker.start('normal', false);
    const floor = writes.normal();
    tracker.render(floor, 'normal');
    tracker.reset();
    expect(tracker.end()).toBe(false);
  });

  it('停止：流式下停止后酒馆仍会发出半截回复的渲染事件', () => {
    tracker.start('normal', false);
    const floor = writes.normal();
    expect(tracker.end()).toBe(false);
    tracker.reset();
    expect(tracker.render(floor, 'normal')).toBe(false);
    expect(tracker.end()).toBe(false);
  });

  it('生成拦截器等待期间点停止：同一次生成的第二个「生成结束」不算', () => {
    tracker.start('normal', false);
    expect(tracker.end()).toBe(false); // 点停止时的那一次
    tracker.reset();                   // GENERATION_STOPPED
    expect(tracker.end()).toBe(false); // 生成走到发请求那一步失败时的那一次
    expect(tracker.render(chat.length - 1, undefined)).toBe(false);
  });

  it('请求失败的生成（只有「生成结束」）之后，别处发来的渲染事件不算', () => {
    tracker.start('normal', false);
    chat.push(user('第二句。')); // 用户消息已经进了聊天，回复没有来
    expect(tracker.end()).toBe(false);
    expect(tracker.render(2, undefined)).toBe(false);                 // 脚本重绘原来末尾的那条回复
    expect(tracker.render(0, undefined)).toBe(false);                 // 重绘更早的楼层
    expect(tracker.render(chat.length - 1, undefined)).toBe(false);   // 用户消息
    chat.push(ai('/sendas 插进来的一条。'));
    expect(tracker.render(chat.length - 1, 'command')).toBe(false);
    expect(tracker.render(chat.length - 1, 'extension')).toBe(false);
    expect(tracker.render(chat.length - 1, 'first_message')).toBe(false);
    // 下一次生成照常
    tracker.start('normal', false);
    const floor = writes.normal();
    tracker.end();
    expect(tracker.render(floor, 'normal')).toBe(true);
  });

  it('流式回复中途出错或被中止留下的半截回复不算', () => {
    tracker.start('normal', false);
    const floor = writes.normal();
    tracker.end();
    host.streamingProcessor = { isStopped: true, isFinished: false, abortController: { signal: { aborted: true } } };
    expect(tracker.render(floor, 'normal')).toBe(false);

    tracker.start('regenerate', false);
    const again = writes.regenerate();
    tracker.end();
    host.streamingProcessor = { isStopped: false, isFinished: true, abortController: { signal: { aborted: true } } };
    expect(tracker.render(again, 'regenerate')).toBe(false);

    // 正常写完的流式回复:流式状态在,但没有出错
    tracker.start('normal', false);
    const fine = writes.normal();
    tracker.end();
    host.streamingProcessor = { isStopped: false, isFinished: true, abortController: { signal: { aborted: false } } };
    expect(tracker.render(fine, 'normal')).toBe(true);
  });

  it('流式回复中途出错时「回复已渲染」的监听器先被调用：同样不算', () => {
    tracker.start('normal', false);
    const floor = writes.normal();
    host.streamingProcessor = { isStopped: true, isFinished: false, abortController: { signal: { aborted: true } } };
    expect(tracker.render(floor, 'normal')).toBe(false);
    expect(tracker.end()).toBe(false);
    // 出错的流式状态酒馆不清，之后别处重绘这条半截回复也不算
    expect(tracker.render(floor, undefined)).toBe(false);
  });

  it('更早的生成留下的出错流式状态不影响这一次：非流式回复照常收尾，流式回复换了新的状态后照常收尾', () => {
    const broken = { isStopped: true, isFinished: false, abortController: { signal: { aborted: true } } };
    host.streamingProcessor = broken;
    // 关掉流式后的下一次生成：酒馆要到这次生成收尾以后才清掉旧的流式状态
    tracker.start('normal', false);
    const floor = writes.normal();
    expect(tracker.render(floor, 'normal')).toBe(false);
    expect(tracker.end()).toBe(true);

    host.streamingProcessor = broken;
    tracker.start('regenerate', false);
    const again = writes.regenerate();
    host.streamingProcessor = { isStopped: false, isFinished: true, abortController: { signal: { aborted: false } } };
    expect(tracker.end()).toBe(false);
    expect(tracker.render(again, 'regenerate')).toBe(true);

    // 这一次生成自己的流式状态出错：不算
    host.streamingProcessor = broken;
    tracker.start('normal', false);
    const partial = writes.normal();
    host.streamingProcessor = { isStopped: true, isFinished: false, abortController: { signal: { aborted: true } } };
    expect(tracker.end()).toBe(false);
    expect(tracker.render(partial, 'normal')).toBe(false);
  });

  it('切换聊天后不再收尾', () => {
    tracker.start('normal', false);
    tracker.end();
    tracker.reset();
    chat.push(ai('新聊天里的回复。'));
    expect(tracker.render(chat.length - 1, 'normal')).toBe(false);
  });

  it('上一次生成渲染了回复却没有等到「生成结束」，下一次生成不继承它的渲染', () => {
    tracker.start('normal', false);
    expect(tracker.render(writes.normal(), 'normal')).toBe(false);
    // 下一次生成请求失败：只有「生成结束」
    tracker.start('normal', false);
    chat.push(user('第三句。'));
    expect(tracker.end()).toBe(false);
  });

  it('上一次生成只等到「生成结束」，下一次生成先渲染时不提前收尾', () => {
    tracker.start('normal', false);
    expect(tracker.end()).toBe(false);
    tracker.start('normal', false);
    const floor = writes.normal();
    expect(tracker.render(floor, 'normal')).toBe(false);
    expect(tracker.end()).toBe(true);
  });
});

describe('别的生成的「生成结束」先到', () => {
  it('非流式生成期间别的扩展的静默生成先结束（停止按钮被收起）：回复渲染时收尾一次', () => {
    tracker.start('normal', false);
    expect(tracker.end()).toBe(false); // 静默生成结束时发出的
    const floor = writes.normal();
    expect(tracker.render(floor, 'normal')).toBe(true); // 非流式保存回复时类型被酒馆改写成 normal
    expect(tracker.end()).toBe(false);
  });

  it('非流式续写时渲染事件的类型是 appendFinal', () => {
    tracker.start('continue', false);
    tracker.end();
    const floor = writes.continue();
    expect(tracker.render(floor, 'appendFinal')).toBe(true);
  });
});
