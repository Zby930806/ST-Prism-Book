/**
 * TT 酒馆(TauriTavern)的「冷分页」。
 *
 * TT 的设置里打开 cold_swipes_enabled(默认关)后,载入聊天时除最后一楼外,有多个回复分页的楼层只保留当前那一页:
 * 其余的 swipes[i]、swipe_info[i] 是 null,消息上带着 tt_swipe_cold: { sourceId, record },
 * 指向打开着的聊天文件里的那条原记录。TT 自己在翻页、编辑之前才把整条消息读回来(原地补齐空位并去掉标记)。
 * 切换聊天时 TT 关掉这份来源:之后带着标记的消息既读不回来,也保存不进别的聊天。
 * 读回用 TT 的 /scripts/chat-payload-transport.js:readColdSwipeRecord 只读出原记录、不改消息;
 * hydrateMessageSwipes 原地补齐(空位才补,消息上已有的以消息为准)。原版酒馆没有这些,消息上也不会有标记。
 */

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** 冷分页的标记:来源(打开着的聊天文件)和原记录在文件里的序号(0 是文件头,消息从 1 起)。 */
export interface ColdRef {
  sourceId: number;
  record: number;
}

/** 用到的 TT 接口。 */
export interface ColdSwipeHost {
  readColdSwipeRecord(reference: ColdRef): Promise<unknown>;
  hydrateMessageSwipes(message: unknown): Promise<void>;
}

let hostPromise: Promise<ColdSwipeHost> | null = null;
let testHost: ColdSwipeHost | null = null;

async function loadHost(): Promise<ColdSwipeHost> {
  // 变量持有路径,避免 Vite/vue-tsc 把它当本地模块解析
  const transportPath = '/scripts/chat-payload-transport.js';
  const mod = await import(/* @vite-ignore */ transportPath) as Record<string, unknown>;
  const read = mod.readColdSwipeRecord;
  const hydrate = mod.hydrateMessageSwipes;
  if (typeof read !== 'function' || typeof hydrate !== 'function') throw new Error('这个版本的 TT 酒馆没有提供读取回复分页的接口');
  return {
    readColdSwipeRecord: read as ColdSwipeHost['readColdSwipeRecord'],
    hydrateMessageSwipes: hydrate as ColdSwipeHost['hydrateMessageSwipes'],
  };
}

function host(): Promise<ColdSwipeHost> {
  if (testHost) return Promise.resolve(testHost);
  hostPromise ??= loadHost().catch((error: unknown) => {
    hostPromise = null;
    throw error;
  });
  return hostPromise;
}

/** 测试用:换成假的 TT 接口;传 null 恢复。 */
export function __setColdSwipeHost(fake: ColdSwipeHost | null): void {
  testHost = fake;
  hostPromise = null;
}

/** 消息带着冷分页标记:其他回复分页还没有载入。 */
export function isColdMessage(message: unknown): boolean {
  return isRecord(message) && message.tt_swipe_cold != null;
}

/** 消息上的冷分页标记;没有标记或认不出时返回 null。 */
export function coldRef(message: unknown): ColdRef | null {
  const marker = isRecord(message) ? message.tt_swipe_cold : undefined;
  if (!isRecord(marker)) return null;
  const { sourceId, record } = marker;
  if (typeof sourceId !== 'number' || !Number.isInteger(sourceId) || sourceId < 0) return null;
  if (typeof record !== 'number' || !Number.isInteger(record) || record < 1) return null;
  return { sourceId, record };
}

/** 标记的比较用键:TT 补齐消息后标记会去掉,重新载入聊天后来源会换。 */
export const coldKey = (ref: ColdRef): string => `${ref.sourceId}:${ref.record}`;

/** 读出这条消息在聊天文件里的原记录(含全部回复分页),不改消息。 */
export async function readColdRecord(ref: ColdRef): Promise<Record<string, unknown>> {
  const record = await (await host()).readColdSwipeRecord({ sourceId: ref.sourceId, record: ref.record });
  if (!isRecord(record)) throw new Error('TT 酒馆读回的原记录不是一条消息');
  return record;
}

/**
 * 整条消息的深拷贝。带冷分页标记的,在拷贝上补齐没载入的回复分页并去掉标记(要在当前聊天的来源还开着时调用);
 * 原消息不动。没有标记的照样深拷贝。
 */
export async function completeCopy<T>(message: T): Promise<T> {
  const copy = JSON.parse(JSON.stringify(message)) as T;
  if (!isColdMessage(copy)) return copy;
  if (!coldRef(copy)) throw new Error('回复分页的标记认不出来');
  await (await host()).hydrateMessageSwipes(copy);
  if (isColdMessage(copy)) throw new Error('TT 酒馆没有补齐回复分页');
  return copy;
}
