/**
 * TT 酒馆打开「冷分页」时(见 st/coldSwipes.ts),没载入的回复分页上的摘要在消息里看不到。
 * 总结引用的摘要可能就在那些分页上:兼容检查和清理残缺总结要先把它们读出来,否则会把还在的摘要当成丢了
 * (进入只读保护、提示清理,分支聊天在载入时还会直接删掉这些总结)。
 * 这里只读出那些分页上的摘要 id,不改消息,也不留下分页正文。结果按消息记着;
 * 标记变了(TT 已经补齐了这条消息,或重新载入了聊天)就不再用。
 */

import { coldKey, coldRef, isColdMessage, readColdRecord, type ColdRef } from '@/st/coldSwipes';
import { isRecord, legacyLeafStructureIssue } from './compatibility';

interface ColdPages {
  key: string;
  /** 结构完整、兼容检查认可的摘要 id */
  valid: string[];
  /** 有 id 和增量的摘要 id:清理残缺总结时算作还在(与 pruneBrokenComps 看其他分页的口径相同) */
  intact: string[];
  /** 结构有问题的摘要的说明 */
  issues: string[];
}
const loaded = new WeakMap<object, ColdPages>();

/** 当前聊天里已经读出来的冷分页上的摘要。 */
export interface ColdPageInfo {
  valid: Set<string>;
  intact: Set<string>;
  issues: string[];
  /** 还有带冷分页标记、没读过的消息 */
  unchecked: boolean;
}

export function coldPageInfo(chat: readonly unknown[]): ColdPageInfo {
  const info: ColdPageInfo = { valid: new Set(), intact: new Set(), issues: [], unchecked: false };
  for (const m of chat) {
    if (!isColdMessage(m)) continue;
    const ref = coldRef(m);
    const pages = ref ? loaded.get(m as object) : undefined;
    if (!ref || !pages || pages.key !== coldKey(ref)) {
      info.unchecked = true;
      continue;
    }
    for (const id of pages.valid) info.valid.add(id);
    for (const id of pages.intact) info.intact.add(id);
    info.issues.push(...pages.issues);
  }
  return info;
}

/** 原记录里、当前消息上还是空位(没载入)的那些分页上的摘要。消息上已有的分页以消息为准。 */
function pagesOf(message: Record<string, unknown>, original: Record<string, unknown>, key: string): ColdPages {
  const live = Array.isArray(message.swipe_info) ? message.swipe_info : [];
  const pages = Array.isArray(original.swipe_info) ? original.swipe_info : [];
  const out: ColdPages = { key, valid: [], intact: [], issues: [] };
  pages.forEach((page, i) => {
    if (live[i] != null) return;
    const leaf = isRecord(page) && isRecord(page.extra) ? page.extra.bbs_leaf : undefined;
    if (leaf == null) return;
    if (isRecord(leaf) && typeof leaf.id === 'string' && isRecord(leaf.delta)) out.intact.push(leaf.id);
    const why = legacyLeafStructureIssue(leaf);
    if (why) out.issues.push(why);
    else out.valid.push((leaf as { id: string }).id);
  });
  return out;
}

/** 同时读几条:TT 每读一条都要打开一次聊天文件里的那一段。 */
const CONCURRENCY = 4;

/**
 * 读出还没读过的冷分页上的摘要。stillHere() 为假(换了聊天)时停下。
 * 读失败时抛错(其余的不再读,已经读出来的照样记着)。
 */
export async function loadColdPages(chat: readonly unknown[], stillHere: () => boolean): Promise<void> {
  const queue: Array<{ message: Record<string, unknown>; ref: ColdRef }> = [];
  for (const m of chat) {
    if (!isColdMessage(m)) continue;
    const ref = coldRef(m);
    if (!ref) throw new Error('有楼层的回复分页标记认不出来');
    if (loaded.get(m as object)?.key !== coldKey(ref)) queue.push({ message: m as Record<string, unknown>, ref });
  }
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed && next < queue.length && stillHere()) {
      const { message, ref } = queue[next++];
      let original: Record<string, unknown>;
      try {
        original = await readColdRecord(ref);
      } catch (error) {
        failed = true;
        throw error;
      }
      if (!stillHere()) return;
      // 读的期间 TT 可能已经补齐了这条消息(翻页、编辑之前会这样做):标记变了就不记
      const now = coldRef(message);
      if (!now || coldKey(now) !== coldKey(ref)) continue;
      loaded.set(message, pagesOf(message, original, coldKey(ref)));
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker));
}
