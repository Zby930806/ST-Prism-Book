import type { STMessage } from '@/st/context';
import { isRecord } from './compatibility';
import type { LeafExtra } from './types';

/**
 * 宝书记在回复各分页(酒馆的 swipe_info[i].extra)上、按页码认的记录:逐楼摘要(bbs_leaf)和楼层面板的召回记录(bbs_recall)。
 * 两者都用 swipe 记生成时所在的页(从 0 起,没记的按 0),只在页码等于消息当前的 swipe_id 时算数(见 apply.ts 的 leafValid、
 * vector/floorRecall.ts 的 readFloorRecall)。酒馆翻出新的一页时会把上一页的 extra 整份复制过去,所以别的页上常有对不上页码的旧副本。
 */
const PAGED_KEYS = ['bbs_leaf', 'bbs_recall'] as const;
/** 宝书自己存在消息 extra 里的数据都以这个开头(摘要、召回记录、番外、隐藏、提示楼标记)。 */
const OWN_PREFIX = 'bbs_';
/** 酒馆载入一页时和正文、extra 一起换上的生成时间(syncSwipeToMes)。 */
const STAMP_KEYS = ['send_date', 'gen_started', 'gen_finished'] as const;

export interface PageDeleteResult {
  /** 改动过分页记录或消息上的记录 */
  changed: boolean;
  /** 消息上的摘要(按删之前的页码)记的正是被删那一页:调用方先把它上面的手动修改移走(被删那页的数据随后会被换掉) */
  evict: boolean;
}

/**
 * 酒馆保存时会同时写入消息和 swipe_info。正常翻页前宿主会再抄一次 extra，但直接保存、
 * 核对总结或删除分页时不一定先抄。只同步当前页的摘要，不动其他扩展字段，不补建 TT 的冷页。
 * 事务式迁移和备份恢复另有回滚流程，不在这里改写。
 */
export function writeCurrentLeaf(message: STMessage, leaf: LeafExtra | undefined): void {
  const prior = message.extra?.bbs_leaf;
  if (leaf) message.extra = { ...message.extra, bbs_leaf: leaf };
  else if (message.extra) delete message.extra.bbs_leaf;

  const id = message.swipe_id ?? 0;
  const pages = (message as unknown as Record<string, unknown>).swipe_info;
  if (!Array.isArray(pages) || !Number.isInteger(id) || id < 0) return;
  const page = pages[id];
  if (!isRecord(page) || (page.extra != null && !isRecord(page.extra))) return;
  const extra = isRecord(page.extra) ? page.extra : {};
  if (leaf) {
    if ((leaf.swipe ?? 0) !== id) return;
    // 分页记录与消息独立，避免删页重编号时把同一对象挪两次。只复制可存入聊天的 JSON。
    page.extra = { ...extra, bbs_leaf: JSON.parse(JSON.stringify(leaf)) };
  } else if (prior?.id && isRecord(extra.bbs_leaf) && extra.bbs_leaf.id === prior.id) {
    delete extra.bbs_leaf;
  }
}

/** 记录的页码:没记的按 0;记了却不是非负整数时返回 null(结构有问题,留给兼容检查,这里不动)。 */
function recordPage(rec: Record<string, unknown>): number | null {
  if (rec.swipe === undefined) return 0;
  return Number.isInteger(rec.swipe) && (rec.swipe as number) >= 0 ? rec.swipe as number : null;
}

/**
 * 记录 rec 原来在第 i+1 页、现在挪到第 i 页:本来算数的(记 i+1)改记 i;本来不算数、却正好对上新位置的旧副本(记 i)改记 i+1;
 * 其余照旧都对不上,不动。没记页码的旧记录按第一页的算,挪到第一页时同样记上原来的位置,不当成第一页的。
 */
function shiftRecord(rec: Record<string, unknown>, i: number): boolean {
  const page = recordPage(rec);
  if (page === i + 1) rec.swipe = i;
  else if (page === i) rec.swipe = i + 1;
  else return false;
  return true;
}

function shiftExtra(extra: unknown, i: number): boolean {
  if (!isRecord(extra)) return false;
  let changed = false;
  for (const key of PAGED_KEYS) {
    const rec = extra[key];
    if (isRecord(rec) && shiftRecord(rec, i)) changed = true;
  }
  return changed;
}

function stamp(value: unknown): string {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
  return value === undefined || value === null ? '' : String(value);
}

/** 消息上此刻是不是分页记录 page(正文 text)那一页的数据:正文和生成时间都对得上。 */
function holdsPage(message: STMessage, page: unknown, text: unknown): boolean {
  if (!isRecord(page) || typeof message.mes !== 'string' || message.mes !== text) return false;
  const fields = message as unknown as Record<string, unknown>;
  return STAMP_KEYS.every(key => stamp(fields[key]) === stamp(page[key]));
}

/**
 * 把消息上宝书的数据(extra 里 bbs_ 开头的项)存回分页记录 page:原版 1.15 删完总按分页记录重新载入,
 * 只在消息上、还没同步进分页记录的摘要和番外标记会丢。分页记录里宝书有、消息上没有的去掉;别的扩展的数据不动。
 */
function storeBack(message: STMessage, page: unknown): boolean {
  if (!isRecord(page)) return false;
  const source = (isRecord(message.extra) ? message.extra : {}) as Record<string, unknown>;
  const target = (isRecord(page.extra) ? page.extra : {}) as Record<string, unknown>;
  let changed = false;
  for (const key of Object.keys(target)) {
    if (key.startsWith(OWN_PREFIX) && source[key] === undefined) { delete target[key]; changed = true; }
  }
  for (const [key, value] of Object.entries(source)) {
    if (!key.startsWith(OWN_PREFIX) || value === undefined || JSON.stringify(target[key]) === JSON.stringify(value)) continue;
    target[key] = structuredClone(value);
    changed = true;
  }
  if (changed && page.extra !== target) page.extra = target;
  return changed;
}

/**
 * 酒馆删掉一条回复的第 deleted 页之后调用(MESSAGE_SWIPE_DELETED;这时 swipes、swipe_info 已经去掉了那一页)。
 * 后面各页往前挪了一位,宝书按页码认的记录跟着改号(规则见 shiftRecord),不然挪上来那一页的摘要失效,
 * 别的页带过来的旧副本却可能对上新位置、被当成这一页的摘要。
 *
 * 分页记录怎么改与酒馆的先后无关。消息上的记录(显示中那一页的数据)要看发事件那一刻消息上是哪一页的数据,
 * 各版本不一样(源码核对过),newSwipeId 是事件里的新页号:
 *  - 原版 1.13.5、1.14:发事件之前把 swipe_id 改成 newSwipeId = min(deleted, 剩下页数-1) 并载入那一页,之后存盘、重载聊天。
 *  - 原版 1.15:swipe_id 还是删之前显示的页,消息上是那一页的数据;事件之后总按分页记录载入第 min(deleted, 剩下页数-1) 页。
 *  - 原版较新的版本:新页号相对显示中的页算(删前面的页是 显示页-1,删后面的页是 显示页,删的就是显示页时同 1.15),
 *    发事件之前改 swipe_id;删的是显示中那一页时消息上还是它的数据,事件之后载入新页;删别的页时之后不再载入。
 *  - TT 酒馆 2.5.1:同较新的原版,只是删的是显示中那一页时,事件之前已经载入了新页(改号之前的数据)。
 * 所以 swipe_id 不等于 newSwipeId 只会是 1.15,按页号就知道消息上是哪一页。相等时:新页号不等于 deleted、又不是「删最后一页、
 * 停在新的最后一页」,消息上一定是留下来的那一页;等于 deleted 时可能是被删那一页(原版删显示中的页),也可能是挪上来的那一页,
 * 都按挪上来的改号(是被删那一页时,酒馆随后整份换掉),也都不需要存回;删的是最后一页、停在新的最后一页时,
 * 只有正文和生成时间都对得上、摘要又不是被删那一页的,才当作留下来的那一页(1.15 显示的就是它,随后重新载入,要存回)。
 * 不知道新页号时只改分页记录。evict 只看消息上的摘要记的页码,与先后无关:等于 deleted 的,不是被删那一页自己的摘要,
 * 就是从它带过来、在别的页上本来就不算数的旧副本。
 */
export function renumberPagesAfterDelete(message: STMessage, deleted: number, newSwipeId?: number): PageDeleteResult {
  const pages = (message as unknown as Record<string, unknown>).swipe_info;
  if (!Array.isArray(pages) || !Number.isInteger(deleted) || deleted < 0) return { changed: false, evict: false };
  const extra = isRecord(message.extra) ? message.extra : undefined;
  const leaf = extra?.bbs_leaf;
  const evict = isRecord(leaf) && recordPage(leaf) === deleted;
  const at = typeof message.swipe_id === 'number' ? message.swipe_id : 0;
  const last = pages.length - 1;
  // asPage:消息上的记录按哪一页改号(删之后的页号,-1 表示不改);store:先存回那一页的分页记录
  let asPage = -1;
  let store = false;
  if (newSwipeId === undefined) {
    // 不知道是哪种先后:只改分页记录
  } else if (at !== newSwipeId) {
    if (at !== deleted) { asPage = at > deleted ? at - 1 : at; store = true; }
  } else if (newSwipeId !== last || deleted !== last + 1) {
    asPage = newSwipeId;
  } else if (!evict && holdsPage(message, pages[newSwipeId], message.swipes?.[newSwipeId])) {
    asPage = newSwipeId;
    store = true;
  }

  let changed = false;
  if (store && asPage < pages.length && storeBack(message, pages[asPage])) changed = true;
  for (let i = deleted; i < pages.length; i++) {
    const page = pages[i];
    if (isRecord(page) && shiftExtra(page.extra, i)) changed = true;
  }
  if (asPage >= deleted && shiftExtra(extra, asPage)) changed = true;
  return { changed, evict };
}
