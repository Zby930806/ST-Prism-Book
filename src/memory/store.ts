import { apiSettings, currentCharKey } from '@/api/settings';
import { sanitizeDetail } from '@/api/errors';
import { getContext, type STMessage } from '@/st/context';
import { toast } from '@/st/toast';
import { reactive } from 'vue';
import { coldPageInfo, loadColdPages } from './coldPages';
import { convertedForest, inspectCompatibility, isRecord, legacyLeafStructureIssue, type CompatibilityReport } from './compatibility';
import { deriveMemory, getLeaf, leafValid, relocateManualOps } from './apply';
import { isAiFloor, pendingAiFloors } from './engine';
import { initialStoryTime, latestStoryTime } from './timeTag';
import type { BaibaiMemory, LeafExtra, MemSummary, VarTemplate, VarTier } from './types';
import { createEmptyMemory, MEMORY_KEY, MEMORY_VERSION, normalizeTemplate } from './types';

/**
 * 响应式记忆镜像。
 * 真源:① 压缩节点森林 = chat_metadata[MEMORY_KEY].summaries;② 叶子 = chat 各消息 extra.bbs_leaf。
 * state / items / plans 是从 chat 重放出的派生缓存,供 Vue 渲染。
 */
export const memory = reactive<BaibaiMemory>(createEmptyMemory());

/** coldError:读取 TT 酒馆未载入的回复分页失败时的原因(见 scheduleColdPageLoad)。 */
export const compatibilityState = reactive<CompatibilityReport & { converting: boolean; coldError: string }>({
  mode: 'ready', leaves: 0, summaries: 0, issues: [], conversion: [], repairable: [], frozenFloors: [], coldPending: false,
  converting: false, coldError: '',
});
let checkedChat: STMessage[] | undefined;
let checkedMetadata: unknown;
let checkedRaw: unknown;
let checkedChatId: string | undefined;
export function checkCompatibility(): void {
  const ctx = getContext();
  checkedChat = ctx?.chat;
  checkedMetadata = ctx?.chatMetadata;
  checkedChatId = ctx?.getCurrentChatId?.();
  const raw = (ctx?.chatMetadata as Record<string, unknown> | undefined)?.[MEMORY_KEY];
  checkedRaw = raw;
  const chat = checkedChat ?? [];
  Object.assign(compatibilityState, inspectCompatibility(raw, chat, coldPageInfo(chat)), { coldError: '' });
  if (compatibilityState.coldPending) scheduleColdPageLoad();
}
/** 缓存只属于本次加载的聊天；切换聊天不能沿用另一聊天的兼容结论。 */
export function memoryWriteIssue(): string {
  const ctx = getContext();
  const raw = (ctx?.chatMetadata as Record<string, unknown> | undefined)?.[MEMORY_KEY];
  if (checkedChat !== ctx?.chat || checkedMetadata !== ctx?.chatMetadata || checkedChatId !== ctx?.getCurrentChatId?.() || checkedRaw !== raw) checkCompatibility();
  if (compatibilityState.converting) return '正在本地转换旧记忆，请稍候。';
  // 宿主翻页/编辑会原地改消息，引用缓存不能代表叶子结构仍成立。
  // 这里只复查叶子结构；不能在合法删楼事务清理祖先前把暂时孤儿的树误判为损坏。
  // 未记分页的旧摘要翻到非第一页只冻结那一楼,不在这里重新判定整段聊天。
  if (compatibilityState.mode === 'ready' && ctx?.chat?.some(m => legacyLeafStructureIssue(m?.extra?.bbs_leaf))) checkCompatibility();
  if (compatibilityState.mode === 'ready') return '';
  if (compatibilityState.mode === 'convert') return '检测到旧版记忆，请在摘要页确认本地转换；不需要重新摘要，也不会调用模型。';
  if (compatibilityState.coldPending) {
    return compatibilityState.coldError
      ? `读取 TT 酒馆未载入的回复分页失败（${compatibilityState.coldError}），旧记忆暂时只读。可以重新载入聊天再试；不要清理总结或全部重新摘要。`
      : '正在从 TT 酒馆读入未载入的回复分页，读完会自动重新核对，请稍候。';
  }
  if (compatibilityState.repairable.length) {
    return `旧记忆保护中：${compatibilityState.repairable.length} 条总结引用了当前聊天里不存在的楼层（多为删除楼层后残留）。`
      + '请先用酒馆的「管理聊天文件」导出聊天备份，再在摘要页的只读保护说明中点「清理残缺的总结」；逐楼摘要会保留。';
  }
  return '旧记忆保护中：' + compatibilityState.issues.join('；') + '。请先备份并核对，不要全部重新摘要。';
}
export function assertMemoryWritable(): void {
  const issue = memoryWriteIssue();
  if (issue) throw new Error(issue);
}

/**
 * 读入 TT 酒馆没载入的回复分页(见 coldPages.ts)。读失败了不自动重来(重新载入聊天会再读);
 * 读完了还有没读到的(读的期间又出现了新的)最多再读两轮。
 * 读完后:之前因此只读的,重新载入记忆、重新核对;不论哪种,都交给 onColdPagesLoaded 登记的处理(引擎补做清理、刷新注入)。
 */
interface ColdLoad {
  meta: unknown;
  chatId: string | undefined;
  round: number;
  promise: Promise<void>;
  settled: boolean;
  error: string;
}
const COLD_LOAD_ROUNDS = 3;
let coldLoad: ColdLoad | null = null;
let afterColdLoad: (() => void) | null = null;

export function onColdPagesLoaded(handler: () => void): void {
  afterColdLoad = handler;
}

/** 开始为当前聊天读入回复分页;已经在读、或这个聊天读失败过时不再开始。 */
export function scheduleColdPageLoad(): void {
  const ctx = getContext();
  const chat = ctx?.chat;
  if (!ctx || !chat) return;
  const meta = ctx.chatMetadata;
  const chatId = ctx.getCurrentChatId?.();
  const previous = coldLoad && coldLoad.meta === meta && coldLoad.chatId === chatId ? coldLoad : null;
  if (previous && !previous.settled) return;
  if (previous && (previous.error || previous.round >= COLD_LOAD_ROUNDS)) {
    if (compatibilityState.coldPending) compatibilityState.coldError = previous.error || '读完之后仍有回复分页没有读入';
    return;
  }
  const load: ColdLoad = { meta, chatId, round: (previous?.round ?? 0) + 1, promise: Promise.resolve(), settled: false, error: '' };
  coldLoad = load;
  const stillHere = () => {
    const now = getContext();
    return coldLoad === load && now?.chat === chat && now?.chatMetadata === meta && now?.getCurrentChatId?.() === chatId;
  };
  load.promise = loadColdPages(chat, stillHere).then(
    () => {
      load.settled = true;
      if (!stillHere()) return;
      if (compatibilityState.coldPending) {
        loadMemory();
        relocateStaleManualOps();
      }
      afterColdLoad?.();
    },
    (error: unknown) => {
      load.settled = true;
      load.error = sanitizeDetail(error instanceof Error ? error.message : String(error)).slice(0, 120) || '原因不明';
      console.warn('[棱镜宝书] 读取 TT 酒馆未载入的回复分页失败', error);
      if (stillHere() && compatibilityState.coldPending) compatibilityState.coldError = load.error;
    },
  );
}

/** 正在为当前聊天读入回复分页、而记忆因此只读时,等它读完(最多 ms 毫秒)。 */
export async function waitForColdPages(ms: number): Promise<void> {
  const load = coldLoad;
  if (!load || load.settled || !compatibilityState.coldPending) return;
  const ctx = getContext();
  if (ctx?.chatMetadata !== load.meta || ctx?.getCurrentChatId?.() !== load.chatId) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([load.promise, new Promise<void>(resolve => { timer = setTimeout(resolve, ms); })]);
  clearTimeout(timer);
}

/** 旧格式备份所在的元数据键:转换前写入,转换成功后保留。 */
export const LEGACY_BACKUP_KEY = 'prism_book_legacy_backup';

/** 已有一份与当前旧记录不同的旧格式备份:不覆盖,等用户导出核对后确认替换。 */
export class LegacyBackupConflictError extends Error {}

function sortedJson(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (isRecord(v)) return Object.fromEntries(Object.keys(v).sort().filter(k => v[k] !== undefined).map(k => [k, sort(v[k])]));
    return v;
  };
  return JSON.stringify(sort(value));
}

/**
 * 用户确认后才转换；备份旧元数据，保持原摘要/ID/状态/未知字段，不请求模型。
 * 上次转换没保存成功留下的备份:与当前旧记录逐项相同时直接重试(不重写备份);不同时拒绝,
 * 用户导出核对后选择替换(replaceBackup)才用当前旧记录覆盖那份备份再转换。
 */
export async function convertLegacyMemory(options: { replaceBackup?: boolean } = {}): Promise<void> {
  const ctx = getContext();
  if (!ctx || !ctx.getCurrentChatId?.()) throw new Error('请先打开聊天');
  if (compatibilityState.converting) throw new Error('转换已在进行');
  checkCompatibility();
  if (compatibilityState.mode !== 'convert') throw new Error('当前旧记忆不能安全自动转换');
  if (typeof ctx.saveChat !== 'function' || typeof ctx.saveMetadata !== 'function') throw new Error('宿主缺少可靠保存接口，未修改数据');
  const meta = ctx.chatMetadata as Record<string, unknown>;
  const sourceChat = ctx.chat;
  const sourceId = ctx.getCurrentChatId();
  const stillHere = () => {
    const current = getContext();
    return current?.chat === sourceChat && current?.chatMetadata === meta && current?.getCurrentChatId?.() === sourceId;
  };
  const requireSameChat = () => { if (!stillHere()) throw new Error('转换期间已切换聊天，停止后续保存；请返回原聊天核对备份。'); };
  const raw = meta[MEMORY_KEY] as Record<string, unknown>;
  const backupKey = LEGACY_BACKUP_KEY;
  const existingBackup = meta[backupKey];
  const reuseBackup = existingBackup !== undefined && sortedJson(existingBackup) === sortedJson(raw);
  if (existingBackup !== undefined && !reuseBackup && !options.replaceBackup) {
    throw new LegacyBackupConflictError('已有一份与当前旧记录不同的旧格式备份（多为上次转换留下的），为避免覆盖没有转换。请先用酒馆的「管理聊天文件」导出聊天核对，确认不再需要那份备份后，在摘要页选择「替换旧备份并转换」。');
  }
  const original = JSON.parse(JSON.stringify(raw));
  const plan: CompatibilityReport['conversion'] = JSON.parse(JSON.stringify(compatibilityState.conversion));
  const operations = plan.map(op => ({ message: ctx.chat[op.floor], extra: ctx.chat[op.floor].extra, leaf: JSON.parse(JSON.stringify(op.leaf)) as LeafExtra }));
  compatibilityState.converting = true;
  try {
    if (!reuseBackup) {
      meta[backupKey] = original;
      // 先将旧格式备份单独落盘，失败则不动任何叶子。
      await ctx.saveMetadata();
      requireSameChat();
    }
    for (const op of operations) op.message.extra = { ...op.extra, bbs_leaf: op.leaf };
    meta[MEMORY_KEY] = { ...raw, version: MEMORY_VERSION, summaries: convertedForest(raw) };
    // 一次完整聊天保存先持久化叶子和备份，然后等待元数据保存；不使用不受等待的防抖迁移。
    await ctx.saveChat();
    requireSameChat();
    await ctx.saveMetadata();
    requireSameChat();
  } catch (error) {
    for (const op of operations) op.message.extra = op.extra;
    meta[MEMORY_KEY] = raw;
    // 备份保留；它与当前旧记录相同，重新载入聊天后可以直接重试。
    throw new Error('转换保存未确认成功，已恢复内存中的原记录并保留备份。可重新载入聊天后在摘要页重试转换；仍失败时先导出聊天核对，不要全部重新摘要。' + String(error));
  } finally {
    compatibilityState.converting = false;
    if (stillHere()) loadMemory();
  }
}

/** 本聊天是否为酒馆的分支或检查点:元数据带 main_chat,消息只复制到分支点,总结却整份复制过来。 */
function isBranchChat(meta: Record<string, unknown> | undefined): boolean {
  return typeof meta?.main_chat === 'string' && !!meta.main_chat.trim();
}

/** 从当前聊天的元数据里删掉兼容检查认定可以清理的残缺总结;返回删掉的条数。不保存、不重载。 */
function pruneRepairableSummaries(): number {
  const ctx = getContext();
  const meta = ctx?.chatMetadata as Record<string, unknown> | undefined;
  const raw = meta?.[MEMORY_KEY];
  const ids = new Set(compatibilityState.repairable);
  if (!meta || !ids.size || compatibilityState.mode !== 'protected' || !isRecord(raw) || !Array.isArray(raw.summaries)) return 0;
  const summaries = raw.summaries.filter(s => !(isRecord(s) && typeof s.id === 'string' && ids.has(s.id)));
  const removed = raw.summaries.length - summaries.length;
  if (removed) meta[MEMORY_KEY] = { ...raw, summaries };
  return removed;
}

/**
 * 清理引用了缺失楼层的残缺总结链(连同其上层),只改本聊天的元数据;逐楼摘要和其余总结保留,之后按设置重新合并。
 * 只在兼容检查认定除缺失引用外结构都正常时执行(版本未知、重复 ID、循环引用、层级倒置不处理)。返回删除的条数。
 */
export async function repairBrokenSummaries(): Promise<number> {
  const ctx = getContext();
  if (!ctx?.getCurrentChatId?.()) throw new Error('请先打开聊天');
  if (compatibilityState.converting) throw new Error('正在本地转换旧记忆，请稍候。');
  checkCompatibility();
  const meta = ctx.chatMetadata as Record<string, unknown>;
  const before = meta[MEMORY_KEY];
  const removed = pruneRepairableSummaries();
  if (!removed) return 0;
  try {
    if (typeof ctx.saveMetadata === 'function') await ctx.saveMetadata();
    else ctx.saveMetadataDebounced?.();
  } catch (error) {
    if (getContext()?.chatMetadata === meta) meta[MEMORY_KEY] = before;
    throw new Error('清理后的记录没有保存成功，已恢复原记录。请稍后重试。' + String(error));
  }
  if (getContext()?.chatMetadata === meta) loadMemory();
  return removed;
}


/**
 * 给页面读的派生元信息(chat 非 reactive,UI 必须经此 reactive 通道):
 *  - hasLeaf:是否有任一有效叶子(无则禁用手动添加)。
 *  - leaves:供 summary 页展示的叶子列表(含陈旧标记)。
 */
export interface LeafView {
  id: string;
  text: string;
  timeStart?: string;
  timeEnd?: string;
  timeLabel?: string; // 旧数据回退
  createdAt: number;
  msgIndex: number;
  active: boolean; // 所在消息已隐藏(is_system)
  stale: boolean; // 正文已变、尚未重摘
  lite?: boolean; // 批量补摘合并生成的简要摘要(只有摘要和时间)
}
export const derivedMeta = reactive<{ hasLeaf: boolean; leaves: LeafView[]; pendingFloors: number[]; latestStoryTime: string; rev: number }>({
  hasLeaf: false,
  leaves: [],
  pendingFloors: [],
  // 故事内最新时间:从正文标签实时读(不依赖是否已摘),供摘要页展示与相对时间参照
  latestStoryTime: '',
  // 递增版本号:每次 recomputeDerived 都 +1。chat 非 reactive,楼内面板等外部视图读它即可
  // 追踪「派生已重算」——无论重算由 ST 事件、主界面摘要、还是楼内编辑触发,都能统一刷新。
  rev: 0,
});

function scalarText(v: unknown): string {
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number' || typeof v === 'boolean') return String(v).trim();
  return '';
}

function optText(v: unknown): string | undefined {
  return scalarText(v) || undefined;
}

/** 重放 chat 得到 state/items/plans,原地写回;并刷新 derivedMeta */
export function recomputeDerived(): void {
  const ctx = getContext();
  if (memoryWriteIssue()) {
    const empty = createEmptyMemory();
    for (const key of ['state', 'protagonist', 'items', 'plans', 'scenes', 'npcs', 'itemLog', 'lifeDetails', 'secrets', 'knowledge', 'vars'] as const) Object.assign(memory, { [key]: empty[key] });
    Object.assign(derivedMeta, { hasLeaf: false, leaves: [], pendingFloors: [], latestStoryTime: '', rev: derivedMeta.rev + 1 });
    return;
  }
  // 欢迎页(未进入任何聊天)getCurrentChatId 为空,但 chat 里可能残留上次的 #0,
  // 不属于任何聊天的楼层不该被判为「未摘要」,故此时视作无 chat。
  const chat = ctx?.getCurrentChatId?.() ? ctx.chat ?? null : null;
  const d = deriveMemory(chat);
  memory.state.time = d.state.time;
  memory.state.location = d.state.location;
  memory.state.locationPath = d.state.locationPath;
  memory.state.sceneFocus = d.state.sceneFocus;
  // 年龄(age+ageTime 锚点对)也在 protagonist 上,漏拷会让 UI/注入永远读不到主角年龄;伤情锚点同理
  for (const key of ['gender', 'age', 'ageTime', 'identity', 'appearance', 'outfit', 'condition', 'conditionTime'] as const) {
    memory.protagonist[key] = d.protagonist[key];
  }
  memory.protagonist.conditionFloor = d.protagonist.conditionFloor;
  memory.items.splice(0, memory.items.length, ...d.items);
  memory.plans.splice(0, memory.plans.length, ...d.plans);
  memory.scenes.splice(0, memory.scenes.length, ...d.scenes);
  memory.npcs.splice(0, memory.npcs.length, ...d.npcs);
  memory.itemLog.splice(0, memory.itemLog.length, ...d.itemLog);
  memory.lifeDetails.splice(0, memory.lifeDetails.length, ...d.lifeDetails);
  memory.secrets.splice(0, memory.secrets.length, ...d.secrets);
  memory.knowledge.splice(0, memory.knowledge.length, ...d.knowledge);
  // vars 是 JSON 对象:清空后按派生结果重填(不换 reactive 引用,保持页面响应式绑定)
  for (const k of Object.keys(memory.vars)) delete memory.vars[k];
  Object.assign(memory.vars, d.vars);

  // derivedMeta:扫 chat 收集叶子(含陈旧)
  const leaves: LeafView[] = [];
  if (chat) {
    for (let i = 0; i < chat.length; i++) {
      const m = chat[i];
      if (m?.extra?.bbs_omit) continue; // 番外楼:不进摘要页叶子列表
      const leaf = getLeaf(m);
      if (!leaf) continue;
      const valid = leafValid(m);
      leaves.push({
        id: leaf.id,
        text: scalarText(leaf.text),
        timeStart: optText(leaf.timeStart),
        timeEnd: optText(leaf.timeEnd),
        timeLabel: optText(leaf.timeLabel),
        createdAt: typeof leaf.createdAt === 'number' ? leaf.createdAt : Date.now(),
        msgIndex: i,
        active: m.is_system === true,
        stale: !valid,
        ...(leaf.lite === true ? { lite: true } : {}),
      });
    }
  }
  derivedMeta.leaves = leaves;
  derivedMeta.hasLeaf = leaves.some(l => !l.stale);
  derivedMeta.latestStoryTime = latestStoryTime(chat) || (chat ? initialStoryTime() : '');
  // 待摘要楼层(AI 楼且无有效叶子),供摘要页「未摘要楼层」列表逐楼补摘
  derivedMeta.pendingFloors = chat ? pendingAiFloors(chat) : [];
  derivedMeta.rev++; // 通知外部视图(楼内面板)派生已刷新
}

/* ============ 落盘:叶子在 chat 文件,森林在 metadata ============ */

let flushTimer: ReturnType<typeof setTimeout> | null = null;

/** 防抖落盘叶子(写进 chat 文件)。合并连续多楼摘要为一次 saveChat。 */
export function scheduleLeafFlush(): void {
  assertMemoryWritable();
  const ctx = getContext();
  if (!ctx?.saveChat) return;
  if (flushTimer) clearTimeout(flushTimer);
  const sourceChat = ctx.chat;
  const sourceLength = sourceChat?.length ?? 0;
  const sourceMetadata = ctx.chatMetadata;
  const sourceId = ctx.getCurrentChatId?.();
  flushTimer = setTimeout(() => {
    flushTimer = null;
    const current = getContext();
    // 宿主保存函数可能读取全局当前聊天，不能让上一聊天的定时器落到新聊天。
    // 酒馆重载当前聊天时先把聊天清空、读回来再填(数组、元数据、聊天 id 都没变):这期间存盘会存成一份空聊天。
    if (current?.chat !== sourceChat || current?.chatMetadata !== sourceMetadata ||
        current?.getCurrentChatId?.() !== sourceId || (sourceLength > 0 && !sourceChat?.length) || memoryWriteIssue()) return;
    void ctx.saveChat();
  }, 1500);
}

/** 立即落盘(切聊天/卸载前调用,避免丢未落盘叶子) */
export function flushLeavesNow(): void {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (memoryWriteIssue()) return;
  const ctx = getContext();
  void ctx?.saveChat?.();
}

/**
 * 把森林(压缩节点)+ **仅 chat 层**变量模板写回 chat_metadata 并持久化。
 * 全局/角色层的模板不在这里(它们存 extension_settings,由 replaceVarsTemplate 落盘)。叶子也不在这里。
 */
export function saveMemory() {
  assertMemoryWritable();
  const ctx = getContext();
  if (!ctx?.chatMetadata) return;
  const snapshot: { version: number; summaries: MemSummary[]; varsTemplate: VarTemplate } = {
    ...((ctx.chatMetadata as Record<string, unknown>)[MEMORY_KEY] as Record<string, unknown> ?? {}),
    version: MEMORY_VERSION,
    summaries: JSON.parse(JSON.stringify(memory.summaries)),
    varsTemplate: JSON.parse(JSON.stringify(memory.varTemplates.chat)),
  };
  (ctx.chatMetadata as Record<string, unknown>)[MEMORY_KEY] = snapshot;
  checkedRaw = snapshot; // 本次受保护写入，避免在编辑事务中途重新判定森林
  ctx.saveMetadataDebounced?.();
}

/* ============ 载入 / 保存 ============ */

function cleanSummaryNode(s: MemSummary, idx: number): MemSummary {
  return {
    ...s, // 沿用旧扩展字段，不能因换品牌静默丢失
    id: s.id,
    text: s.text,
    level: typeof s.level === 'number' ? s.level : 1,
    createdAt: typeof s.createdAt === 'number' ? s.createdAt : Date.now(),
    auto: s.auto !== false,
    timeStart: optText(s.timeStart),
    timeEnd: optText(s.timeEnd),
    timeLabel: optText(s.timeLabel),
    childIds: [...s.childIds],
    imported: s.imported === true ? true : undefined,
    importedFloorStart:
      s.imported === true && Number.isFinite(s.importedFloorStart) && (s.importedFloorStart as number) >= 0
        ? Math.floor(s.importedFloorStart as number)
        : undefined,
    importedFloorEnd:
      s.imported === true && Number.isFinite(s.importedFloorEnd) && (s.importedFloorEnd as number) >= 0
        ? Math.floor(s.importedFloorEnd as number)
        : undefined,
  };
}

function assignForest(target: BaibaiMemory, summaries: MemSummary[], varTemplates: Record<VarTier, VarTemplate>) {
  target.version = MEMORY_VERSION;
  target.summaries = summaries.map(cleanSummaryNode);
  target.varTemplates = varTemplates;
}

/** 读三层变量模板(chat 来自传入的 chatMetadata 原始值;global/char 来自 settings)。 */
function loadVarTemplates(rawChatTemplate: unknown): Record<VarTier, VarTemplate> {
  const key = currentCharKey();
  return {
    global: normalizeTemplate(apiSettings.varsGlobalTemplate),
    char: key ? normalizeTemplate(apiSettings.varsTemplateByChar[key]) : { json: {}, meaning: '', rule: '' },
    chat: normalizeTemplate(rawChatTemplate),
  };
}

/**
 * 从当前聊天载入森林 + 三层变量模板 + 重算派生(必要时迁移)。
 * 酒馆的分支和检查点会整份复制原聊天的总结,消息却只保留到分支点:只因此有总结引用了不存在的楼层、
 * 其余结构都正常时,载入时清理掉这些残缺的总结链(只改这个分支自己的元数据),并提示清理了几条。
 */
export function loadMemory() {
  checkCompatibility();
  const ctx = getContext();
  const meta = ctx?.chatMetadata as Record<string, unknown> | undefined;
  let repaired = 0;
  if (compatibilityState.mode === 'protected' && compatibilityState.repairable.length && isBranchChat(meta) && !compatibilityState.converting) {
    repaired = pruneRepairableSummaries();
    if (repaired) {
      ctx?.saveMetadataDebounced?.();
      checkCompatibility();
    }
  }
  const raw = meta?.[MEMORY_KEY];
  const data = isRecord(raw) ? raw : undefined;
  const templates = loadVarTemplates(data?.varsTemplate);
  // 无法确认的格式留在原始存储里；绝不清理/覆盖成空森林，也不自动迁移。
  assignForest(memory, compatibilityState.mode === 'ready' && Array.isArray(data?.summaries)
    ? data.summaries as MemSummary[] : [], templates);
  recomputeDerived();
  if (repaired) {
    toast(`这个分支（或检查点）复制了原聊天的全部总结，其中 ${repaired} 条总结包含分支点之后的楼层，已从本分支删除；逐楼摘要保留，之后会按设置重新合并。原聊天不受影响。`, 'info');
  }
}

/**
 * 替换某一层的变量模板(供变量页编辑器保存):写回对应存储 → 更新内存 → 重算派生。
 *  - global → apiSettings.varsGlobalTemplate(跨设备同步);
 *  - char → apiSettings.varsTemplateByChar[avatar](无当前角色则忽略,UI 已禁用);
 *  - chat → chatMetadata(经 saveMemory)。
 * 模板变化只改「初始状态」,历史命令照旧重放(所以改初始值会影响整条聊天的当前值)。
 * 注:注入刷新由调用方(页面)负责 refreshInjection —— store 不引 inject 避免循环依赖。
 */
export function replaceVarsTemplate(tier: VarTier, tpl: VarTemplate): void {
  assertMemoryWritable();
  const norm = normalizeTemplate(tpl);
  memory.varTemplates[tier] = norm;
  if (tier === 'global') {
    apiSettings.varsGlobalTemplate = norm;
  } else if (tier === 'char') {
    const key = currentCharKey();
    if (key) {
      if (Object.keys(norm.json).length || norm.meaning.trim() || norm.rule.trim()) apiSettings.varsTemplateByChar[key] = norm;
      else delete apiSettings.varsTemplateByChar[key]; // 清空则移除键,不留空壳
    }
  } else {
    saveMemory(); // chat 层写 chatMetadata
  }
  recomputeDerived();
}

/** 监听聊天切换:切走前 flush 未落盘叶子,切来后重载 */
export function bindChatLifecycle() {
  const ctx = getContext();
  if (!ctx?.eventSource || !ctx?.eventTypes) return;
  ctx.eventSource.on(ctx.eventTypes.CHAT_CHANGED, () => {
    flushLeavesNow();
    loadMemory();
    relocateStaleManualOps();
  });
  // 首次载入
  loadMemory();
  relocateStaleManualOps();
}

/** 载入后:插件没在运行时发生的翻页或重抽,会把手动修改留在失效的摘要上,移到之前最近一条有效摘要。 */
function relocateStaleManualOps(): void {
  const chat = getContext()?.chat;
  if (chat && relocateManualOps(chat)) { recomputeDerived(); scheduleLeafFlush(); }
}
