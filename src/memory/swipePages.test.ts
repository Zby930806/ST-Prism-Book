import { describe, expect, it } from 'vitest';
import type { STMessage } from '@/st/context';
import { renumberPagesAfterDelete } from './swipePages';

// 酒馆删掉一条回复的某一页之后(deleteSwipe:先去掉那一页,发 MESSAGE_SWIPE_DELETED,有的版本再载入新的一页),
// 宝书记在各页上的页码跟着改:自己的照样算数,旧副本照样不算数。
type Page = { extra?: Record<string, unknown>; gen_started?: unknown } | null;
const leaf = (id: string, swipe?: unknown, more: Record<string, unknown> = {}) => ({ id, text: `${id}的摘要`, delta: {}, v: 1, ...(swipe === undefined ? {} : { swipe }), ...more });
const recall = (swipe: number) => ({ v: 1, at: 1, swipe, status: '召回完成', items: [] });
/**
 * 一条回复:pages 是删掉一页之后剩下的分页记录(酒馆已经去掉那一页),texts 是剩下各页的正文;
 * swipeId、mes、extra 是发事件那一刻消息上的(各版本不同,见各项)。
 */
const message = (pages: Page[], swipeId: number, mes: string, extra: Record<string, unknown> = {}, texts = pages.map((_, i) => `第 ${i} 页`), more: Record<string, unknown> = {}): STMessage =>
  ({ name: '角色', is_user: false, is_system: false, mes, swipe_id: swipeId, swipes: texts, swipe_info: pages, extra, ...more } as unknown as STMessage);
const pages = (m: STMessage) => (m as unknown as { swipe_info: Page[] }).swipe_info;
const leafOn = (m: STMessage, i: number) => pages(m)[i]?.extra?.bbs_leaf as { id: string; swipe?: number; manualOps?: unknown } | undefined;
const DELETED_TEXT = '被删那一页的正文';
/** 原版 1.13.5、1.14、1.15 的新页号:去掉那一页之后 min(删的页, 剩下页数-1)。 */
const stNext = (deleted: number, remaining: number) => Math.min(deleted, remaining - 1);

describe('删掉一页之后各页上的页码', () => {
  it('后面各页自己的摘要改成新的位置，照样算数；前面的页不动', () => {
    // 原来 5 页:0 甲、1 乙(显示中,删掉)、2 丙、3 丁、4 戊,各有自己的摘要;1.15:消息上还是乙
    const m = message([{ extra: { bbs_leaf: leaf('甲', 0) } }, { extra: { bbs_leaf: leaf('丙', 2) } }, { extra: { bbs_leaf: leaf('丁', 3) } }, { extra: { bbs_leaf: leaf('戊', 4) } }], 1, DELETED_TEXT, { bbs_leaf: leaf('乙', 1) });
    expect(renumberPagesAfterDelete(m, 1, stNext(1, 4))).toEqual({ changed: true, evict: true });
    expect([0, 1, 2, 3].map(i => leafOn(m, i)?.swipe)).toEqual([0, 1, 2, 3]);
    expect([0, 1, 2, 3].map(i => leafOn(m, i)?.id)).toEqual(['甲', '丙', '丁', '戊']);
    // 消息上是被删那一页的数据:按挪上来的那一页改号,对不上任何一页(酒馆随后整份换掉)
    expect(m.extra?.bbs_leaf).toMatchObject({ id: '乙', swipe: 2 });
  });

  it('从被删那一页带过来的旧副本挪到它的位置时，改记成原来的位置，仍然不算数', () => {
    // 原来:0 甲、1 乙(有摘要,显示中,删掉)、2 丙(翻出来时带着乙的摘要副本,记的是 1)
    const m = message([{ extra: {} }, { extra: { bbs_leaf: leaf('乙', 1) } }], 1, DELETED_TEXT, { bbs_leaf: leaf('乙', 1) });
    renumberPagesAfterDelete(m, 1, stNext(1, 2));
    expect(leafOn(m, 1)).toMatchObject({ id: '乙', swipe: 2 });   // 新位置是 1,记 2:对不上
  });

  it('对不上新位置的旧副本不动', () => {
    // 原来:0 甲(显示中,删掉)、1 乙、2 丙(带着甲的摘要副本,记的是 0)
    const m = message([{ extra: {} }, { extra: { bbs_leaf: leaf('甲', 0) } }], 0, DELETED_TEXT);
    renumberPagesAfterDelete(m, 0, stNext(0, 2));
    expect(leafOn(m, 1)).toMatchObject({ id: '甲', swipe: 0 });   // 新位置是 1,记 0:仍对不上
  });

  it('没记页码的旧摘要挪到第一页时记上原来的位置，不被当成第一页的；记了无效页码的不动', () => {
    // 原来:0 甲(删掉)、1 乙(没记页码的旧摘要:只认第一页,原来在第 2 页所以不算数)
    const m = message([{ extra: { bbs_leaf: leaf('旧', undefined) } }], 0, DELETED_TEXT);
    renumberPagesAfterDelete(m, 0, stNext(0, 1));
    expect(leafOn(m, 0)?.swipe).toBe(1);
    const bad = message([{ extra: { bbs_leaf: leaf('坏1', '0') } }, { extra: { bbs_leaf: leaf('坏2', -1) } }, { extra: { bbs_leaf: leaf('坏3', 2.5) } }], 0, DELETED_TEXT);
    expect(renumberPagesAfterDelete(bad, 0, stNext(0, 3)).changed).toBe(false);
    expect([0, 1, 2].map(i => leafOn(bad, i)?.swipe)).toEqual(['0', -1, 2.5]);
  });

  it('楼层面板的召回记录按同样的规则改', () => {
    // 删掉第 1 页后:0 原样;1(原来 2)自己的记录;2(原来 3)带着原来第 2 页的副本,记的 2 正好等于新位置
    const m = message([{ extra: { bbs_recall: recall(0) } }, { extra: { bbs_recall: recall(2) } }, { extra: { bbs_recall: recall(2) } }], 1, DELETED_TEXT);
    renumberPagesAfterDelete(m, 1, stNext(1, 3));
    expect(pages(m).map(p => (p?.extra?.bbs_recall as { swipe: number }).swipe)).toEqual([0, 1, 3]);
  });

  it('没载入的分页(空位)、没有 extra 的分页跳过；没有分页记录时什么也不做', () => {
    const m = message([null, {}, { extra: { bbs_leaf: leaf('丙', 3) } }], 0, DELETED_TEXT);
    expect(() => renumberPagesAfterDelete(m, 0, 0)).not.toThrow();
    expect(leafOn(m, 2)?.swipe).toBe(2);
    const bare = { name: '角色', is_user: false, is_system: false, mes: '正文' } as STMessage;
    expect(renumberPagesAfterDelete(bare, 0, 0)).toEqual({ changed: false, evict: false });
    expect(renumberPagesAfterDelete(message([], 0, ''), Number.NaN, 0).changed).toBe(false);
  });

  it('没有要改的时候 changed 是 false', () => {
    // 原来 3 页,显示中的最后一页(没有摘要)删掉,1.15
    const m = message([{ extra: { bbs_leaf: leaf('甲', 0) } }, { extra: {} }], 2, DELETED_TEXT);
    expect(renumberPagesAfterDelete(m, 2, stNext(2, 2))).toEqual({ changed: false, evict: false });
  });

  it('不知道新页号(酒馆没给)时只改分页记录，消息上的不动、也不存回', () => {
    const m = message([{ extra: {} }, { extra: { bbs_leaf: leaf('丙', 2) } }], 2, '第 1 页', { bbs_leaf: leaf('丙', 2) });
    renumberPagesAfterDelete(m, 0);
    expect(leafOn(m, 1)?.swipe).toBe(1);
    expect(m.extra?.bbs_leaf).toMatchObject({ swipe: 2 });
    expect(pages(m)[0]?.extra).toEqual({});
  });
});

describe('原版 1.15：发事件时 swipe_id 还是删之前的页', () => {
  it('删的不是显示中的那一页：显示中那一页只在消息上的摘要先存回它的分页记录，再跟着改号', () => {
    // 原来:0 甲(删掉)、1 乙(显示中;摘要是发下一句时写的,只在消息上)
    const shownLeaf = leaf('乙', 1);
    const m = message([{ extra: { other_extension: 'x' } }], 1, '第 0 页', { bbs_leaf: shownLeaf, bbs_omit: true, other_extension: 'y' });
    expect(renumberPagesAfterDelete(m, 0, stNext(0, 1))).toEqual({ changed: true, evict: false });
    expect(leafOn(m, 0)).toMatchObject({ id: '乙', swipe: 0 });
    expect(pages(m)[0]?.extra?.bbs_omit).toBe(true);              // 番外标记一起存回
    expect(pages(m)[0]?.extra?.other_extension).toBe('x');      // 别的扩展的数据不动
    expect(leafOn(m, 0)).not.toBe(shownLeaf);                     // 存回的是另一份
    expect(m.extra?.bbs_leaf).toMatchObject({ id: '乙', swipe: 0 });   // 消息上的那份同样改号
  });

  it('显示中那一页在被删那页前面：存回原位，不改号；后面的页照样改', () => {
    // 原来:0 甲(显示中,摘要只在消息上)、1 乙(删掉)、2 丙
    const m = message([{ extra: {} }, { extra: { bbs_leaf: leaf('丙', 2) } }], 0, '第 0 页', { bbs_leaf: leaf('甲', 0) });
    renumberPagesAfterDelete(m, 1, stNext(1, 2));
    expect(leafOn(m, 0)).toMatchObject({ id: '甲', swipe: 0 });
    expect(m.extra?.bbs_leaf).toMatchObject({ swipe: 0 });
    expect(leafOn(m, 1)).toMatchObject({ id: '丙', swipe: 1 });
  });

  it('/delswipe 删掉前面的页、显示随后跳到别的页：显示中那一页存回它挪到的位置', () => {
    // 原来:0 甲(删掉)、1 乙(自己的摘要)、2 丙(显示中,摘要只在消息上);删完 1.15 载入第 0 页(乙)
    const m = message([{ extra: { bbs_leaf: leaf('乙', 1) } }, { extra: {} }], 2, '第 1 页', { bbs_leaf: leaf('丙', 2) });
    renumberPagesAfterDelete(m, 0, stNext(0, 2));
    expect([leafOn(m, 0), leafOn(m, 1)]).toMatchObject([{ id: '乙', swipe: 0 }, { id: '丙', swipe: 1 }]);
  });

  it('删的是最后一页、显示中的是前一页：正文和生成时间都对得上才存回', () => {
    // 原来:0 甲(显示中,摘要只在消息上)、1 乙(删掉);1.15 删完重新载入第 0 页
    const m = message([{ extra: {}, gen_started: 't0' }], 0, '第 0 页', { bbs_leaf: leaf('甲', 0) }, undefined, { gen_started: 't0' });
    renumberPagesAfterDelete(m, 1, stNext(1, 1));
    expect(leafOn(m, 0)).toMatchObject({ id: '甲', swipe: 0 });
    const other = message([{ extra: {}, gen_started: 't0' }], 0, '第 0 页', { bbs_leaf: leaf('甲', 0) }, undefined, { gen_started: 't9' });
    renumberPagesAfterDelete(other, 1, stNext(1, 1));
    expect(leafOn(other, 0)).toBeUndefined();
  });

  it('删显示中的那一页、后面那一页正文与它相同：不存回，不盖掉后面那一页自己的摘要', () => {
    // 原来:0 甲、1 乙(显示中,删掉)、2 丙(正文与乙相同,有自己的摘要)
    const m = message([{ extra: {} }, { extra: { bbs_leaf: leaf('丙', 2), bbs_omit: false } }], 1, '一样的正文', { bbs_leaf: leaf('乙', 1), bbs_omit: true }, ['第 0 页', '一样的正文']);
    expect(renumberPagesAfterDelete(m, 1, stNext(1, 2))).toEqual({ changed: true, evict: true });
    expect(leafOn(m, 1)).toMatchObject({ id: '丙', swipe: 1 });
    expect(pages(m)[1]?.extra?.bbs_omit).toBe(false);
  });
});

describe('原版 1.13.5、1.14：发事件之前已经载入了新的一页', () => {
  it('删的不是最后一页：消息上是挪上来那一页的数据，跟着改号', () => {
    // 原来:0 甲、1 乙(删掉)、2 丙(自己的摘要);酒馆已载入第 1 页(丙)
    const m = message([{ extra: {} }, { extra: { bbs_leaf: leaf('丙', 2) } }], 1, '第 1 页', { bbs_leaf: leaf('丙', 2) });
    expect(renumberPagesAfterDelete(m, 1, stNext(1, 2))).toEqual({ changed: true, evict: false });
    expect(m.extra?.bbs_leaf).toMatchObject({ id: '丙', swipe: 1 });
    expect(leafOn(m, 1)).toMatchObject({ id: '丙', swipe: 1 });
  });

  it('删的是最后一页：消息上就是新的最后一页，存回的内容不变', () => {
    const m = message([{ extra: { bbs_leaf: leaf('甲', 0) } }], 0, '第 0 页', { bbs_leaf: leaf('甲', 0) });
    expect(renumberPagesAfterDelete(m, 1, stNext(1, 1))).toEqual({ changed: false, evict: false });
    expect(leafOn(m, 0)).toMatchObject({ id: '甲', swipe: 0 });
  });
});

describe('原版较新的版本、TT：发事件之前已把 swipe_id 改成删之后的页号', () => {
  it('删前面的页(新页号 = 显示页-1)：消息上的记录和分页记录同样改号', () => {
    // 原来:0 甲(删掉)、1 乙、2 丙(显示中,自己的摘要记 2,只在消息上)
    const m = message([{ extra: {} }, { extra: {} }], 1, '第 1 页', { bbs_leaf: leaf('丙', 2) });
    expect(renumberPagesAfterDelete(m, 0, 1)).toEqual({ changed: true, evict: false });
    expect(m.extra?.bbs_leaf).toMatchObject({ id: '丙', swipe: 1 });
  });

  it('删紧挨在显示页前面的那一页(新页号 = 删的页)：同样改号，不移手动修改', () => {
    // 原来:0 甲、1 乙(删掉)、2 丙(显示中,自己的摘要带手动修改)
    const m = message([{ extra: {} }, { extra: {} }], 1, '第 1 页', { bbs_leaf: leaf('丙', 2, { manualOps: { items: {} } }) });
    expect(renumberPagesAfterDelete(m, 1, 1)).toEqual({ changed: true, evict: false });
    expect(m.extra?.bbs_leaf).toMatchObject({ id: '丙', swipe: 1 });
  });

  it('删后面的页：显示中那一页不改号', () => {
    // 原来:0 甲(显示中)、1 乙、2 丙(删掉)、3 丁
    const m = message([{ extra: { bbs_leaf: leaf('甲', 0) } }, { extra: {} }, { extra: { bbs_leaf: leaf('丁', 3) } }], 0, '第 0 页', { bbs_leaf: leaf('甲', 0) });
    renumberPagesAfterDelete(m, 2, 0);
    expect(m.extra?.bbs_leaf).toMatchObject({ id: '甲', swipe: 0 });
    expect(leafOn(m, 2)).toMatchObject({ id: '丁', swipe: 2 });
  });

  it('删显示中的那一页(原版较新的版本：消息上还是它)：要移手动修改，不存回', () => {
    const m = message([{ extra: {} }, { extra: { bbs_leaf: leaf('丙', 2) } }], 1, DELETED_TEXT, { bbs_leaf: leaf('乙', 1) });
    expect(renumberPagesAfterDelete(m, 1, 1)).toEqual({ changed: true, evict: true });
    expect(leafOn(m, 1)).toMatchObject({ id: '丙', swipe: 1 });
  });

  it('删显示中的最后一页(新页是前一页)：认出消息上是被删那一页，不存回', () => {
    const m = message([{ extra: {} }, { extra: { bbs_leaf: leaf('乙', 1) } }], 1, DELETED_TEXT, { bbs_leaf: leaf('丙', 2) });
    expect(renumberPagesAfterDelete(m, 2, 1)).toEqual({ changed: false, evict: true });
    expect(leafOn(m, 1)).toMatchObject({ id: '乙', swipe: 1 });
  });

  it('删显示中的最后一页、正文与前一页相同、摘要是从前一页带过来的旧副本：生成时间对不上，不存回', () => {
    // 原来:0 甲、1 乙(自己的摘要带手动修改)、2 丙(显示中,删掉;正文与乙相同,摘要是翻出来时带着的乙的旧副本)
    const own = leaf('乙', 1, { manualOps: { items: { add: [{ name: '灯笼', qty: 1 }] } } });
    const m = message([{ extra: {} }, { extra: { bbs_leaf: own }, gen_started: 't1' }], 1, '一样的正文', { bbs_leaf: leaf('乙', 1) }, ['第 0 页', '一样的正文'], { gen_started: 't2' });
    expect(renumberPagesAfterDelete(m, 2, 1)).toEqual({ changed: false, evict: false });
    expect(leafOn(m, 1)?.manualOps).toBeDefined();
  });

  it('删显示中的最后一页、两页都没有生成时间：正文对不上就不存回', () => {
    const m = message([{ extra: {} }, { extra: { bbs_leaf: leaf('乙新', 1) } }], 1, DELETED_TEXT, { bbs_leaf: leaf('乙', 1) });
    expect(renumberPagesAfterDelete(m, 2, 1)).toEqual({ changed: false, evict: false });
    expect(leafOn(m, 1)?.id).toBe('乙新');
  });

  it('删显示中的最后一页、正文与前一页相同、都没有生成时间：摘要记的是被删那一页，不存回', () => {
    const m = message([{ extra: {} }, { extra: { bbs_leaf: leaf('乙', 1) } }], 1, '一样的正文', { bbs_leaf: leaf('丙', 2) }, ['第 0 页', '一样的正文']);
    expect(renumberPagesAfterDelete(m, 2, 1)).toEqual({ changed: false, evict: true });
    expect(leafOn(m, 1)?.id).toBe('乙');
  });

  it('TT 删显示中的那一页(事件之前已经载入了挪上来的那一页)：消息上的记录跟着改号', () => {
    // 原来:0 甲、1 乙(显示中,删掉)、2 丙(自己的摘要记 2);TT 已把丙载入消息
    const m = message([{ extra: {} }, { extra: { bbs_leaf: leaf('丙', 2) } }], 1, '第 1 页', { bbs_leaf: leaf('丙', 2) });
    expect(renumberPagesAfterDelete(m, 1, 1)).toEqual({ changed: true, evict: false });
    expect(m.extra?.bbs_leaf).toMatchObject({ id: '丙', swipe: 1 });
    expect(leafOn(m, 1)).toMatchObject({ id: '丙', swipe: 1 });
  });

  it('开场白：正文里的宏已经换掉、与分页里的正文对不上，照样按页号改', () => {
    const texts = ['你好，{{user}}。甲', '你好，{{user}}。丙'];
    // 原来:0 甲(删掉)、1 乙、2 丙(显示中)→ 删甲,新页号 1
    const a = message([{ extra: {} }, { extra: { bbs_leaf: leaf('丙', 2) } }], 1, '你好，林舟。丙', { bbs_leaf: leaf('丙', 2) }, ['你好，{{user}}。乙', texts[1]]);
    expect(renumberPagesAfterDelete(a, 0, 1)).toEqual({ changed: true, evict: false });
    expect(a.extra?.bbs_leaf).toMatchObject({ swipe: 1 });
    // 原来:0 甲、1 乙(删掉)、2 丙(显示中)→ 删乙,新页号 1
    const b = message([{ extra: {} }, { extra: { bbs_leaf: leaf('丙', 2) } }], 1, '你好，林舟。丙', { bbs_leaf: leaf('丙', 2) }, texts);
    expect(renumberPagesAfterDelete(b, 1, 1)).toEqual({ changed: true, evict: false });
    expect(b.extra?.bbs_leaf).toMatchObject({ swipe: 1 });
  });
});

describe('存回分页记录', () => {
  it('消息上已经没有摘要(删过了)：分页记录里宝书的旧数据也去掉，别的扩展的留着', () => {
    const m = message([{ extra: {} }, { extra: { bbs_leaf: leaf('乙', 2), bbs_recall: recall(2), other_extension: 1 } }], 2, '第 1 页', {});
    renumberPagesAfterDelete(m, 0, stNext(0, 2));
    expect(pages(m)[1]?.extra).toEqual({ other_extension: 1 });
  });

  it('消息上值为 undefined 的项当作没有：分页记录里的同名项去掉', () => {
    const m = message([{ extra: { bbs_leaf: leaf('乙', 1), bbs_omit: false } }], 1, '第 0 页', { bbs_leaf: undefined, bbs_omit: true });
    renumberPagesAfterDelete(m, 0, stNext(0, 1));
    expect(pages(m)[0]?.extra).toEqual({ bbs_omit: true });
  });

  it('生成时间一边是 Date、一边是存盘后的字符串：按时间比', () => {
    const at = '2026-12-11T00:00:00.000Z';
    const m = message([{ extra: {}, gen_started: at }], 0, '第 0 页', { bbs_leaf: leaf('甲', 0) }, undefined, { gen_started: new Date(at) });
    renumberPagesAfterDelete(m, 1, stNext(1, 1));
    expect(leafOn(m, 0)).toMatchObject({ id: '甲' });
  });
});
