/** 最近一次向量召回结果的本机缓存键。 */
export const RECALL_CACHE_STORAGE_KEY = 'bbs_vec_recall_cache';

/** 仅在本页内使用。手动修改在存储不可用时也能让重排重试所用的查询失效。 */
export let recallCacheRevision = 0;

/** 索引素材变化后立即失效旧召回结果，避免下一次生成复用修改前的内容。 */
export function invalidateRecallCache(): void {
  recallCacheRevision++;
  try {
    localStorage.removeItem(RECALL_CACHE_STORAGE_KEY);
  } catch {
    /* 隐私模式/存储不可用时无需处理。 */
  }
}

/**
 * 对账删掉了某个聊天的向量之后调用:记着的召回结果只有候选里用到了已经不在的摘要才作废。
 * present 是这个聊天现在全部有效摘要的 id(对账时发给向量库的那一份)。
 * 重新生成、翻页时被换掉那条回复的摘要会被对账删掉;那条回复本来就不参与召回、不在候选里,不必因此把召回整个重跑。
 * 记着的结果属于别的聊天时与这次对账无关,留着;没有记下聊天和候选的(旧版本存的)或读不出来的,照旧作废。
 */
export function invalidateRecallCacheIfMissing(chatId: string, present: Iterable<string>): void {
  let cached: { chatId?: unknown; leafIds?: unknown } | null;
  try {
    const raw = localStorage.getItem(RECALL_CACHE_STORAGE_KEY);
    if (!raw) return;
    cached = JSON.parse(raw);
  } catch {
    invalidateRecallCache();
    return;
  }
  if (!cached || typeof cached.chatId !== 'string' || !Array.isArray(cached.leafIds)) {
    invalidateRecallCache();
    return;
  }
  if (cached.chatId !== chatId) return;
  const now = new Set(present);
  if (cached.leafIds.some(id => !now.has(id as string))) invalidateRecallCache();
}
