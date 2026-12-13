import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invalidateRecallCache, invalidateRecallCacheIfMissing, RECALL_CACHE_STORAGE_KEY } from './cache';

// 对账删掉向量之后,记着的召回结果只在候选里用到了被删的摘要时才作废。
let storage: Map<string, string>;
const remember = (value: unknown) => storage.set(RECALL_CACHE_STORAGE_KEY, typeof value === 'string' ? value : JSON.stringify(value));
const kept = () => storage.has(RECALL_CACHE_STORAGE_KEY);
const result = (patch: Record<string, unknown> = {}) => ({ key: 'c1|8|aa|bb|p', text: '[相关回忆]…', debug: {}, chatId: 'c1', leafIds: ['L1', 'L2'], ...patch });

beforeEach(() => {
  storage = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
    removeItem: (k: string) => storage.delete(k),
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('对账删掉向量后,记着的召回结果要不要作废', () => {
  it('候选里的摘要都还在:留着(被删的是别的摘要,比如被换掉那条回复的)', () => {
    remember(result());
    invalidateRecallCacheIfMissing('c1', ['L0', 'L1', 'L2', 'L3']);
    expect(kept()).toBe(true);
  });

  it('候选里有一条已经不在:作废', () => {
    remember(result());
    invalidateRecallCacheIfMissing('c1', ['L0', 'L1', 'L3']);
    expect(kept()).toBe(false);
  });

  it('候选是空的(只召回了旧档,或没有候选属于本聊天):留着', () => {
    remember(result({ leafIds: [] }));
    invalidateRecallCacheIfMissing('c1', []);
    expect(kept()).toBe(true);
  });

  it('记着的结果属于别的聊天:与这次对账无关,留着', () => {
    remember(result({ chatId: 'c2' }));
    invalidateRecallCacheIfMissing('c1', []);
    expect(kept()).toBe(true);
  });

  it('旧版本存的结果没有记下聊天和候选:照旧作废', () => {
    remember({ key: 'c1|8|aa|bb|p', text: 't', debug: {} });
    invalidateRecallCacheIfMissing('c1', ['L1', 'L2']);
    expect(kept()).toBe(false);
    remember(result({ leafIds: 'L1' }));
    invalidateRecallCacheIfMissing('c1', ['L1']);
    expect(kept()).toBe(false);
    remember(result({ chatId: 7 }));
    invalidateRecallCacheIfMissing('c1', ['L1', 'L2']);
    expect(kept()).toBe(false);
  });

  it('读不出来的内容作废;本来就没有记着的结果时什么也不做', () => {
    remember('{不是 JSON');
    invalidateRecallCacheIfMissing('c1', ['L1']);
    expect(kept()).toBe(false);
    remember('null');
    invalidateRecallCacheIfMissing('c1', ['L1']);
    expect(kept()).toBe(false);
    const removeItem = vi.fn();
    vi.stubGlobal('localStorage', { getItem: () => null, removeItem });
    invalidateRecallCacheIfMissing('c1', ['L1']);
    expect(removeItem).not.toHaveBeenCalled();
  });

  it('浏览器存储不可用时不抛错', () => {
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('denied'); }, removeItem: () => { throw new Error('denied'); } });
    expect(() => invalidateRecallCacheIfMissing('c1', ['L1'])).not.toThrow();
    expect(() => invalidateRecallCache()).not.toThrow();
  });
});
