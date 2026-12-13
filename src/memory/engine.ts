import { taskContextPrompt } from '@/memory/taskContext';
import type { ChatMsg, ResponseObserver } from '@/api/client';
import { hostGenerating, MAIN_API_TOKENS_SETTING, mainApiAvailable, requestCompletion, requestViaMainApi } from '@/api/client';
import { ApiError, apiFailure, containsCompleteJson, describeFailure, isRetryable, looksLikeUnfinishedJson, partialReply, withContext } from '@/api/errors';
import { apiSettings, engineActiveHere, getChannelForTask, normalizeBatchFullRecent, normalizeBatchMaxFloors, normalizeSummaryDelay, SUMMARY_DELAY_KEY } from '@/api/settings';
import type { TaskType } from '@/api/settings';
import type { STMessage, WorldInfoEntry } from '@/st/context';
import { getContext, getCheckWorldInfo, getEjsTemplate, mainApiModelName, setMessageText } from '@/st/context';
import { ReplyEndTracker } from '@/st/replyEnd';
import { toast } from '@/st/toast';
import { addSummary, classifyNpcPresence, deriveAfterDelta, deriveMemory, finalizeDelta, fmtVarOpsInline, getLeaf, invalidateSummaryAncestors, itemChangesOf, leafValid, makeLeafId, pruneBrokenComps, relocateManualOps, syncItemLogFromMessage } from './apply';
import { extractJsonObject } from './json';
import { uncoveredInputs, unrelatedToInputs } from './summaryCoverage';
import { applyFixes, buildSelfCheckPrompt, parseSelfCheckReply } from './summarySelfCheck';
import { implausibleSummary } from './summarySanity';
import { npcMentioned } from './npcLabel';
import { planAutoEnrichment, readEnrichRecord, runAutoEnrichment, writeEnrichRecords, type EnrichRecordUpdate } from './npcEnrich';
import { parseSummaryResponse, SummaryResponseError, describeDropped, type DroppedEvidence } from './summaryResponse';
import { rememberSummaryDiagnostic, resetSummaryDiagnostics, startSummaryDiagnostic } from './summaryDiagnostic';
import { selectKnowledgeForSummary } from './knowledge';
import { clearInjection, refreshInjection, renderHistoryNodes, selectHistoryNodesBefore } from './inject';
import { batchSummaryChecklist, buildBatchSummaryPrompt, buildCharCardSystem, buildPersonaSystem, buildResummaryPrompt, buildSummaryPrompt, buildSummaryThinking, sendsContentBoundary, summaryMaxChars, usesBuiltinSummary, buildWorldInfoSystem, fmtItemLogInline, RESUMMARY_THINKING_PREFILL, selectRecentResolvedPlans } from './prompts';
import { clampToTimeTags, cleanBody, explicitOpeningTime, hasStoryBody, INITIAL_TIME_ORIGIN_KEY, initialStoryTime, isBeingRegenerated, latestStoryTime, markRegenerating, parseTimeRange, storyTimeValue, syncTimeTagRegex, withoutRegeneratingTail, writeItemLogTag, writeVarLogTag } from './timeTag';
import { renderSourceHints, type SourceExcerpt } from './sourceHints';
import { memory, memoryWriteIssue, checkCompatibility, onColdPagesLoaded, recomputeDerived, scheduleLeafFlush } from './store';
import { legacyLeafIssue } from './compatibility';
import { renumberPagesAfterDelete, writeCurrentLeaf } from './swipePages';
import type { LeafConflict, LeafExtra, MemKnowledge, MemSummary, NpcEnrichment, StoredDelta, SummaryDelta } from './types';
import { scheduleVectorIndex } from './vector';
import { invalidateRecallCache } from './vector/cache';
import { clearRecallInjection, dropRecallInjection } from './vector/recall';
import { clearRecallDebug } from './vector/debug';
import { reactive, watch } from 'vue';
import { ensureOpeningStoryTime } from './initialTime';

function llmString(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function llmScalar(v: unknown): string {
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number' || typeof v === 'boolean') return String(v).trim();
  return '';
}

function llmOptionalScalar(v: unknown): string | undefined {
  return llmScalar(v) || undefined;
}

/** 引擎运行状态(供 UI 显示) */
export const engineState = reactive({
  running: false,
  lastError: '' as string,
  /** 与 lastError 对应的分行说明;只在 message 与 lastError 一致时展示,避免显示过期细节。 */
  lastFailure: null as null | { message: string; title: string; hint: string; detail: string },
  lastRunAt: 0,
});

/** 记录失败:lastError 保留完整一句话(供提示气泡等),lastFailure 供摘要页分行展示,摘要请求的诊断跟着换。 */
function recordFailure(error: unknown): void {
  if (error instanceof ApiError && error.title) {
    const view = describeFailure(error);
    engineState.lastError = view.message;
    engineState.lastFailure = { message: view.message, title: view.title, hint: view.hint, detail: view.detail };
  } else {
    engineState.lastError = error instanceof Error ? error.message : String(error);
    engineState.lastFailure = null;
  }
  rememberSummaryDiagnostic(error, engineState.lastError);
}

/**
 * 单楼摘要状态(自动摘要/补摘/重摘共用;模块级单例,供 UI 跨「关窗重开」恢复对应楼层的转圈)。
 * chatId 用于隔离聊天:切到别的聊天时不把相同楼层号误显示为正在补摘。
 */
export const floorBackfillState = reactive({
  running: false,
  floor: null as number | null,
  chatId: '',
});
let floorBackfillOwnerRunId: number | null = null;

// 只用于摘要页分组。按消息对象和当前分页记住失败，不把失败写入聊天或设置，切页时不串到新回复。
const failedSummaryPages = reactive(new WeakMap<STMessage, Set<number>>());
export function summaryFailedOnPage(message: STMessage): boolean {
  return failedSummaryPages.get(message)?.has(message.swipe_id ?? 0) ?? false;
}
function markSummaryFailed(message: STMessage | undefined): void {
  if (!message || leafValid(message)) return;
  const pages = failedSummaryPages.get(message);
  const page = message.swipe_id ?? 0;
  if (pages) pages.add(page);
  else failedSummaryPages.set(message, new Set([page]));
}
function clearSummaryFailure(message: STMessage): void {
  const pages = failedSummaryPages.get(message);
  if (!pages) return;
  pages.delete(message.swipe_id ?? 0);
  if (!pages.size) failedSummaryPages.delete(message);
}
/** 删页事件里宿主可能已经切到新页，按明确的被删页码移动标记。 */
function shiftSummaryFailures(message: STMessage, deleted: number): void {
  const pages = failedSummaryPages.get(message);
  if (!pages) return;
  const remaining = new Set<number>();
  for (const page of pages) if (page !== deleted) remaining.add(page > deleted ? page - 1 : page);
  if (remaining.size) failedSummaryPages.set(message, remaining);
  else failedSummaryPages.delete(message);
}

/**
 * 批量补摘运行状态(模块级单例,供 UI 跨「关窗重开」恢复进度/取消按钮)。
 * 放这里而非组件本地 ref:棱镜宝书窗口关闭会销毁组件、丢失本地 ref,但 batchBackfill 在本模块继续跑——
 * 关窗 ≠ 取消。重开后组件读这个单例即可恢复「补摘中 X/Y + 取消」的显示。
 */
export const batchState = reactive({
  running: false,
  done: 0,
  total: 0,
  cancelRequested: false, // 用户已点取消、等楼层边界生效
  /** 补摘(只补没有摘要的楼)还是全部重新摘要(所有楼重摘),界面据此换说法 */
  mode: 'backfill' as 'backfill' | 'rebuild',
  /** 全部重新摘要中断后继续时,这次开始之前已经完成的楼层数;界面显示总进度时加上它 */
  priorDone: 0,
  /** 本次是否把较早楼层合并请求(只写摘要和时间);界面据此显示阶段,耗时按「每次请求」说 */
  lite: false,
  /** 当前阶段:较早楼层合并摘要(lite)或逐层完整摘要(full);未开始为空 */
  stage: '' as '' | 'lite' | 'full',
  /** 请求步数与已完成步数(一次合并请求算一步);剩余时间按它估算,done/total 仍按楼层数 */
  steps: 0,
  stepsDone: 0,
  /** 开始时间与最近一楼完成的时间(毫秒),界面按已完成楼层的平均耗时估算剩余时间 */
  startedAt: 0,
  lastDoneAt: 0,
});

/** 请求取消正在进行的批量补摘(楼层边界生效,不打断进行中的请求)。 */
export function cancelBatchBackfill(): void {
  if (batchState.running) batchState.cancelRequested = true;
}

let busy = false;
// 当前在飞的摘要完成信号:拦截器可 await 它(成功/失败都 resolve,永不 reject,故不会卡死生成)。
// 无在飞摘要时为 null。在 runSummary 头尾维护。
let currentRun: Promise<void> | null = null;
let summaryRunSeq = 0;
export function currentSummaryPromise(): Promise<void> | null {
  return currentRun;
}

/** 把消息渲染成给摘要模型的文本(cleanBody:裁正文段 + 整块删噪声标签 + 时间标签转文本) */
function renderMessages(chat: STMessage[], indices: number[], name1: string, name2: string): string {
  const { content, sources } = renderMessageParts(chat, indices, name1, name2);
  return content + renderSourceHints(sources);
}

/** renderMessages 的正文与段落编号;合并摘要把多层正文拼在一起后,再统一附一次易漏原文提醒。 */
function renderMessageParts(chat: STMessage[], indices: number[], name1: string, name2: string): { content: string; sources: SourceExcerpt[] } {
  const sources: SourceExcerpt[] = [];
  const content = indices
    .map(i => {
      const m = chat[i];
      if (!m) return '';
      // 双标:既标发言方(用户/角色),又带人名 —— 摘要正文用人名,群聊也能区分谁说的
      const tag = m.is_user ? '用户' : '角色';
      const who = m.is_user ? name1 || 'User' : m.name || name2 || 'Char';
      // cleanBody:裁剪到 <bbs_start>…</bbs_end>(剔除状态栏等正文外格式)+ 整块删噪声标签
      //（思维链/注释/物品旁注/自定义标签)+ 时间标签转可读文本。不再裸删标签。
      // 只为请求材料编号;使用聊天消息序号,同一正文在单楼与批量中保持相同来源标记。
      const body = cleanBody(m.mes).split(/\r?\n/)
        .filter(line => line.trim())
        .map((line, p) => {
          const excerpt = { source: `[M${i + 1}-P${p + 1}]`, text: line };
          sources.push(excerpt);
          return `${excerpt.source} ${excerpt.text}`;
        })
        .join('\n');
      return `【${tag}·${who}】\n${body}`;
    })
    .filter(Boolean)
    .join('\n\n');
  return { content, sources };
}

/** 把去空后的分段去重、join。世界书激活各来源统一收口于此(与旧行为一致)。 */
function joinWorldInfoChunks(chunks: string[]): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const c of chunks) {
    const t = c?.trim();
    if (t && !seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  }
  return out.join('\n\n').trim();
}

/**
 * 判断某条条目是否应被排除:① 整本排除(world 命中名单);② 条目名(comment)命中任一规则。
 * 规则按正则编译、**大小写不敏感**(填 mvu 命中 [MVU]);普通名字天然=包含匹配。
 * 编译失败降级为字面子串包含(大小写不敏感)——用户填了带元字符的普通名字(如「(临时)」)
 * 也不会误伤,只是退化成子串比对。
 */
function isWorldInfoEntryExcluded(entry: WorldInfoEntry): boolean {
  const world = entry.world?.trim();
  if (world && apiSettings.excludedWorldNames.includes(world)) return true;
  const comment = entry.comment?.trim();
  if (!comment) return false;
  for (const raw of apiSettings.excludedWorldInfoPatterns) {
    const pat = raw.trim();
    if (!pat) continue;
    let hit = false;
    try {
      hit = new RegExp(pat, 'i').test(comment);
    } catch {
      hit = comment.toLowerCase().includes(pat.toLowerCase()); // 非法正则 → 退化为字面子串包含
    }
    if (hit) return true;
  }
  return false;
}

/**
 * 本轮待摘文本的扫描数组(各楼正文清洗后,带人名前缀帮助关键词命中角色名)。
 * checkWorldInfo / getWorldInfoPrompt 共用。
 */
function buildScanText(chat: STMessage[], targets: number[], name1: string, name2: string): string[] {
  return targets
    .map(i => {
      const m = chat[i];
      if (!m) return '';
      const who = m.is_user ? name1 || 'User' : m.name || name2 || 'Char';
      return `${who}: ${clampToTimeTags(m.mes)}`;
    })
    .filter(Boolean);
}

// ST 内部:WI 实际预算 = world_info_budget(默认25%) × maxContext,超出即截断条目(蓝灯也不例外)。
// 摘要场景要「激活的一条都不漏」,故传一个极大的 maxContext,让预算大到不可能溢出。
// (若用户设了 world_info_budget_cap 上限,仍会被它封顶——那是用户显式的硬上限,尊重之。)
const HUGE_WI_CONTEXT = 1_000_000_000;

/**
 * 渲染世界书条目内容,让副 API 拿到「执行后」的成品而非原文:
 *   ① substituteParams 展开 {{宏}}(含 JS-Slash-Runner 经 MacrosParser 注册的自定义宏);
 *   ② 若装了 ST-Prompt-Template(提示词模板)且文本含 <% %>,调其执行器跑 EJS
 *      (如「按好感度切换人设」的条件条目)。
 * 复刻其官方 evaluateWIEntities 的顺序(先宏后 EJS)。开关 renderWorldInfoTemplates 关闭时整体跳过。
 *
 * 变量时点(floor):作为**截止楼层**传给 prepareContext 的第二参(导出接口签名是
 * (context, end),end 即 msg_id)。这样 EJS 里 getvar 读到的是**那一楼的楼层级变量快照**
 * (MVU 等按 message 级存储的框架天然对得上),而非当前最新——总结旧楼时才用当时的好感度等。
 *   - floor 省略(降级路径拿不到楼层)→ prepareContext 默认取最新楼。
 *   - 该楼变量若只在聊天级(单一最新)而无楼层快照 → 仍是最新值(优雅降级,不比原来差)。
 *
 * ⚠️ 含写变量(setvar 等)的 EJS 每次摘要会额外执行、污染状态,故给了开关让用户可关。
 * 单条失败不影响整体:退回该条上一步的文本(已展宏 / 原文),并打日志。
 */
async function renderWorldInfoContent(content: string, entry?: WorldInfoEntry, floor?: number): Promise<string> {
  if (!apiSettings.renderWorldInfoTemplates) return content;
  const ctx = getContext();
  // ① 展宏(substituteParams 不存在时保持原文)
  let text = typeof ctx?.substituteParams === 'function' ? ctx.substituteParams(content) : content;
  // ② 无 EJS 标签则无需调模板插件(省去 prepareContext/sandbox 开销)
  if (!text.includes('<%')) return text;
  const ejs = getEjsTemplate();
  if (!ejs) return text; // 未装 ST-Prompt-Template:只做了展宏
  try {
    // 第二参 end=floor:让 getvar 以「截止该楼」的变量快照求值;undefined 时接口默认取最新楼
    const env = await ejs.prepareContext({ world_info: entry }, floor);
    const out = await ejs.evalTemplate(text, env);
    if (typeof out === 'string') text = out;
  } catch (e) {
    console.log('[棱镜宝书] 世界书 EJS 渲染失败(退回未执行文本):', e);
  }
  return text;
}

/**
 * 降级路径:走 ST 暴露的 getWorldInfoPrompt(只拿拼好的字符串,**无法按名字过滤**)。
 * 仅当 checkWorldInfo 取不到时使用——此时排除设置不生效,但至少摘要照常带世界书,不崩。
 * 蓝灯/相关条目可能落在 before、after、depth(@深度)、作者注 任一位置,全部提取。
 */
async function fetchWorldInfoViaPrompt(scanText: string[], refFloor?: number): Promise<string> {
  const fn = getContext()?.getWorldInfoPrompt;
  if (typeof fn !== 'function') return '';
  const res = await fn(scanText, HUGE_WI_CONTEXT, true);
  if (!res) return '';
  const chunks: string[] = [];
  if (typeof res.worldInfoBefore === 'string') chunks.push(res.worldInfoBefore);
  if (typeof res.worldInfoAfter === 'string') chunks.push(res.worldInfoAfter);
  for (const d of res.worldInfoDepth ?? []) {
    for (const e of d?.entries ?? []) if (typeof e === 'string') chunks.push(e);
  }
  for (const e of res.anBefore ?? []) if (typeof e === 'string') chunks.push(e);
  for (const e of res.anAfter ?? []) if (typeof e === 'string') chunks.push(e);
  // 逐块渲染(展宏 + EJS);此路径拿不到条目对象,EJS 仅带当前状态上下文(无 world_info),但仍按 refFloor 取变量
  const rendered = await Promise.all(chunks.map(c => renderWorldInfoContent(c, undefined, refFloor)));
  return joinWorldInfoChunks(rendered);
}

// 世界书条目插入位置枚举(对齐 ST world_info_position;未知值归入「其他」排最后,不丢条目)
const WI_POSITION_BEFORE = 0;
const WI_POSITION_AT_DEPTH = 4;

// 桶序:复刻 ST 主提示词中各类条目出现的先后(openai.js populateChatCompletion 的加入顺序):
// worldInfoBefore(0 角色前) → worldInfoAfter(1 角色后) → 作者注前(2) → 作者注后(3) → @深度(4) → EM上(5) → EM下(6)
// 出口(outlet,7)由 PromptManager 模板位置决定,无固定先后,归入「其他」排末尾。
const WI_BUCKET_ORDER: Record<number, number> = {
  0: 0, // before 角色前
  1: 1, // after 角色后
  2: 2, // ANTop 作者注前
  3: 3, // ANBottom 作者注后
  4: 4, // atDepth @深度
  5: 5, // EMTop EM 上锚
  6: 6, // EMBottom EM 下锚
  7: 99, // outlet 出口:无固定位置,统一归入其他
};

/** ST 新建条目的默认 Order(world-info.js newWorldInfoEntryDefinition.order.default) */
const WI_DEFAULT_ORDER = 100;

/** ST 新建条目的默认深度(newWorldInfoEntryDefinition.depth.default = DEFAULT_DEPTH) */
const WI_DEFAULT_DEPTH = 4;

/**
 * 把激活条目排成 ST 主提示词同款顺序(桶内 order 升序 + 桶间按出现先后):
 * ST 内部(world-info.js 末段)是「按 order 降序遍历 + unshift 头插」→ 等效同位置内 order 升序;
 * 我们拿到的 allActivatedEntries 是扫描命中顺序(Set/Map 插入序),不含这一步,故在此复刻。
 * 桶间顺序按它们进入主提示词的先后(角色前 → 角色后 → 作者注前/后 → @深度 → EM);
 * @深度桶内再按 depth 降序(深度大的在提示词里更早出现)后按 order 升序。
 * position/order/depth 缺失时用 ST 默认值(0/100/4)兑底;未知 position 归入「其他」排末尾。
 */
function sortWorldInfoEntriesLikeST(entries: WorldInfoEntry[]): WorldInfoEntry[] {
  return [...entries].sort((a, b) => {
    const pa = WI_BUCKET_ORDER[Number(a.position ?? WI_POSITION_BEFORE)] ?? 99;
    const pb = WI_BUCKET_ORDER[Number(b.position ?? WI_POSITION_BEFORE)] ?? 99;
    if (pa !== pb) return pa - pb;
    // 同为 @深度:深度大的先出现(提示词里离对话更远)
    if (pa === WI_BUCKET_ORDER[WI_POSITION_AT_DEPTH]) {
      const da = Number(a.depth ?? WI_DEFAULT_DEPTH);
      const db = Number(b.depth ?? WI_DEFAULT_DEPTH);
      if (da !== db) return db - da;
    }
    // 桶内:order 升序(ST 的降序遍历+头插等效结果);非数字/缺失按默认 100
    const oa = Number.isFinite(a.order as number) ? Number(a.order) : WI_DEFAULT_ORDER;
    const ob = Number.isFinite(b.order as number) ? Number(b.order) : WI_DEFAULT_ORDER;
    return oa - ob;
  });
}

/**
 * 按本轮待摘文本激活世界书条目(关键词触发 + constant 蓝灯),过滤后返回设定文本。
 * 优先走 checkWorldInfo:它返回**条目对象**(带 world/comment),据此按「整本排除」+「条目名规则」
 * 过滤掉不需要的条目(如全局挂载的附加知识书)。激活逻辑(扫描深度/递归/预算)全在其内部,不碰。
 * checkWorldInfo 取不到(旧版/路径变动)→ 降级到 getWorldInfoPrompt(不过滤,但摘要照常带书,不崩)。
 * 无激活条目 / 角色卡无世界书 / 出错 → 返回空串(不影响摘要正常运行)。
 */
export async function fetchWorldInfo(chat: STMessage[], targets: number[], name1: string, name2: string): Promise<string> {
  const scanText = buildScanText(chat, targets, name1, name2);
  if (!scanText.length) return '';
  // 变量时点代表楼:取本批**最后一个 target 楼**(= 这段剧情结束时的状态,与「总结这段发生了什么」最匹配)。
  // targets 为升序 chat 索引;空则 undefined(降级取最新)。EJS 里 getvar 据此读该楼的历史变量快照。
  const refFloor = targets.length ? targets[targets.length - 1] : undefined;
  try {
    const check = await getCheckWorldInfo();
    if (!check) return await fetchWorldInfoViaPrompt(scanText, refFloor); // 降级:拿不到条目对象,无从过滤

    const res = await check(scanText, HUGE_WI_CONTEXT, true);
    const activated = res?.allActivatedEntries;
    if (!activated) return '';
    // allActivatedEntries 可能是 Set<entry> 或 Map<key,entry>,统一取 values;
    // 再排成 ST 主提示词同款顺序(扫描命中序不含排序,见 sortWorldInfoEntriesLikeST)
    const entries = sortWorldInfoEntriesLikeST(
      activated instanceof Map ? [...activated.values()] : [...activated],
    );
    // 逐条渲染(展宏 + 执行 EJS),让「按好感度切换人设」等动态条目拿到成品而非原文;变量按 refFloor 取历史值
    const chunks = await Promise.all(
      entries
        .filter(e => e && !isWorldInfoEntryExcluded(e))
        .map(e => renderWorldInfoContent(typeof e.content === 'string' ? e.content : '', e, refFloor)),
    );
    return joinWorldInfoChunks(chunks);
  } catch (e) {
    console.log('[棱镜宝书] 世界书激活失败(降级为不带设定):', e);
    return '';
  }
}

/**
 * 取当前角色卡的人设字段(description / personality / scenario)。
 * 有些卡把人设写在角色描述而非世界书里,摘要也需据此理解角色言行。
 *   - 三个字段都尝试,空的自动跳过(现代卡常只填 description);
 *   - 字段里可能含 {{char}}/{{user}} 宏,用 substituteParams 展开;
 *   - 群聊(characterId 为空)暂不带——多成员合并逻辑复杂,后续再做。
 * 取不到角色 / 全空 → 返回空串(降级,不影响摘要)。
 */
function fetchCharCard(): string {
  const ctx = getContext();
  if (!ctx || ctx.groupId) return ''; // 群聊暂不带
  const idx = ctx.characterId;
  if (idx === undefined || idx === null || idx === '') return '';
  const ch = ctx.characters?.[Number(idx)] as Record<string, unknown> | undefined;
  if (!ch) return '';
  const sub = typeof ctx.substituteParams === 'function' ? ctx.substituteParams : (s: string) => s;
  const fields: Array<[string, string]> = [
    ['描述', String(ch.description ?? '')],
    ['性格', String(ch.personality ?? '')],
    ['情景', String(ch.scenario ?? '')],
  ];
  const parts: string[] = [];
  for (const [label, raw] of fields) {
    const t = sub(raw).trim();
    if (t) parts.push(`【${label}】\n${t}`);
  }
  return parts.join('\n\n').trim();
}

/**
 * 取当前用户人设(persona / 用户设定)。
 * 走 ST 稳定宏 {{persona}}(= power_user.persona_description),substituteParams 展开即得;
 * 不去翻 power_user 全局,保持「只通过 context 接触宿主」。
 * 用途:摘要副API原本只知道角色卡({{char}} 一方),不知道主角({{user}})是谁,
 * 写 summary、判断「NPC 与 user 的互动」时缺一块。带上 persona 补齐这一侧。
 * 群聊同样适用(persona 独立于角色,不按 groupId 早退);未设置 persona / 取不到 → 空串(降级)。
 */
function fetchUserPersona(): string {
  const ctx = getContext();
  if (!ctx || typeof ctx.substituteParams !== 'function') return '';
  return ctx.substituteParams('{{persona}}').trim();
}

// 提示楼正文里的固定句,既给用户看,也用作旧数据兼容识别与末楼去重哨兵。
const BACKLOG_NOTICE_SENTINEL = '本次生成已拦截';

/** 是否棱镜宝书自己插入的积压提示楼。正文识别只用于兼容升级前尚未带专用标记的旧提示楼。 */
function isBacklogNotice(m: STMessage | undefined): boolean {
  if (!m || m.is_user) return false;
  if (m.extra?.bbs_internal_notice === 'backlog') return true;
  return m.name === '棱镜宝书' && typeof m.mes === 'string' && m.mes.includes(BACKLOG_NOTICE_SENTINEL);
}

/**
 * 把积压提示楼标成内部楼层:
 *  - bbs_internal_notice:明确身份,避免靠正文长期判断;
 *  - bbs_omit:复用现有「彻底不参与记忆」通道,确保即便旧提示楼曾被误摘,其叶子也不再重放/注入。
 * 返回是否改动过 chat,调用方据此重算与落盘。
 */
function normalizeBacklogNotices(chat: STMessage[]): boolean {
  if (memoryWriteIssue()) return false;
  let changed = false;
  for (const m of chat) {
    if (!isBacklogNotice(m)) continue;
    if (m.extra?.bbs_internal_notice === 'backlog' && m.extra?.bbs_omit === true) continue;
    m.extra = { ...(m.extra ?? {}), bbs_internal_notice: 'backlog', bbs_omit: true };
    changed = true;
  }
  if (changed) {
    recomputeDerived();
    scheduleLeafFlush();
  }
  return changed;
}

/**
 * 是否「可追踪的 AI 楼层」。与「是否对主 LLM 可见」解耦——隐藏与否都要算,只要它是真实的 AI 回复。
 *
 * 关键区分:`is_system=true` 有两种来源,不能一概排除:
 *   ① 被隐藏的真实 AI 回复(我们 /hide 的 → 带 extra.bbs_hidden;或用户/别的扩展 /hide 的 → 无标记)
 *      —— 这些是角色的真实发言,**必须算 AI 楼**,否则隐藏过的楼就漏摘(用户实测痛点)。
 *   ② ST 原生系统楼(/sys、/comment、叙事注入等)—— 这些带 extra.type,**不算**。
 * 据此:非用户、有正文、且不是「带 type 的原生系统楼」即为 AI 楼。普通可见回复 is_system=false 自然命中。
 */
export function isAiFloor(m: STMessage | undefined): boolean {
  // 番外楼(bbs_omit):对引擎彻底不存在——不摘、不总结、不重放、不注入、不隐藏计数。
  // 放在最前面短路,凌驾于所有其它判定(含 bbs_hidden)。
  if (m?.extra?.bbs_omit) return false;
  return isRealAiReply(m);
}

/**
 * 是否「真实的 AI 回复楼」——只看消息本身的物理性质,**不看番外标记**。
 * 与 isAiFloor 的区别:番外楼仍是真实 AI 回复(isRealAiReply=true),只是被引擎排除(isAiFloor=false)。
 * 楼内锚点要挂在所有真实 AI 回复上(含已标番外者,否则无从取消番外),故用它而非 isAiFloor。
 */
export function isRealAiReply(m: STMessage | undefined): boolean {
  if (!m || m.is_user) return false;
  if (typeof m.mes !== 'string' || !m.mes.trim()) return false;
  if (isBacklogNotice(m)) return false; // 插件内部提示楼不是剧情正文,不挂楼内面板、不参与记忆
  if (m.extra?.bbs_hidden) return true; // 被我们隐藏的旧 AI 楼
  // ST 原生系统楼带 extra.type(narrator/sys 等);真实回复(可见或被 /hide)无 type。
  if (m.is_system && m.extra?.type) return false;
  return true;
}

/**
 * 求「保留窗口」的起点索引:从这条消息起(含)都发全文,之前的可摘要/隐藏。
 * 对齐 Horae 的 _resolveAutoSummaryKeepStart——keepRecent 现在数的是 **AI 消息条数**。
 *   - 无 AI 楼 → 0(不隐藏)
 *   - keep<=0 → chat.length(全部可摘要)
 *   - AI 楼数 <= keep → 0(全保留)
 *   - 否则 → 倒数第 keep 个 AI 楼的索引
 */
export function resolveKeepStart(chat: STMessage[]): number {
  const keep = Math.max(0, apiSettings.keepRecent);
  const aiIdx: number[] = [];
  for (let i = 0; i < chat.length; i++) {
    if (isAiFloor(chat[i])) aiIdx.push(i);
  }
  if (aiIdx.length === 0) return 0;
  if (keep <= 0) return chat.length;
  if (aiIdx.length <= keep) return 0;
  return aiIdx[aiIdx.length - keep];
}

/** 当前森林里的导入历史覆盖范围。节点即使已被更高层总结收纳,其接管范围仍然有效。 */
function importedHistoryRanges(): Array<[number, number]> {
  return memory.summaries
    .filter(s => s.imported && Number.isFinite(s.importedFloorEnd))
    .map(s => {
      const start = Math.max(0, Math.floor(s.importedFloorStart ?? 0));
      const end = Math.max(start, Math.floor(s.importedFloorEnd ?? start));
      return [start, end] as [number, number];
    });
}

function floorInImportedRanges(floor: number, ranges: Array<[number, number]>): boolean {
  return ranges.some(([start, end]) => floor >= start && floor <= end);
}

function importedHistoryCovers(floor: number): boolean {
  return floorInImportedRanges(floor, importedHistoryRanges());
}

/** 这一楼是否已由导入的旧总结覆盖(覆盖范围内的楼层不单独摘要,楼层面板据此不提供生成按钮)。 */
export function floorCoveredByImport(floor: number): boolean {
  return importedHistoryCovers(floor);
}

/**
 * 找出"待摘要"的 AI 楼层:AI 楼且没有有效叶子(无叶 / 陈旧)。由旧到新。
 * 新消息、regenerate 新 swipe 因 leafValid=false 自然落入。编辑正文不使摘要失效,需手动重新摘要。
 * 旧摘要未记录分页、当前又不在第一页的楼(无法确定归属)不算待摘要,只冻结该楼。
 */
export function pendingAiFloors(chat: STMessage[]): number[] {
  if (getContext()?.chat === chat && memoryWriteIssue()) return [];
  const out: number[] = [];
  const imported = importedHistoryRanges();
  for (let i = 0; i < chat.length; i++) {
    if (floorInImportedRanges(i, imported)) continue;
    if (legacyLeafIssue(chat[i]?.extra?.bbs_leaf, chat[i])) continue; // 旧记录异常不是未摘要
    if (isAiFloor(chat[i]) && !leafValid(chat[i])) out.push(i);
  }
  return out;
}

/**
 * 延后摘要(设置「延后摘要」,默认 0):自动摘要每次要写的那条回复往前挪几条。
 * 0 时与以前相同:发消息时写上一条回复的,只有最后一条 AI 楼可以没有摘要。
 * n 时往前挪 n 条:发消息时写往前数第 n+1 条回复的,最后 n+1 条 AI 楼可以没有摘要,更早的仍必须有。
 * 每条回复仍各写一条摘要,只是晚写;手动补摘、批量补摘不受它影响。
 */
function summaryDelay(): number {
  return normalizeSummaryDelay(apiSettings.summaryDelayFloors);
}

/** 这个聊天按几条「延后摘要」运行过(聊天元数据里的记录,见 SUMMARY_DELAY_KEY);没有记录为 0。 */
function savedSummaryDelay(meta: Record<string, unknown> | undefined): number {
  return normalizeSummaryDelay(meta?.[SUMMARY_DELAY_KEY]);
}

function writeSummaryDelay(delay: number): void {
  const ctx = getContext();
  const meta = ctx?.chatMetadata as Record<string, unknown> | undefined;
  if (!ctx || !meta) return;
  if (delay) meta[SUMMARY_DELAY_KEY] = delay;
  else delete meta[SUMMARY_DELAY_KEY];
  ctx.saveMetadataDebounced?.();
}

/**
 * 「洞」楼层:违反核心不变式「除最后一条 AI 外,其余 AI 楼都必须有有效摘要」的待摘 AI 楼。
 * = 末尾 AI 楼之前的所有待摘 AI 楼。末尾那条豁免——它刚定稿、本就还没摘,属正常待摘而非洞。
 * 开了「延后摘要」时,末尾豁免的是最后 n+1 条 AI 楼(n 为延后的条数),洞从它们之前算起。
 *
 * 这是生成拦截的判据(见 handleGenerationIntercept)。注意:**不看保留窗口(keepRecent)**——
 * 窗口内的中间洞(如某楼摘要失败、或手动删了某楼摘要)同样破坏不变式,必须拦,
 * 否则后发的楼会在「前面缺摘」时照常生成,导致状态/计划注入错位(D2 注入位置假设了此不变式)。
 */
export function holesExceptLast(chat: STMessage[]): number[] {
  let exempt = summaryDelay() + 1;
  let boundary = -1;
  for (let i = chat.length - 1; i >= 0 && exempt > 0; i--) {
    if (!isAiFloor(chat[i])) continue;
    boundary = i;
    exempt--;
  }
  if (boundary < 0) return [];
  return pendingAiFloors(chat).filter(i => i < boundary);
}

/**
 * regenerate/swipe 只有在聊天末尾实际是 AI 楼时才代表“正在改写末楼”。
 * 若末尾是用户楼(例如失败后恢复生成),前一条 AI 已稳定,不能因为 type 字符串而跳过。
 */
function shouldSkipLastAiForGeneration(chat: STMessage[], type: string | undefined): boolean {
  if (type !== 'regenerate' && type !== 'swipe') return false;
  for (let i = chat.length - 1; i >= 0; i--) {
    const message = chat[i];
    if (!message || message.extra?.bbs_omit) continue;
    return isAiFloor(message);
  }
  return false;
}

/**
 * 「开场白待摘」场景:最新 AI 楼是**玩家发言前的第一条 AI 楼(开场白)**、尚未摘要、且正文无时间标签。
 * 返回该开场白楼层索引;不匹配返回 -1。
 *
 * 为何要特判:开场白不是本插件提示词生成的(卡片预设),通常既无 <bbs_start>/<bbs_end> 标签、
 * 也还没摘要。先整理已有正文与用户开场时间，有据时间落入叶子供主模型共用。
 * 无依据时仍可保存摘要，但不声称已建立时钟，不让摘要/正文各自编造开场日期。
 * 开场白已带时间标签时不特判(主模型能直接读标签,有锚点),不必多等一次请求。
 */
export function openingPendingFloor(chat: STMessage[]): number {
  if (getContext()?.chat === chat && memoryWriteIssue()) return -1;
  let lastAi = -1;
  for (let i = chat.length - 1; i >= 0; i--) {
    if (isAiFloor(chat[i])) { lastAi = i; break; }
  }
  if (lastAi < 0) return -1;
  for (let i = lastAi - 1; i >= 0; i--) {
    if (chat[i]?.is_user || isAiFloor(chat[i])) return -1; // 前面已有玩家发言或其他 AI 楼 → 不是开场白
  }
  if (importedHistoryCovers(lastAi)) return -1; // 已由导入历史接管,不再为开场白单独造叶子
  if (legacyLeafIssue(chat[lastAi]?.extra?.bbs_leaf, chat[lastAi])) return -1;
  if (leafValid(chat[lastAi])) return -1; // 已摘 → 锚点已在
  const tag = parseTimeRange(clampToTimeTags(chat[lastAi].mes));
  if (tag.start && tag.end) return -1; // 开场白自带时间标签 → 主模型能读,不必先摘
  return lastAi;
}

/**
 * 生成拦截器:每次「产出新正文」的生成前,守住不变式「除最后一条 AI 外其余都必须有摘要」
 * (开了「延后摘要」时是「除最后 n+1 条 AI 外」,见 holesExceptLast)。
 * 判据 = holesExceptLast(末尾 AI 之前的待摘楼层),按数量分流:
 *  - 0 个 → 放行。
 *  - 恰好 1 个 → 等待正在后台生成的摘要;若事件时序未启动它,拦截器自行补这一楼。
 *    完成后重判,洞填上则启动最新稳定楼摘要;确认摘要请求已发起后放行,否则拦截。
 *  - >1 个 → 直接拦截,且不启动新的自动补摘;由用户自行选择逐楼补摘或批量补摘。
 * 拦截 = abort(true) + /sendas 插提示楼。
 *
 * 关键时序/口径(改前务必理解,否则极易复发并行 bug):
 *  1) type 口径必须与摘要触发(bindEngine 里 GENERATION_STARTED 监听器)一致——都放行
 *     continue/quiet/impersonate、都管 normal/regenerate/swipe。否则重生/翻页时「补摘」与「生成」会并行。
 *  2) GENERATION_STARTED(触发 maybeSummarizePrevAi)在 ST 中先于本拦截器 emit,且 maybeSummarizePrevAi
 *     到 runSummary 之间是同步代码、runSummary 同步置好 currentRun → 本拦截器跑时已能读到「在飞」信号。
 *  3) ST 会 await 本拦截器(script.js runGenerationInterceptors),故 await 能真正阻塞生成;
 *     且拦截器在 prompt 组装之前跑,摘要落盘后,后续组装阶段的注入自然带上新数据。
 * 跟随「自动摘要」开关:关了则一并不拦。
 */
export async function handleGenerationIntercept(
  type: string | undefined,
  abort: (immediately: boolean) => void,
): Promise<boolean> {
  if (!engineActiveHere()) return false; // 排除角色/总开关关:不拦
  // 重新生成和翻页:酒馆刚删掉或换掉末尾回复,事件里的刷新带防抖、可能还没执行。组装提示词前按当前聊天重算,
  // 被换掉的那条回复的摘要状态和时间不能带进新回复。
  const rewriting = type === 'regenerate' || type === 'swipe';
  if (rewriting) {
    recomputeDerived();
    refreshInjection();
  }
  if (!apiSettings.autoSummaryEnabled) {
    // 自动摘要关 → 拦截一并关。状态注入仍按当前记录刷新一次(伤势进展提醒按经过的时间和楼层数计算)。
    if (!rewriting) refreshInjection();
    return false;
  }
  // 要产出新正文的生成才拦:normal(发消息)/regenerate(重新生成)/swipe(翻页)。
  // 与摘要触发(GENERATION_STARTED 监听器)同口径,否则重生/翻页时「补摘」与「生成」会并行。
  // continue(续写)/quiet(安静)/impersonate(扮演)放行,不该被洞挡。
  if (type === 'continue' || type === 'quiet' || type === 'impersonate') return false;

  const ctx = getContext();
  if (!ctx) return false;
  if (!ctx.getCurrentChatId?.()) return false; // 欢迎页:无聊天不拦
  const chat = ctx.chat ?? [];
  const compatibilityIssue = memoryWriteIssue();
  if (compatibilityIssue) {
    engineState.lastError = compatibilityIssue;
    toast(compatibilityIssue, 'warning');
    abort(true);
    return true; // 不插入“请批量补摘”的误导提示，不请求摘要模型
  }
  normalizeBacklogNotices(chat); // 兼容升级前已存在但尚未标记的提示楼
  const skipLastAi = shouldSkipLastAiForGeneration(chat, type);

  if (!skipLastAi) {
    const metadata = ctx.chatMetadata;
    const chatId = ctx.getCurrentChatId();
    try { await ensureOpeningStoryTime(); }
    catch { engineState.lastError = '开场时间还没保存好，请到摘要页底部的「开场时间」核对后重试。'; abort(true); return true; }
    if (getContext()?.chat !== chat || getContext()?.chatMetadata !== metadata || getContext()?.getCurrentChatId?.() !== chatId) {
      abort(true); return true;
    }
  }

  // 开场白特判(不拦,只等):先整理开场事实，共享有据时间；未知时间不妨碍摘要。
  // 摘完(或失败退化)即继续放行——开场白摘要失败不该挡住用户开始游戏。
  // 正在翻页/重生成的末楼尚未定稿,即使是真开场白也不能摘旧页来建立锚点。
  const opening = skipLastAi ? -1 : openingPendingFloor(chat);
  if (opening >= 0) {
    const inflight = currentSummaryPromise();
    if (inflight) {
      toast('正在整理开场白，请稍等…', 'info');
      await inflight; // promise 永不 reject,不会卡死生成
    } else if (!busy) {
      toast('正在整理开场白，请稍等…', 'info');
      await runSummary(opening);
    }
    // 摘要落盘后 refreshInjection 已把「当前时间」刷成开场白时间;继续走洞判定(通常放行)。
  }

  let holes = holesExceptLast(chat);
  // 「延后摘要」:记下这个聊天按几条延后在运行。设置调小后,原来按设置先不写的那几条回复一下子到期
  // (最多相差的那几条,另加平时也会自动补的一条——上一轮没写成的),这里按顺序补上再往下判断,不当成漏摘拦截;
  // 追上以后把记录调低。
  const delay = summaryDelay();
  const savedDelay = savedSummaryDelay(ctx.chatMetadata as Record<string, unknown> | undefined);
  let catchUpFailed = false;
  let caughtUp = false;
  if (savedDelay > delay) {
    if (holes.length > 1 && holes.length <= savedDelay - delay + 1) {
      toast('「延后摘要」调小了，正在补写已经到期的摘要，请稍等…', 'info');
      const chatId = ctx.getCurrentChatId();
      const inflight = currentSummaryPromise();
      if (inflight) await inflight;
      if (chatStillOpen(chat, chatId)) {
        for (const floor of holes) {
          if (leafValid(chat[floor])) continue; // 在飞的那次已经写好这一条
          if (busy) break;
          await runSummary(floor);
          if (!chatStillOpen(chat, chatId)) break;
          if (!leafValid(chat[floor])) { catchUpFailed = true; break; } // 没写成:后面的不越过它先写,留给下面按漏摘处理
        }
      }
      // 补写期间换了聊天:这次生成是给原来那个聊天的,不放行,也不动现在这个聊天的楼层和记录
      if (!chatStillOpen(chat, chatId)) { abort(true); return true; }
      holes = holesExceptLast(chat);
      caughtUp = holes.length < 1;
    }
    if (holes.length < 1) writeSummaryDelay(delay);
  } else if (delay > savedDelay) {
    writeSummaryDelay(delay);
  }
  if (holes.length < 1) {
    // 确保最新稳定 AI 楼已进入后台摘要;只有聊天末尾实际是 AI 时才跳过正在改写的末楼。
    // 通常事件监听器已经启动了它,busy 守卫会自动去重;这里是时序兜底。
    // 摘要借用主 API 时不在这里启动:它会和正文同时借用主 API,改在这次生成结束后摘(见 deferSummaryUntilGenerationEnds)。
    // 刚补写完到期的摘要时,事件监听器那次没有启动(缺口多于一个),这里才启动:等它的请求发出去再放行,同下面补完单个洞之后的做法。
    if (!summaryUsesMainApi()) {
      if (caughtUp) await maybeSummarizePrevAi(skipLastAi, true);
      else void maybeSummarizePrevAi(skipLastAi);
    }
    return false;
  }

  // 恰好 1 个洞:优先等后台任务;若事件时序未启动且引擎空闲,拦截器自行补。
  // (上面补写到期的摘要时已经试过、没写成的那一条,这一次不再试,直接拦截。)
  if (holes.length === 1 && !catchUpFailed) {
    const inflight = currentSummaryPromise();
    if (inflight) {
      toast('正在补摘上一层楼，请稍等…', 'info');
      await inflight;
    } else if (!busy) {
      toast('正在补摘上一层楼，请稍等…', 'info');
      await runSummary(holes[0]);
    }
    holes = holesExceptLast(chat);
    if (holes.length < 1) {
      // 摘要在真正发 API 前还要异步读取世界书等上下文。若直接放行,正文生成可能抢先开始,
      // 导致最新稳定楼的摘要请求未能启动。这里只等请求实际发起,不等摘要完成。
      // 借用主 API 时同上,改在这次生成结束后摘。
      if (!summaryUsesMainApi()) await maybeSummarizePrevAi(skipLastAi, true);
      return false;
    }
  }

  abort(true); // 仍有洞(>1,或那唯一的洞没在飞/补失败):立即中止

  // 去重:末楼已是本提示楼就不再重复插(连点发送不刷屏)
  const last = chat[chat.length - 1];
  if (last && !last.is_user && typeof last.mes === 'string' && last.mes.includes(BACKLOG_NOTICE_SENTINEL)) {
    return true;
  }

  const exec = ctx.executeSlashCommandsWithOptions;
  if (typeof exec === 'function') {
    // 多行靠 {{newline}} 宏(sendMessageAs 走 substituteParams 会还原成换行)
    const text = [
      `【棱镜宝书】${BACKLOG_NOTICE_SENTINEL}`,
      `发生了什么：前面有楼层还没有摘要。为了让剧情连贯，要先把它们补上才能继续发消息。`,
      `怎么做：点左下角魔法棒打开棱镜宝书，在「摘要」页的「未摘要楼层」里点楼层号逐层补摘，或点上方的「补摘」按钮一次处理。只有状态栏、时间标签或思考内容、没有正文的楼层无法摘要，在同一处点「标为番外」跳过。`,
      `补摘失败：摘要页会写明原因（比如回复被截断、密钥不对），照提示调整，或换个 API 再试。`,
      `补摘完成后：关闭棱镜宝书窗口时，这条提示会自动删除，之后即可正常生成；它后面已有新消息时，请手动删除。这条提示不会发给正文模型。`
    ].join('{{newline}}');
    try {
      await exec(`/sendas name="棱镜宝书" ${text}`);
      // /sendas 产物在 ST 中是普通非用户消息(is_system=false、无 extra.type),必须主动标记,
      // 否则它会被下一轮当成真实 AI 楼再次要求补摘。
      normalizeBacklogNotices(chat);
    } catch (e) {
      engineState.lastError = `提示消息插入失败：${e instanceof Error ? e.message : String(e)}`;
    }
  }
  return true;
}

/** 摘要后的统一收尾:同步滑动隐藏 + 刷新注入(自动隐藏已并入摘要流程,不再有独立开关) */
async function afterSummaryHideAndInject(chat: STMessage[]): Promise<void> {
  await syncWindowHiddenState(chat);
  refreshInjection();
}

/**
 * 按当前聊天同步一次隐藏和注入;失败只记错误,不挡生成。
 * 隐藏原本只在摘要写完时同步:上一楼的摘要常在新回复写完之前完成,那时新回复还不在聊天里,
 * 窗口按旧楼数算,新回复落定后最早那条本该隐藏的楼仍发全文,而召回等按「保留最近 AI 消息数」
 * 判断的地方已把它当窗口外处理,同一楼会既发全文又发摘要。
 */
async function syncWindowAndInjection(chat: STMessage[], dropTail: boolean): Promise<void> {
  if (!engineActiveHere() || !apiSettings.autoSummaryEnabled) return;
  try {
    await syncWindowHiddenState(chat, dropTail);
  } catch (e) {
    engineState.lastError = e instanceof Error ? e.message : String(e);
  }
  refreshInjection();
}

/**
 * 生成开始、酒馆选出要发送的楼层之前同步隐藏。绑定在 GENERATION_AFTER_COMMANDS 上:酒馆逐个 await 监听器,
 * 之后才删掉要重新生成的末楼、按 is_system 选楼层,再运行生成拦截器(script.js Generate)。
 * ⚠️ 不能放进生成拦截器:那时楼层已经选完,再取消隐藏的楼全文进不了这次请求,摘要又因不再隐藏而不注入,
 * 这一楼就整个缺失;再隐藏的楼则全文和摘要各发一遍。
 */
export async function syncWindowBeforeGeneration(type: string | undefined, dryRun?: boolean): Promise<void> {
  if (dryRun) return;
  const chat = getContext()?.chat ?? [];
  const tail = chat[chat.length - 1];
  const dropTail = (type === 'regenerate' || type === 'swipe') && !!tail && !tail.is_user;
  await syncWindowAndInjection(chat, dropTail);
}

/**
 * 对外的「检测一次隐藏」:按当前叶子覆盖情况同步滑动窗口隐藏 + 刷新注入。
 * 供迁移等批量写入叶子后调用,复用摘要收尾同一套逻辑;守卫与摘要流程一致
 * (引擎在此聊天不生效 / 自动摘要关闭则不隐藏,仅刷新注入)。force=true 供用户主动导入/删除
 * 旧总结时立即同步覆盖范围,不受自动摘要开关影响。
 */
export async function syncHiddenNow(force = false): Promise<void> {
  const chat = getContext()?.chat ?? [];
  if (force || (engineActiveHere() && apiSettings.autoSummaryEnabled)) {
    await afterSummaryHideAndInject(chat);
  } else {
    refreshInjection();
  }
}

/**
 * 全量补摘:给所有「无有效叶子」的 AI 楼逐个生成摘要。
 * **仅供摘要页「立即摘要」按钮手动调用**——自动触发改用 maybeSummarizePrevAi(单楼增量)。
 */
export async function checkAutoSummary(): Promise<void> {
  console.log('[棱镜宝书] checkAutoSummary(手动全量) 进入', { enabled: apiSettings.autoSummaryEnabled, busy });
  if (!engineActiveHere()) { console.log('[棱镜宝书] 早退:插件总开关关闭或当前角色被排除'); return; }
  if (!apiSettings.autoSummaryEnabled) { console.log('[棱镜宝书] 早退:自动摘要未开启'); return; }
  if (busy) { console.log('[棱镜宝书] 早退:busy 锁'); return; }

  const ctx = getContext();
  if (!ctx) { console.log('[棱镜宝书] 早退:无 ctx'); return; }
  const chat = ctx.chat ?? [];
  if (chat.length === 0) { console.log('[棱镜宝书] 早退:chat 为空'); return; }

  const floors = pendingAiFloors(chat);
  console.log('[棱镜宝书] 待摘要楼层 =', floors);
  for (const floor of floors) {
    await runSummary(floor);
  }
  await afterSummaryHideAndInject(chat);
}

/**
 * 手动对单个楼层补摘(摘要页「未摘要楼层」列表逐楼点击、楼层面板「生成摘要」)。
 * 与自动触发解耦:不看 autoSummaryEnabled,只要总开关开着就执行;摘完跑收尾(隐藏+注入)。
 * 返回 done=已生成;skipped=没有执行(有任务在进行、已有摘要、由导入的旧总结覆盖等);failed=执行了但没成功,原因在 lastError。
 */
export async function summarizeFloor(floor: number): Promise<'done' | 'skipped' | 'failed'> {
  if (!engineActiveHere()) return 'skipped';
  if (busy) return 'skipped';
  const ctx = getContext();
  if (!ctx) return 'skipped';
  const chat = ctx.chat ?? [];
  if (importedHistoryCovers(floor)) return 'skipped';
  if (!isAiFloor(chat[floor]) || leafValid(chat[floor])) return 'skipped';
  engineState.lastError = '';
  engineState.lastFailure = null;
  await runSummary(floor);
  await afterSummaryHideAndInject(chat);
  return leafValid(chat[floor]) ? 'done' : 'failed';
}

/**
 * 手动重新生成某楼现有摘要。
 * 旧叶子保留到新请求成功后才替换;失败时原摘要与派生状态不变。
 * 重摘保留叶子 id,避免后续计划引用失效;包含该叶子的上层总结会在落叶时失效移除。
 * 此操作只重做当前叶子,不额外触发上层总结请求。
 */
export async function regenerateFloor(floor: number): Promise<boolean> {
  if (!engineActiveHere()) return false;
  if (busy) return false;
  const ctx = getContext();
  if (!ctx) return false;
  const chat = ctx.chat ?? [];
  if (!isAiFloor(chat[floor]) || !leafValid(chat[floor])) return false;
  const oldLeaf = getLeaf(chat[floor]);
  if (!oldLeaf) return false;

  try {
    await runSummary(floor, { replaceLeaf: oldLeaf, checkResummary: false });
    return getLeaf(chat[floor]) !== oldLeaf && !engineState.lastError;
  } finally {
    await afterSummaryHideAndInject(chat);
  }
}

/** 重新摘要的预览:新结果先不写入,交给界面和现在的摘要并排对比。 */
export interface FloorPreview {
  floor: number;
  /** 生成时这一楼的摘要(对比里「现在的」) */
  current: LeafExtra;
  /** 新结果按落叶口径整理后的样子(对比里「新生成的」),还没写入 */
  next: { text: string; delta: StoredDelta; timeStart?: string; timeEnd?: string };
}
// 预览只放在内存里;提交时凭同一个对象找回请求时的上下文。
const pendingPreviews = new WeakMap<FloorPreview, PendingFloorSummary>();

/**
 * 重新摘要但先不替换:请求、校验和 regenerateFloor 一样,结果交给用户对比,选「用新的」才调用 applyFloorPreview。
 * 失败或被跳过时返回 null,原因写在 engineState.lastError。
 */
export async function previewRegenerateFloor(floor: number): Promise<FloorPreview | null> {
  if (!engineActiveHere() || busy) return null;
  const ctx = getContext();
  if (!ctx) return null;
  const chat = ctx.chat ?? [];
  if (!isAiFloor(chat[floor]) || !leafValid(chat[floor])) return null;
  const current = getLeaf(chat[floor]);
  if (!current) return null;
  const box: { pending?: PendingFloorSummary } = {};
  await runSummary(floor, { replaceLeaf: current, checkResummary: false, onPrepared: p => { box.pending = p; } });
  const pending = box.pending;
  if (!pending || engineState.lastError) return null;
  const preview: FloorPreview = { floor, current, next: buildLeafParts(chat, floor, pending.delta, pending.stateBefore, pending.knowledge) };
  pendingPreviews.set(preview, pending);
  return preview;
}

/**
 * 用户选了「用新的」:核对生成之后聊天、这层正文、原摘要和这一楼之前的记忆都没变,再替换。
 * 有一项变了就不替换(新结果是按变化前的状态写的),让用户重新生成。返回是否已替换。
 */
export async function applyFloorPreview(preview: FloorPreview): Promise<boolean> {
  const pending = pendingPreviews.get(preview);
  if (!pending) return false;
  pendingPreviews.delete(preview);
  if (busy) {
    engineState.lastError = '现在有摘要正在进行，等它结束后再替换。';
    engineState.lastFailure = null;
    return false;
  }
  const issue = memoryWriteIssue();
  if (issue) {
    engineState.lastError = issue;
    engineState.lastFailure = null;
    return false;
  }
  try {
    if (JSON.stringify(deriveMemory(pending.chat, pending.beforeIndex)) !== pending.stateKey) {
      throw new Error(`楼层 #${preview.floor} 之前的记忆在生成之后有改动，新结果是按改动前的状态写的，所以没有替换。请重新生成一次。`);
    }
    commitFloorSummary(pending);
    engineState.lastError = '';
    engineState.lastFailure = null;
    return true;
  } catch (e) {
    recordFailure(e);
    return false;
  } finally {
    await afterSummaryHideAndInject(pending.chat);
  }
}

/** 用户选了「保留现在的」或关掉了对比:丢掉预览,什么都不改。 */
export function discardFloorPreview(preview: FloorPreview): void {
  pendingPreviews.delete(preview);
}

/**
 * 标记 / 取消标记某楼为「番外」(小剧场/番外篇,与主线剧情无关)。
 * 番外楼对引擎**彻底不存在**:不摘、不总结、不重放派生、不注入——由 isAiFloor 等处的 bbs_omit 守卫实现。
 *
 * 非破坏性:只切 extra.bbs_omit 标记,**不删该楼已有的叶子**。故可逆——取消番外即刻恢复其摘要,
 * 无需重新调 AI。叶子/森林数据都原样保留,守卫只是在遍历时跳过它。
 *
 * ⚠️ 边界:若该楼的叶子**已被压进上层总结节点**(L1+),其叙事文字已融入 AI 写的总结散文里,
 * 无法无损抠除——那段总结文本仍含此楼,直到重新总结。绝大多数场景(小剧场刚写完就标番外、
 * 尚未压缩)不受影响,完全排除。
 *
 * @param on true=标为番外,false=取消番外
 */
export async function setFloorOmit(floor: number, on: boolean): Promise<void> {
  const issue = memoryWriteIssue();
  if (issue) { engineState.lastError = issue; return; }
  const ctx = getContext();
  if (!ctx) return;
  const chat = ctx.chat ?? [];
  const m = chat[floor];
  if (!m) return;
  const already = !!m.extra?.bbs_omit;
  if (already === on) return; // 幂等

  if (on) {
    m.extra = { ...(m.extra ?? {}), bbs_omit: true };
  } else {
    const { bbs_omit: _omit, ...rest } = m.extra ?? {};
    m.extra = rest;
  }
  // 标为番外后这楼的摘要不再参与重放:上面的手动修改移到之前最近一条有效摘要。
  if (on) relocateManualOps(chat);
  // 番外楼不算 AI 楼:保留窗口跟着变(标上时更早的一楼改发全文,取消时相反),这一楼自己的摘要也进出召回的范围。
  // 记着的召回结果按原来的窗口算的,不再沿用;上一次召回注入的内容同删楼一样清掉;它在向量库里的条目交给对账处理。
  invalidateRecallCache();
  dropRecallInjection();
  scheduleVectorIndex();

  // 标记随 chat 文件持久化;派生/注入/隐藏窗口按新口径重算。
  recomputeDerived();
  await syncHiddenNow(); // 内部据 engineActiveHere/autoSummary 决定是否同步隐藏,并刷新注入
  scheduleLeafFlush();
}

/**
 * 摘要借用主 API(没给摘要指派副 API 渠道)时,发消息、重抽、翻页不在后台摘上一条回复:那会和正文同时借用主 API
 * (见 api/client.ts 的 enqueueMainApi),正文要么等摘要发完,要么按摘要临时改的「最大回复」组装提示词。
 * 改为记下来,等这次生成结束再摘。生成结束时最新一条是刚写好的回复,所以摘它之前那条(skipLastAi),范围与发消息时相同。
 */
let summaryAfterGeneration = false;

/** 单楼摘要是否借用主 API。 */
export function summaryUsesMainApi(): boolean {
  return !getChannelForTask('summary');
}

function deferSummaryUntilGenerationEnds(): void {
  summaryAfterGeneration = true;
}

/** 生成结束后补上推迟的摘要。酒馆还在生成(别的生成先结束了)时继续等下一次结束。 */
function runDeferredSummary(): void {
  if (!summaryAfterGeneration || hostGenerating()) return;
  summaryAfterGeneration = false;
  if (replyLeafNeedsRefresh()) void refreshEditedReplyLeaf().then(() => maybeSummarizePrevAi(true, false, true));
  else void maybeSummarizePrevAi(true, false, true);
}

/**
 * 自动触发的单楼摘要:**最早待摘优先**,一次最多处理一楼。
 * @param skipLastAi true 时跳过正在操作的末尾 AI 消息(翻页/重新生成场景),它不参与目标选取。
 * @param waitUntilRequestStarts true 时只等到摘要 API 请求实际发起,随后让摘要在后台完成。
 *
 * 不变式:除最后一条 AI 外,其余 AI 楼都应有摘要。为此目标取「可摘范围内最早的待摘 AI 楼」,
 * 而非「上一条」——否则前面有失败楼(洞)时,新楼会越过它先摘,导致倒序(计划漏删等)。
 *  - 发消息:可摘范围 = 直到最后一条 AI 楼。skipLastAi=false。
 *  - 翻页/重新生成:末尾 AI 正在被改写,排除它,范围 = 直到之前那条 AI。skipLastAi=true。
 * 若存在多个旧洞,不自动消耗额度:直接早退,交给拦截器提示用户选择逐楼或批量补摘。
 * 只有正常的最新楼、或唯一旧洞会自动处理。唯一旧洞补完后,拦截器会另启最新稳定楼的
 * 单次后台摘要,恢复「摘要与正文生成并行」的正常节奏。
 * 开了「延后摘要」时,上面说的「最后一条 AI」换成往前数第 n+1 条(见 summaryDelay),其余相同。
 */
export async function maybeSummarizePrevAi(
  skipLastAi: boolean,
  waitUntilRequestStarts = false,
  initializeOpening = false,
  quietIfSourceChanged = false,
): Promise<void> {
  const ctx = getContext();
  const chat = ctx?.chat ?? [];
  if (!engineActiveHere()) return;
  if (!apiSettings.autoSummaryEnabled) return;
  if (busy) return;
  if (!ctx) return;
  if (chat.length === 0) return;

  const holes = holesExceptLast(chat);
  if (holes.length > 1) {
    console.log('[棱镜宝书] 多个摘要缺口,停止自动补摘,交由用户手动处理:', holes);
    return;
  }

  // 可摘范围上界:发消息=最后一条 AI;翻页/重生=之前那条 AI(末尾易变,排除)。
  // 开了「延后摘要」时再往前挪相应条数;回复还不够多时这次没有要写的,只跑收尾。
  const latest = prevAiFloor(chat, skipLastAi);
  if (latest < 0) return;
  const delay = summaryDelay();
  const ceiling = delay ? prevAiFloor(chat, skipLastAi, delay) : latest;

  // 范围内最早的待摘 AI 楼(洞优先);没有则仅跑收尾(隐藏窗口可能变化)。
  const pending = pendingAiFloors(chat);
  const target = pending.find(f => f <= ceiling);
  if (target === undefined) {
    await afterSummaryHideAndInject(chat);
    return;
  }

  if (waitUntilRequestStarts) {
    let markStarted: () => void = () => {};
    const started = new Promise<'request-started'>(resolve => {
      markStarted = () => resolve('request-started');
    });
    const run = runSummary(target, { onRequestStart: markStarted, initializeOpening, quietIfSourceChanged });
    void run
      .then(async () => {
        await afterSummaryHideAndInject(chat);
      })
      .catch(e => {
        recordFailure(e);
      });
    // 早退/失败时 run 会先完成,不会因为启动屏障未触发而卡住正文生成。
    await Promise.race([
      started,
      run.then(() => 'run-finished' as const),
    ]);
    return;
  }

  await runSummary(target, { initializeOpening, quietIfSourceChanged });
  await afterSummaryHideAndInject(chat);
}

/**
 * 找「上一条已定稿 AI 消息」的索引。
 * skipLastAi=false → 最后一条 AI 楼;skipLastAi=true → 跳过最后一条 AI 楼,取再之前那条。
 * back:在此基础上再往前数几条 AI 楼(「延后摘要」用)。找不到返回 -1。
 */
export function prevAiFloor(chat: STMessage[], skipLastAi: boolean, back = 0): number {
  let skip = (skipLastAi ? 1 : 0) + Math.max(0, back);
  for (let i = chat.length - 1; i >= 0; i--) {
    if (!isAiFloor(chat[i])) continue;
    if (skip === 0) return i;
    skip--;
  }
  return -1;
}

/** 把递增的索引列表合并成连续区间(供 /hide 0-3 这种批量参数用) */
export function coalesceRanges(indices: number[]): Array<[number, number]> {
  const sorted = [...new Set(indices)].sort((a, b) => a - b);
  const ranges: Array<[number, number]> = [];
  for (const i of sorted) {
    const last = ranges[ranges.length - 1];
    if (last && i === last[1] + 1) last[1] = i;
    else ranges.push([i, i]);
  }
  return ranges;
}

/**
 * 同步滑动窗口隐藏状态:
 *  - 隐藏「保留窗口之前、已被摘要覆盖、尚未隐藏」的消息。
 *  - 取消隐藏「曾由本插件隐藏、但现在不应隐藏」的消息。
 * 走 ST 原生 /hide(对齐 Horae、自动同步 DOM、走官方入口),
 * /unhide,同时用 extra.bbs_hidden 私有标记区分「我们隐藏的」与「ST 原生系统楼」。
 * 只隐藏已被摘要覆盖的,绝不制造信息黑洞。
 *
 * dropTail:末尾那条回复即将被换掉、不会发给正文模型(重新生成前酒馆会删掉它,翻页时酒馆选楼层会去掉它),
 * 保留窗口不算它,否则实际发全文的 AI 楼会少一条。翻页生成期间别处触发的同步(摘要收尾、楼层重绘)
 * 按 isBeingRegenerated 同样不算它,不把刚取消隐藏的楼又藏回去。
 * 多处会同时调用(摘要收尾、生成前、回复落定),串行执行,避免两次 /hide、/unhide 交错。
 */
let windowSyncChain: Promise<void> = Promise.resolve();
function syncWindowHiddenState(chat: STMessage[], dropTail = false): Promise<void> {
  const run = windowSyncChain.then(() => applyWindowHiddenState(chat, dropTail));
  windowSyncChain = run.catch(() => {});
  return run;
}

async function applyWindowHiddenState(chat: STMessage[], dropTail: boolean): Promise<void> {
  if (memoryWriteIssue()) return;
  const tail = chat[chat.length - 1];
  const windowChat = tail && !tail.is_user && (dropTail || isBeingRegenerated(tail)) ? chat.slice(0, -1) : chat;
  const keepStart = resolveKeepStart(windowChat);
  const covered = coveredSet(chat);
  const imported = importedHistoryRanges();
  const ctx = getContext();
  if (!ctx) return;

  const toHide: number[] = [];
  const toUnhide: number[] = [];
  for (let i = 0; i < chat.length; i++) {
    const m = chat[i];
    if (!m) continue;
    // 用户明确把一段旧剧情交给“导入历史”接管时,整段都隐藏,不再受最近窗口保留数影响,
    // 否则导入正文会与窗口内旧原文重复注入。删除导入节点后会自动走下面的 unhide。
    const shouldHide = covered.has(i) && (i < keepStart || floorInImportedRanges(i, imported));
    if (shouldHide) {
      if (!m.extra?.bbs_hidden || m.is_system !== true) toHide.push(i);
    } else if (m.extra?.bbs_hidden) {
      toUnhide.push(i);
    }
  }
  if (toHide.length === 0 && toUnhide.length === 0) return;

  const exec = ctx.executeSlashCommandsWithOptions;
  if (typeof exec === 'function') {
    for (const [start, end] of coalesceRanges(toUnhide)) {
      const arg = start === end ? `${start}` : `${start}-${end}`;
      try {
        for (let i = start; i <= end; i++) {
          const m = chat[i];
          if (!m?.extra?.bbs_hidden) continue;
          const { bbs_hidden: _hidden, ...extra } = m.extra;
          m.extra = extra;
        }
        await exec(`/unhide ${arg}`);
      } catch (e) {
        // /unhide 失败则回退到直接写 is_system,保证取消隐藏一定落地
        for (let i = start; i <= end; i++) {
          const m = chat[i];
          if (!m) continue;
          m.is_system = false;
          if (m.extra?.bbs_hidden) {
            const { bbs_hidden: _hidden, ...extra } = m.extra;
            m.extra = extra;
          }
        }
        engineState.lastError = `取消隐藏楼层 ${arg} 失败：${e instanceof Error ? e.message : String(e)}`;
      }
    }

    for (const [start, end] of coalesceRanges(toHide)) {
      const arg = start === end ? `${start}` : `${start}-${end}`;
      try {
        // 预写私有标记 + 内存态,防止 /hide 异步期间的竞态 saveChat 覆盖
        for (let i = start; i <= end; i++) if (chat[i]) chat[i].extra = { ...(chat[i].extra ?? {}), bbs_hidden: true };
        await exec(`/hide ${arg}`);
      } catch (e) {
        // /hide 失败则回退到直接写 is_system,保证隐藏一定落地
        for (let i = start; i <= end; i++) if (chat[i]) chat[i].is_system = true;
        engineState.lastError = `隐藏楼层 ${arg} 失败：${e instanceof Error ? e.message : String(e)}`;
      }
    }
  } else {
    // 无 slash 执行器(旧版/未就绪):回退直接写 is_system + 重载
    for (const i of toUnhide) {
      const m = chat[i];
      if (!m) continue;
      m.is_system = false;
      if (m.extra?.bbs_hidden) {
        const { bbs_hidden: _hidden, ...extra } = m.extra;
        m.extra = extra;
      }
    }
    for (const i of toHide) {
      const m = chat[i];
      if (!m) continue;
      m.extra = { ...(m.extra ?? {}), bbs_hidden: true };
      m.is_system = true;
    }
    try {
      await ctx.saveChat();
      await ctx.reloadCurrentChat();
    } catch {
      /* 刷新失败不致命 */
    }
  }
}

/**
 * 对单个 AI 楼层执行摘要。
 * 上下文:为了让摘要连贯,把该 AI 楼层连同它前面紧邻的、尚未覆盖的用户发言一起喂给模型,
 * 但只把这一个 AI 楼层(及其前置用户楼层)标记为已覆盖。
 */
/**
 * 解析某摘要任务实际怎么发请求:
 *  - 指派了副 API 渠道 → 用该渠道(requestCompletion);
 *  - 未指派(空)→ 跟随主 API(requestViaMainApi → generateRaw,用主界面当前在用的 API,不带聊天历史)。
 * 主 API 也不可用(ST 无 generateRaw)时返回 error,调用方据此早退并写 lastError。
 */
interface Sender {
  /** observe:只读观察这次请求(摘要失败诊断用),不改变请求;跟随主 API 时酒馆不给这些信息,不调用。 */
  send: (messages: ChatMsg[], observe?: ResponseObserver) => Promise<string>;
  label: string;
  /** 出错时告诉用户去哪里改设置。 */
  settings: string;
  mainApi: boolean;
  /** 实际处理请求的模型名;内容边界设为自动时据此判断是否发送(DeepSeek 沿用原提示词)。 */
  model: string;
  /** 是否发送内容边界:按设置,自动时 DeepSeek 模型不发、其余模型发。每次组装提示词时读取。 */
  contentBoundary: boolean;
}
export type { Sender };

export function resolveSender(task: TaskType): Sender | { error: string } {
  const channel = getChannelForTask(task);
  if (channel) {
    return {
      send: (messages, observe) => observe ? requestCompletion(channel, messages, { onResponse: observe }) : requestCompletion(channel, messages),
      label: `渠道「${channel.name}」(${channel.model})`,
      settings: `设置 → 副 API → ${channel.name || '未命名渠道'}`,
      mainApi: false,
      model: channel.model,
      get contentBoundary() { return sendsContentBoundary(channel.model); },
    };
  }
  if (!mainApiAvailable()) {
    return { error: '还没有可用的 API：这个任务没有指派副 API 渠道，酒馆的主 API 也连不上。请到「设置 → 副 API」添加并指派渠道，或者先连好酒馆的主 API。' };
  }
  // 主 API 的模型名在发请求时读取(用户可能中途切换连接),不在 resolveSender 时定死
  const mainModel = () => mainApiModelName(getContext());
  return {
    send: messages => requestViaMainApi(messages),
    label: '主 API(主界面当前在用)',
    settings: '酒馆的主 API 设置',
    mainApi: true,
    get model() { return mainModel(); },
    get contentBoundary() { return sendsContentBoundary(mainModel()); },
  };
}

/**
 * 给 API 失败补上「哪一楼/哪一步」和设置入口。主 API 拿不到结束原因,截断只能从半截 JSON 推断;
 * 改法是调大「跟随主 API 时的最大回复」,或改用可以单独设置输出上限的副 API 渠道。
 */
function failureFor(error: unknown, prefix: string, sender: Sender): unknown {
  if (sender.mainApi && error instanceof ApiError && error.kind === 'truncated') {
    return apiFailure('truncated', `${prefix}：${error.title}`,
      `可调大「${MAIN_API_TOKENS_SETTING}」（不能超过模型的单次输出上限；思考型模型的思考过程也计入输出），或在设置 → 副 API 里给这个任务指派输出上限更高的渠道。`,
      { detail: error.detail, partial: error.partial });
  }
  return withContext(error, prefix, sender.settings);
}

/** 主 API 不报结束原因;JSON 写到一半就结束,几乎可以确定是输出被截断。 */
function unfinishedReply(raw: string): ApiError | null {
  if (!looksLikeUnfinishedJson(raw)) return null;
  return apiFailure('truncated', '回复不完整（JSON 写到一半就结束了），多半是输出达到了长度上限',
    '请调大该 API 的「最大输出」；思考型模型的思考过程也算在输出里，降低思考强度也有帮助。');
}

/**
 * 发请求并解析,失败自动重试。失败 = 请求抛错 或 解析函数抛错(JSON 无效/缺字段)。
 * 最多重试 apiSettings.summaryMaxRetries 次(默认 1),即「首试 + N 次重试」共 N+1 次尝试。
 * 密钥、地址、额度、输出上限这类重试也不会成功的失败直接停下,不白白重复请求。
 * 全部失败则抛出最后一次的错误,由调用方写 lastError。
 */
async function sendAndParse<T>(
  send: (messages: ChatMsg[]) => Promise<string>,
  messages: ChatMsg[],
  parse: (raw: string, finalAttempt: boolean) => T,
): Promise<T> {
  const maxRetries = Math.max(0, apiSettings.summaryMaxRetries | 0);
  let lastErr: unknown;
  let request = messages;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const finalAttempt = attempt === maxRetries;
    try {
      return parse(await send(request), finalAttempt);
    } catch (e) {
      let error = e;
      // 截断发生在完整 JSON 之后时(例如模型在结果后继续写说明),结果本身仍可使用。
      const partial = partialReply(error);
      if (partial && containsCompleteJson(partial)) {
        try { return parse(partial, finalAttempt); } catch (inner) { error = inner; }
      }
      lastErr = error;
      if (error instanceof SummarySourceChangedError || error instanceof SourceChangedError) throw error;
      if (error instanceof SummaryResponseError) {
        const correction: ChatMsg = { role: 'system', content: '上一次摘要结果未通过校验：' + error.message + '\n请重新输出完整结果；只依据原材料，不添加事实。' };
        // 保持 assistant 预填位于末尾；仅携带稳定校验错误，不回灌原始响应或累积纠错消息。
        const hasPrefill = messages.at(-1)?.role === 'assistant';
        request = hasPrefill ? [...messages.slice(0, -1), correction, messages.at(-1)!] : [...messages, correction];
      }
      if (!isRetryable(error)) break;
      if (attempt < maxRetries) {
        console.log(`[棱镜宝书] 第 ${attempt + 1} 次尝试失败,重试:`, error instanceof Error ? error.message : String(error));
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/**
 * 单楼摘要。对外包一层,维护「当前在飞摘要」信号 currentRun,供生成拦截器 await(见 handleGenerationIntercept)。
 *  - currentRun 同步置为本次 promise → 拦截器在 GENERATION_STARTED(触发摘要)之后跑时已能读到它。
 *  - finally 里清回 null(只清自己,避免清掉后一次调用设的新 promise)。
 *  - 真正的请求/落盘在 runSummaryInner;它内部已 try/catch,promise 永不 reject → 拦截器 await 不会卡死。
 * 注:早退(busy/非 AI 楼等)也会经历「置 p → 立即 finally 清回 null」,只是 p 几乎瞬间 resolve,不构成有效在飞。
 */
interface RunSummaryOptions {
  initializeOpening?: boolean;
  replaceLeaf?: LeafExtra;
  checkResummary?: boolean;
  /** 内部启动屏障:摘要上下文准备完毕、即将调用 API 时触发。 */
  onRequestStart?: () => void;
  /** 预览模式(重新摘要先对比):结果解析校验通过后交给它,不落叶;由 applyFloorPreview 提交。 */
  onPrepared?: (pending: PendingFloorSummary) => void;
  /** 回复结束后立即摘要:这层随后被重抽、续写或编辑时只放弃写入、不报错,新内容会另行摘要。 */
  quietIfSourceChanged?: boolean;
  /** 重建记忆:替换叶子时不沿用 Horae 迁移来的状态(重建会按正文重新推算,沿用会重复累加) */
  rebuild?: boolean;
  /** 全部重新摘要的运行 id:写在新叶子上,中断后继续据此跳过已完成的楼层 */
  rebuildRun?: string;
}

/** 摘要期间聊天或这层正文变了(切聊天、重抽、续写、编辑),结果按旧内容写成,不能写入。 */
class SourceChangedError extends Error {}

/** 一次单楼摘要解析好、还没落叶的结果,以及提交前用来核对上下文的信息。 */
interface PendingFloorSummary {
  chat: STMessage[];
  aiFloor: number;
  delta: SummaryDelta & { summary: string };
  stateBefore: ReturnType<typeof deriveMemory>;
  /** 本楼之前状态的起点下标,提交前重算并和 stateKey 比较 */
  beforeIndex: number;
  /** 生成时「本楼之前状态」的指纹;只在预览模式记录 */
  stateKey: string;
  replaceLeaf?: LeafExtra;
  /** 回看原文补档案的结果(随叶子写入;重新摘要时沿用原叶子的结果) */
  enriched: NpcEnrichment[];
  /** 提交时要写的补档记录(请求过的角色才有) */
  enrichRecords: EnrichRecordUpdate[];
  /** 没有写入的更新:最后一次尝试中不合格而去掉的项、跳过的无效变量命令(提交后提示,并记在叶子上供楼层面板显示) */
  dropped: DroppedEvidence[];
  /** 重建记忆:不沿用迁移来的状态 */
  rebuild: boolean;
  /** 全部重新摘要的运行 id(落叶时写在叶子上) */
  rebuildRun?: string;
  /** 了解清单开启时请求里附带的上下文(k1/k2… 的顺序、名册);落叶时按它固化,关闭时为空 */
  knowledge?: SummaryKnowledgeContext;
  /** 聊天、来源正文、页码等没变才放行,否则抛错 */
  assertUnchanged: () => void;
}

/** 了解清单的摘要上下文:提示词里展示的条目(顺序即 k1/k2…)、本楼之前的名册和主角名。 */
interface SummaryKnowledgeContext {
  shown: MemKnowledge[];
  roster: string[];
  userName: string;
}

/**
 * 了解清单开启时,摘要请求只附相关角色的条目:主要角色、在场或同区域的角色、本楼正文提到的角色。
 * 单字名几乎每段正文都能命中,提到只认两个字以上的名字。
 */
function summaryKnowledgeContext(stateBefore: ReturnType<typeof deriveMemory>, floorText: string, userName: string): SummaryKnowledgeContext {
  const names = stateBefore.npcs.filter(n => {
    if (n.important) return true;
    const presence = classifyNpcPresence(n, stateBefore.scenes, stateBefore.state.location, stateBefore.state.locationPath);
    if (presence === 'present' || presence === 'nearby') return true;
    return Array.from(n.name.trim()).length >= 2 && npcMentioned(floorText, n.name, n.formerNames);
  }).map(n => n.name);
  return { shown: selectKnowledgeForSummary(stateBefore.knowledge, names), roster: stateBefore.npcs.map(n => n.name), userName };
}

export function runSummary(aiFloor: number, options: RunSummaryOptions = {}): Promise<void> {
  const issue = memoryWriteIssue();
  if (issue) { engineState.lastError = issue; return Promise.resolve(); }
  if (busy) return currentRun ?? Promise.resolve();
  const runId = ++summaryRunSeq;
  const chatId = getContext()?.getCurrentChatId?.() ?? '';
  const ownsFloorState = !!chatId && !busy && !currentRun;
  if (ownsFloorState) {
    floorBackfillOwnerRunId = runId;
    floorBackfillState.running = true;
    floorBackfillState.floor = aiFloor;
    floorBackfillState.chatId = chatId;
  }
  const p = runSummaryInner(aiFloor, options).finally(() => {
    const ownsCurrentRun = currentRun === p;
    if (ownsCurrentRun) currentRun = null;
    if (floorBackfillOwnerRunId === runId) {
      floorBackfillOwnerRunId = null;
      floorBackfillState.running = false;
      floorBackfillState.floor = null;
      floorBackfillState.chatId = '';
    }
  });
  currentRun = p;
  return p;
}

/**
 * 求某 AI 楼的「覆盖范围」(喂模型的上下文楼段):本 AI 楼 + 它前面紧邻的、尚未覆盖的(用户)楼层。
 * 碰到已覆盖楼或上一个 AI 楼即停。单楼与批量共用,保证两路径喂给模型的正文段一致。
 */
function floorTargets(chat: STMessage[], aiFloor: number, covered: Set<number>): number[] {
  const targets: number[] = [aiFloor];
  for (let i = aiFloor - 1; i >= 0; i--) {
    if (covered.has(i)) break;
    if (chat[i]?.extra?.bbs_omit) continue; // 番外楼:不把它正文并进摘要上下文(但不作屏障)
    if (isAiFloor(chat[i])) break; // 碰到上一个 AI 楼层就停
    if (chat[i]?.is_user && !chat[i].is_system) targets.unshift(i); // 系统通知不是待摘要正文。
  }
  return targets;
}

/** 重摘已有叶子时只看目标楼之前的覆盖状态,避免旧叶子挡掉自己的前置用户消息。 */
function coveredBeforeFloor(chat: STMessage[], floor: number): Set<number> {
  return coveredSet(chat.slice(0, Math.max(0, floor)));
}

/**
 * 按落叶口径整理一份结果,不写入:落叶和「重新摘要先对比」的预览共用,两边看到的是同一份东西。
 *  - 时间:优先读该楼正文 <bbs_start>/<bbs_end> 标签(权威锚点);缺的那端用 AI 补的兜底。
 *  - plans.update/resolve、lifeDetails 短序号 → 稳定 id:用传入的 stateBefore(本楼之前状态)的顺序翻译。
 */
function buildLeafParts(
  chat: STMessage[],
  aiFloor: number,
  delta: SummaryDelta,
  stateBefore: ReturnType<typeof deriveMemory>,
  knowledge?: SummaryKnowledgeContext,
): { text: string; delta: StoredDelta; timeStart?: string; timeEnd?: string; conflicts?: LeafConflict[] } {
  // 时间锚点:从该楼正文标签读起止(先裁剪到正文段,跳过思维链/状态栏里混入的同名标签)
  const tag = parseTimeRange(clampToTimeTags(chat[aiFloor].mes));

  // 未了结计划的有序列表:顺序即提示词里的 p1/p2…,用于把 update/resolve 短序号翻译成稳定 id
  const openPlansOrdered = stateBefore.plans.filter(p => p.status === 'open');
  // 生活小档案当前列表:顺序即提示词里的 d1/d2…,用于把 update/archive/remove 短序号翻译成稳定 id
  // 未结案信息差:顺序即提示词里的 s1/s2…;了解清单按请求时附带的 k1/k2…(功能关闭时不收)
  const storedDelta = finalizeDelta(delta, openPlansOrdered, stateBefore.lifeDetails, stateBefore.secrets.filter(s => s.status === 'open'), knowledge);

  // 时间起止:标签优先(与新剧情同源不漂移);标签缺的那端用 AI 补的 timeStart/timeEnd 兜底。
  const timeStart = tag.start || storyTimeValue(delta.timeStart);
  const timeEnd = tag.end || storyTimeValue(delta.timeEnd) || storyTimeValue(delta.time);
  // 状态当前时间(覆盖型):用结束时间(本段最后时刻);取不到则保留既有状态。
  if (timeEnd) storedDelta.time = timeEnd;
  else delete storedDelta.time; // 协议状态/空值不覆盖既有时钟。
  // 正文与记录的矛盾:解析时已校验过原句,这里只拷贝,状态从「待处理」开始
  const conflicts = delta.conflicts?.length ? delta.conflicts.map(c => ({ about: c.about, record: c.record, text: c.text })) : undefined;
  return { text: llmString(delta.summary), delta: storedDelta, timeStart, timeEnd, conflicts };
}

/** 叶子上与 AI 结果分开保存的部分:页面上的手动修改、Horae 迁移得到的状态、没写入的内容。 */
type LeafWithExtras = LeafExtra & { manualOps?: StoredDelta; migratedDelta?: StoredDelta; dropped?: DroppedEvidence[] };

/**
 * 把一份 AI delta 固化成叶子并落到某 AI 楼(单楼与批量共用,保证两路径落叶口径一致)。
 *  - 时间:优先读该楼正文 <bbs_start>/<bbs_end> 标签(权威锚点);缺的那端用 AI 补的兜底。
 *  - plans.update/resolve 短序号 → 稳定 id:用传入的 stateBefore(本楼之前状态)的未了结计划顺序翻译。
 *  - 物品净变动写进正文 <bbs_items> 旁注(基准 = stateBefore.items)。
 *  - 替换旧叶子时沿用旧叶子上单独保存的手动修改(manualOps)和迁移状态(migratedDelta),与补档结果同样处理;
 *    重建记忆时不沿用迁移状态(重建按正文重新推算,沿用会重复累加)。
 * 不做 recompute/flush/注入——由调用方在合适时机统一收尾(批量每楼完成后刷新)。
 */
function applyLeafForFloor(
  chat: STMessage[],
  aiFloor: number,
  delta: SummaryDelta,
  stateBefore: ReturnType<typeof deriveMemory>,
  replaceLeaf?: LeafExtra,
  extras: { enriched?: NpcEnrichment[]; dropped?: DroppedEvidence[]; rebuild?: boolean; rebuildRun?: string; knowledge?: SummaryKnowledgeContext } = {},
): void {
  if (!chat[aiFloor]) {
    throw new Error(`摘要没有保存：楼层 #${aiFloor} 已经不在了（可能在请求期间被删除）。`);
  }
  if (replaceLeaf && getLeaf(chat[aiFloor]) !== replaceLeaf) {
    throw new Error(`重新摘要没有保存：楼层 #${aiFloor} 的原摘要在请求期间被改动了。`);
  }
  const parts = buildLeafParts(chat, aiFloor, delta, stateBefore, extras.knowledge);
  const storedDelta = parts.delta;
  const { timeStart, timeEnd } = parts;

  const leaf: LeafWithExtras = {
    id: replaceLeaf?.id ?? makeLeafId(),
    text: parts.text,
    delta: storedDelta,
    timeStart,
    timeEnd,
    createdAt: replaceLeaf?.createdAt ?? Date.now(),
    // 记录生成时所在页码,供 leafValid 判定归属(翻到别页时不串扰);缺 swipe_id 按第一页 0
    swipe: replaceLeaf?.swipe ?? (typeof chat[aiFloor].swipe_id === 'number' ? chat[aiFloor].swipe_id : 0),
    v: 1,
  };
  if (parts.conflicts?.length) leaf.conflicts = parts.conflicts;
  if (extras.enriched?.length) leaf.enriched = extras.enriched;
  const previous = replaceLeaf as LeafWithExtras | undefined;
  if (previous?.manualOps && Object.keys(previous.manualOps).length) leaf.manualOps = previous.manualOps;
  if (!extras.rebuild && previous?.migratedDelta && Object.keys(previous.migratedDelta).length) leaf.migratedDelta = previous.migratedDelta;
  if (extras.dropped?.length) leaf.dropped = extras.dropped.map(d => ({ ...d }));
  // 单楼重新摘要沿用原标记:这一楼已经按当前提示词重新摘要过,继续全部重新摘要时不必再做
  const rebuildRun = extras.rebuildRun ?? previous?.rebuildRun;
  if (rebuildRun) leaf.rebuildRun = rebuildRun;
  if (replaceLeaf) invalidateSummaryAncestors(replaceLeaf.id);
  writeCurrentLeaf(chat[aiFloor], leaf);
  clearSummaryFailure(chat[aiFloor]);
  // 叶子正文/摘要已变 → 召回读到的向量内容会变,立即失效召回缓存(防重生成/翻页复用旧召回)。
  // 例外:仍发全文的回复(保留窗口内)新写下的摘要。窗口内的摘要不参与召回,记着的结果里不会有它;
  // 每一轮照常为上一条回复写的那条就是这种,这里作废的话,发消息后的头一次重新生成、翻页总要把召回整个重跑。
  // (它带来的名册、在场人物变化只影响关键词一路和在场加权的排序,不为此重新召回。)
  // 改写已有的摘要、给窗口外的楼层补写的摘要照旧作废。窗口按写下这一刻的聊天算:新回复已经在写时会偏后一条,
  // 「保留最近 AI 消息数」很小时上一条回复可能因此算作窗口外而作废,只是少省一次召回。
  if (replaceLeaf || aiFloor < resolveKeepStart(withoutRegeneratingTail(chat))) invalidateRecallCache();
  if (replaceLeaf) dropRecallInjection();

  if (!apiSettings.summaryOnlyMode) {
    // 把本楼物品净变动写进正文 </bbs_end> 之后(<bbs_items> 旁注,正则隐藏、不进副API摘要)。
    // 用 stateBefore.items(本楼之前的物品)作基准算 from→to;无变动则只清旧块。
    const changes = itemChangesOf(storedDelta, stateBefore.items, timeEnd || timeStart || '');
    let mes = writeItemLogTag(chat[aiFloor].mes, fmtItemLogInline(changes));
    // 自定义变量净变动同样写进正文 <bbs_vars>(紧随物品块,正则隐藏、不进副API摘要),
    // 让窗口内全文楼层的主模型看到「本楼已改过这些变量」,防重复改(与物品旁注同机制)。
    mes = writeVarLogTag(mes, fmtVarOpsInline(storedDelta.varOps));
    setMessageText(chat[aiFloor], mes);
  }
}

/**
 * 清洗后没有故事正文的楼层(只有状态栏、时间标签、思考或旁注)不请求 AI,会一直待摘要。
 * 不自动写空摘要:正文可能是被自定义剔除标签等规则清洗掉的,自动写空会把真有剧情的楼隐藏起来。
 */
export function noStoryBodyMessage(floors: number[]): string {
  const list = floors.map(f => '#' + f).join('、');
  const one = floors.length === 1;
  return `楼层 ${list} 清洗后没有故事正文（只有状态栏、时间标签、思考或旁注），没有请求 AI，${one ? '这一楼' : '这些楼层'}会一直待摘要。`
    + `处理方法：编辑${one ? '这层' : '这些楼层'}的正文；或在摘要页「未摘要楼层」中点「标为番外」跳过（也可在「设置 → 基本设置」启用楼层面板后，在该楼点番外键）；或删除${one ? '这一楼' : '这些楼层'}。`;
}

/** 这一楼清洗后是否还有故事正文(未摘要楼层列表据此给出「标为番外」)。 */
export function floorHasStoryBody(floor: number): boolean {
  const m = getContext()?.chat?.[floor];
  return !!m && typeof m.mes === 'string' && hasStoryBody(m.mes);
}

/**
 * 单楼摘要的「纯工作」部分:发请求 + 解析 + 落叶 + 刷新派生/注入。
 * **不管理 busy / 不做守卫 / 不触发 checkResummary**——由调用方(runSummaryInner 或批量回退)负责。
 * 失败(请求报错 / JSON 无效)直接抛出,调用方决定如何处理。
 */
async function summarizeFloorWork(
  chat: STMessage[],
  aiFloor: number,
  sender: Sender,
  options: Pick<RunSummaryOptions, 'replaceLeaf' | 'onRequestStart' | 'initializeOpening' | 'onPrepared' | 'rebuild' | 'rebuildRun'> = {},
): Promise<void> {
  const ctx = getContext();
  if (!ctx) throw new Error('酒馆上下文还没准备好。');
  if (!chat[aiFloor]) {
    throw new Error(`楼层 #${aiFloor} 已经不在了（可能在请求期间被删除）。`);
  }

  const covered = options.replaceLeaf ? coveredBeforeFloor(chat, aiFloor) : coveredSet(chat);
  const targets = floorTargets(chat, aiFloor, covered);
  if (!hasStoryBody(chat[aiFloor].mes)) throw new Error(noStoryBodyMessage([aiFloor]));
  if (options.initializeOpening) {
    const metadata = ctx.chatMetadata;
    const chatId = ctx.getCurrentChatId?.();
    await ensureOpeningStoryTime();
    if (getContext()?.chat !== chat || getContext()?.chatMetadata !== metadata || getContext()?.getCurrentChatId?.() !== chatId) {
      throw new Error('设定开场时间时聊天切换了，这次没有请求摘要。');
    }
  }
  const content = renderMessages(chat, targets, ctx.name1, ctx.name2);
  const requestChatId = ctx.getCurrentChatId?.();
  const requestMetadata = ctx.chatMetadata;
  const requestInitialTime = initialStoryTime();
  const sources = targets.map(i => ({ i, message: chat[i], text: chat[i].mes, swipe: chat[i].swipe_id }));
  const assertUnchanged = () => {
    const issue = memoryWriteIssue() || legacyLeafIssue(chat[aiFloor]?.extra?.bbs_leaf, chat[aiFloor]);
    if (issue) throw new Error(issue);
    if (getContext()?.chat !== chat || getContext()?.chatMetadata !== requestMetadata || getContext()?.getCurrentChatId?.() !== requestChatId || initialStoryTime() !== requestInitialTime ||
        sources.some(s => chat[s.i] !== s.message || s.message.mes !== s.text || s.message.swipe_id !== s.swipe)) {
      throw new SourceChangedError('摘要期间聊天或这层正文发生变化，结果没有写入，请重新摘要。');
    }
  };

  // 两端标签齐才算「有标签」,提示词据此免去 AI 算时间。
  const tag = parseTimeRange(clampToTimeTags(chat[aiFloor].mes));
  const hasTimeTags = !!(tag.start && tag.end);

  // 截止到「被分析楼段之前」的状态与历史(不泄漏未来:重摘早期楼时排除其后叶子)
  const beforeIndex = targets[0];
  const stateBefore = deriveMemory(chat, beforeIndex);
  const history = renderHistoryNodes(selectHistoryNodesBefore(memory.summaries, chat, beforeIndex));

  assertUnchanged();
  const worldInfo = await fetchWorldInfo(chat, targets, ctx.name1, ctx.name2);
  assertUnchanged();
  const charCard = fetchCharCard();
  const persona = fetchUserPersona();

  const openPlansOrdered = stateBefore.plans.filter(p => p.status === 'open');
  const priorTime = latestStoryTime(chat.slice(0, beforeIndex)) || storyTimeValue(stateBefore.state.time);
  const fictionalOpening = !priorTime && !!initialStoryTime() && ctx.chatMetadata?.[INITIAL_TIME_ORIGIN_KEY] === 'fictional';
  // 本楼正文(不含段落编号):判断角色是否在本楼被提到(名册简列、回看原文补档案都用它)
  const floorText = targets.map(i => cleanBody(chat[i].mes)).join('\n');
  // 了解清单:设置里开启才附规则、字段和相关角色的清单;关闭时请求里没有任何相关文字,模型输出也不收
  const knowledge = apiSettings.injection.knowledge ? summaryKnowledgeContext(stateBefore, floorText, ctx.name1) : undefined;
  const prompt = buildSummaryPrompt({
    user: ctx.name1,
    char: ctx.name2,
    time: priorTime || initialStoryTime(),
    timeIsFictional: fictionalOpening,
    location: stateBefore.state.location,
    sceneFocus: stateBefore.state.sceneFocus,
    lifeDetails: stateBefore.lifeDetails,
    protagonist: stateBefore.protagonist,
    items: stateBefore.items.map(i => ({ name: i.name, qty: i.qty, desc: i.desc, carried: i.carried, location: i.location })),
    itemLog: stateBefore.itemLog,
    scenes: stateBefore.scenes.map(s => ({ path: s.path, desc: s.desc })),
    npcs: stateBefore.npcs.map(n => {
      // 在场标记按「本楼之前」的状态算,要 AI 逐个对照做离场/归场对账(与注入端同一权威判定)
      const presence = classifyNpcPresence(n, stateBefore.scenes, stateBefore.state.location, stateBefore.state.locationPath);
      // NPC 本楼前不在场、本楼正文也没提到时只给一行;主要角色、在场/同区域、被提到的保留完整档案(外貌、身份是整段覆盖,模型要看到旧值)
      const brief = !n.important && (presence === 'absent' || presence === 'unknown') && !npcMentioned(floorText, n.name, n.formerNames);
      return { name: n.name, gender: n.gender, age: n.age, ageTime: n.ageTime, relation: n.relation, affinityInner: n.affinityInner, affinityOuter: n.affinityOuter, affinityNote: n.affinityNote, ties: n.ties, intimacy: n.intimacy, title: n.title, personality: n.personality, important: n.important, desc: n.desc, outfit: n.outfit, condition: n.condition, follow: n.follow, location: n.location, locationStale: n.locationStale, lastKnownLocation: n.lastKnownLocation,
        formerNames: n.formerNames, presence, ...(brief ? { brief: true } : {}) };
    }),
    openPlans: openPlansOrdered.map(p => ({ kind: p.kind, content: p.content, createdTime: p.createdTime, targetTime: p.targetTime })),
    // 未结案信息差:顺序即 s1/s2…(与 finalizeDelta 翻译稳定 id 同口径)
    secrets: stateBefore.secrets.filter(s => s.status === 'open').map(s => ({ content: s.content, knownBy: s.knownBy, unaware: s.unaware })),
    // 了解清单:顺序即 k1/k2…(落叶时按同一份上下文固化)
    knowledge: knowledge?.shown,
    // 近期已完成计划:与注入端同口径,截止点用本楼之前的状态(不泄漏未来)
    resolvedPlans: selectRecentResolvedPlans(stateBefore.plans, apiSettings.recentResolvedPlansCount),
    history,
    content,
    hasTimeTags,
    // 自定义变量:当前状态取本楼之前(不泄漏未来);含义+规则各合并三层(副API两段都要)
    varsState: stateBefore.vars,
    varsMeaning: (['global', 'char', 'chat'] as const).map(t => memory.varTemplates[t].meaning.trim()).filter(Boolean).join('\n\n'),
    varsRule: (['global', 'char', 'chat'] as const).map(t => memory.varTemplates[t].rule.trim()).filter(Boolean).join('\n\n'),
  }, { contentBoundary: sender.contentBoundary });

  const builtin = usesBuiltinSummary();
  const { checklist, prefill } = buildSummaryThinking(ctx.name1, !!knowledge, hasTimeTags);
  // 越稳定的越靠前:任务说明、规则、角色卡、主角设定在同一个聊天里基本不变;世界书按本楼内容激活、每楼不同,
  // 排在它们后面。这样支持前缀缓存的服务商能复用前面那段两三万字的规则,批量补摘省钱也更快。
  const messages: ChatMsg[] = [];
  const jb = taskContextPrompt();
  if (jb) messages.push({ role: 'system', content: jb });
  messages.push({ role: 'system', content: prompt.system });
  if (charCard) messages.push({ role: 'system', content: buildCharCardSystem(charCard) });
  if (persona) messages.push({ role: 'system', content: buildPersonaSystem(persona) });
  if (worldInfo) messages.push({ role: 'system', content: buildWorldInfoSystem(worldInfo) });
  messages.push(
    { role: 'user', content: prompt.user },
    { role: 'system', content: checklist },
    { role: 'assistant', content: prefill },
  );
  assertUnchanged();
  options.onRequestStart?.();
  // 最后一次尝试时,不合格的更新只去掉这几项、照常保存其余内容(见 parseSummaryResponse);无效的变量命令任何一次都只跳过
  let dropped: DroppedEvidence[] = [];
  let skipped: DroppedEvidence[] = [];
  const openSecrets = stateBefore.secrets.filter(s => s.status === 'open');
  const diagnostic = startSummaryDiagnostic(sender, 'floor', {
    floors: [aiFloor],
    targets: targets.length,
    texts: () => ({ raw: sources.map(s => s.text), cleaned: sources.map(s => cleanBody(s.text)) }),
    inputs: () => ({ card: charCard, persona, worldInfo }),
  });
  const delta = await sendAndParse(request => { diagnostic.begin(); assertUnchanged(); return diagnostic.sent(sender.send(request, diagnostic.request(request))); }, messages, diagnostic.parse((raw, finalAttempt) => {
    if (extractJsonObject(raw) === null) {
      const unfinished = unfinishedReply(raw);
      if (unfinished) throw unfinished;
    }
    skipped = [];
    const d = parseSummaryResponse(raw, {
      builtin,
      sourceContent: content,
      sourceTexts: targets.map(i => cleanBody(chat[i].mes)),
      npcRoster: stateBefore.npcs.map(n => n.name),
      userName: ctx.name1,
      finalize: value => finalizeDelta(value, openPlansOrdered, stateBefore.lifeDetails, openSecrets, knowledge),
      refCounts: { plans: openPlansOrdered.length, lifeDetails: stateBefore.lifeDetails.length, secrets: openSecrets.length },
      ...(knowledge ? { knowledge: { shown: knowledge.shown.length } } : {}),
      onSkipped: list => { skipped = list; },
      ...(finalAttempt ? { onDroppedEvidence: (list: DroppedEvidence[]) => { dropped = list; } } : {}),
    });
    if (initialStoryTime()) {
      // 只补缺失端点，不能把后续楼层的完整日期降为正文中的“夜晚”等时段。
      // 只有尚无历史叶子的真正新开场，明确原文才可纠正模型照抄的虚构默认值。
      const newOpening = fictionalOpening && aiFloor === chat.findIndex(isAiFloor) && !chat.some(m => m.extra?.bbs_leaf);
      const explicit = newOpening ? explicitOpeningTime(chat[aiFloor].mes) : undefined;
      const modelStart = storyTimeValue(d.timeStart);
      const modelEnd = storyTimeValue(d.timeEnd) || storyTimeValue(d.time);
      const start = tag.start || (explicit && modelStart === initialStoryTime() ? explicit : modelStart);
      const end = tag.end || (explicit && modelEnd === initialStoryTime() ? explicit : modelEnd);
      // 一端缺失优先沿用另一端，不推测额外时长；两端都缺才使用原文/统一基准。
      d.timeStart = start || end || explicit || priorTime || initialStoryTime();
      d.timeEnd = end || start || explicit || priorTime || initialStoryTime();
    }
    // 字数要求只写在提示词里;写超了照常保存,这里只把字数记进日志方便排查。
    console.log('[棱镜宝书] 摘要校验通过:', { floor: aiFloor, chars: Array.from(d.summary).length, ...(builtin ? { target: summaryMaxChars() } : {}), fields: Object.keys(d) });
    return d;
  })).catch((error: unknown) => {
    if (error instanceof SourceChangedError) throw error;
    if (error instanceof SummaryResponseError) {
      // 只标记解析失败：尚未进入 applyLeafForFloor，不把提交后的其他故障说成未保存。
      throw new SummaryResponseError('楼层 #' + aiFloor + ' 摘要未保存（该楼已有记录保持不变）。' + error.message);
    }
    throw failureFor(error, `楼层 #${aiFloor} 摘要未完成`, sender);
  }).catch((error: unknown) => { throw error instanceof SourceChangedError ? error : diagnostic.attach(error); });
  assertUnchanged();

  // 回看原文补档案:主摘要解析之后、写入叶子之前。本楼新增或被提到、档案缺外貌/身份/性别的角色,
  // 到建档之前的原文里检索并发一个小请求;失败不影响本楼摘要,只在提交时记下状态。
  // 重新摘要(含先对比)只沿用原叶子的补档结果,不发新请求;设置里关闭时同样只沿用、不请求。
  const parts = buildLeafParts(chat, aiFloor, delta, stateBefore, knowledge);
  // 替换旧叶子时,它单独保存的手动修改和迁移状态会沿用到新叶子(见 applyLeafForFloor),这里一并算进本楼之后的状态:
  // 手动新增的角色才认得出,原来的补档结果不会因为「新结果里没有这个角色」而被丢掉。重建不沿用迁移状态。
  const previous = options.replaceLeaf;
  const after = deriveAfterDelta(stateBefore, parts.delta, {
    time: parts.timeEnd || parts.timeStart || '', floor: aiFloor,
    migratedDelta: options.rebuild ? undefined : previous?.migratedDelta,
    manualOps: previous?.manualOps,
  });
  const enrichPlan = planAutoEnrichment({
    chat, aiFloor, beforeIndex, before: stateBefore, after, floorText,
    replaceLeaf: options.replaceLeaf, charName: ctx.name2,
    record: readEnrichRecord(ctx.chatMetadata as Record<string, unknown> | undefined),
    allowRequests: apiSettings.npcEnrichAuto,
  });
  const enrichment = await runAutoEnrichment(enrichPlan, aiFloor, request => { assertUnchanged(); return sender.send(request); },
    { user: ctx.name1, char: ctx.name2, contentBoundary: sender.contentBoundary });
  assertUnchanged();

  const pending: PendingFloorSummary = {
    chat, aiFloor, delta, stateBefore, beforeIndex,
    stateKey: options.onPrepared ? JSON.stringify(stateBefore) : '',
    replaceLeaf: options.replaceLeaf,
    enriched: enrichment.entries,
    enrichRecords: enrichment.records,
    dropped: [...dropped, ...skipped],
    rebuild: !!options.rebuild,
    ...(options.rebuildRun ? { rebuildRun: options.rebuildRun } : {}),
    knowledge,
    assertUnchanged,
  };
  // 预览模式:交出结果就停,不落叶;用户选「用新的」后由 applyFloorPreview 提交。
  if (options.onPrepared) { options.onPrepared(pending); return; }
  commitFloorSummary(pending);
}

/**
 * 摘要已保存、但有几项更新没有写入时的提示:哪几项、为什么、原记录不变,以及改法。
 * 只有跳过的无效变量命令时,说明跳过了几条。
 */
export function droppedNotice(floor: number, dropped: DroppedEvidence[], userName = getContext()?.name1?.trim() || '主角'): string {
  const items = dropped.map(d => { const { what, why } = describeDropped(d, userName); return `${what}（${why}）`; });
  const shown = items.slice(0, 5).join('；') + (items.length > 5 ? `；另有 ${items.length - 5} 项` : '');
  if (dropped.every(d => d.kind === 'vars')) {
    return `楼层 #${floor} 的摘要已保存。${dropped.map(d => describeDropped(d, userName).why).join('；')}。`;
  }
  return `楼层 #${floor} 的摘要已保存，以下 ${items.length} 项更新没有写入，原记录保持不变：${shown}。需要时可在「角色」「物品」等页手动修改，或在楼层面板重新生成本楼摘要。`;
}

/** 落叶并刷新派生/注入/落盘/向量;提交前再核对一次聊天和这层正文没变。 */
function commitFloorSummary(p: PendingFloorSummary): void {
  p.assertUnchanged();
  applyLeafForFloor(p.chat, p.aiFloor, p.delta, p.stateBefore, p.replaceLeaf, { enriched: p.enriched, dropped: p.dropped, rebuild: p.rebuild, rebuildRun: p.rebuildRun, knowledge: p.knowledge });
  engineState.lastRunAt = Date.now();
  // 补档记录随叶子一起提交:预览后选「保留现在的」时不写,之后仍可再补
  writeEnrichRecords(p.enrichRecords);
  if (p.dropped.length) {
    const notice = droppedNotice(p.aiFloor, p.dropped);
    console.log('[棱镜宝书]', notice, p.dropped);
    toast(notice, 'warning');
  }

  // 立刻反映到派生与注入;落盘走防抖(隐藏由收尾的 syncWindowHiddenState 统一负责)
  recomputeDerived();
  refreshInjection();
  scheduleLeafFlush();
  scheduleVectorIndex(); // 新叶子 → 防抖同步进向量库(失败静默,不影响摘要)
}

async function runSummaryInner(aiFloor: number, options: RunSummaryOptions = {}): Promise<void> {
  if (!engineActiveHere()) { console.log('[棱镜宝书] runSummary 早退:插件总开关关闭或当前角色被排除'); return; }
  if (busy) { console.log('[棱镜宝书] runSummary 早退:busy'); return; }
  const sender = resolveSender('summary');
  if ('error' in sender) {
    markSummaryFailed(getContext()?.chat?.[aiFloor]);
    engineState.lastError = sender.error;
    console.log('[棱镜宝书] runSummary 早退:', sender.error);
    return;
  }
  const ctx = getContext();
  if (!ctx) return;
  const chat = ctx.chat ?? [];
  if (!isAiFloor(chat[aiFloor])) { console.log('[棱镜宝书] runSummary 早退:非 AI 楼', aiFloor); return; }
  if (options.replaceLeaf && getLeaf(chat[aiFloor]) !== options.replaceLeaf) {
    engineState.lastError = `重新摘要没有进行：楼层 #${aiFloor} 的原摘要已经变了。`;
    return;
  }
  // 旧摘要没有记录分页、这一楼又不在第一页:不能确定旧摘要属于哪一页,不摘要也不覆盖(翻回第一页即恢复)
  if (!options.replaceLeaf && legacyLeafIssue(chat[aiFloor]?.extra?.bbs_leaf, chat[aiFloor])) {
    markSummaryFailed(chat[aiFloor]);
    engineState.lastError = `楼层 #${aiFloor} 的旧摘要没有记录分页，不能确定属于当前哪一页，这一页不摘要、不注入，也不覆盖旧摘要；翻回第一页即恢复。`;
    engineState.lastFailure = null;
    return;
  }
  console.log('[棱镜宝书] runSummary 即将发请求,', sender.label);

  const source = chat[aiFloor], swipe = source.swipe_id;
  busy = true;
  engineState.running = true;
  engineState.lastError = '';
  try {
    await summarizeFloorWork(chat, aiFloor, sender, options);
    // 摘要积累到阈值则触发总结
    if (options.checkResummary !== false) await checkResummary();
  } catch (e) {
    if (options.quietIfSourceChanged && e instanceof SourceChangedError) console.log('[棱镜宝书] 摘要期间这层正文已变化,放弃写入,新内容另行摘要:', aiFloor);
    else {
      if (!(e instanceof SourceChangedError) && chat[aiFloor] === source && source.swipe_id === swipe) markSummaryFailed(source);
      recordFailure(e);
    }
  } finally {
    busy = false;
    engineState.running = false;
  }
}

/* ============ 批量补摘/全部重新摘要 ============ */

/** 批量补摘选项 */
export interface BatchBackfillOpts {
  /** 待补摘的 AI 楼层(由旧到新);省略则取当前所有待摘 AI 楼 */
  floors?: number[];
  /** 显式重建：也重新摘要已有叶子，失败保留该楼旧数据。 */
  regenerate?: boolean;
  /**
   * 全部重新摘要的运行记录(隐含 regenerate):只处理范围内还没有本次标记的楼层,每楼写完在叶子上标记运行 id;
   * 开始时写进 chatMetadata,范围内全部完成后删除。floors 此时不用。
   */
  rebuildRun?: RebuildRun;
  /**
   * 较早楼层合并摘要:最近 batchFullRecent 层仍逐层完整摘要;更早的待摘楼层每 batchMaxFloors 层左右
   * 合并为一次请求,只写摘要和时间。只用于补摘,重建时忽略。
   */
  lite?: boolean;
}

/** 批量结果汇总 */
export interface BatchBackfillResult {
  /** 成功落叶的楼数 */
  done: number;
  /** 计划处理的总楼数 */
  total: number;
  /** 是否因取消提前结束 */
  cancelled: boolean;
}

/** 批量补摘的一步:一次合并请求(lite,若干层)或一层逐层完整摘要。 */
export interface BatchStep {
  lite: boolean;
  floors: number[];
}

/** 批量补摘计划:按楼层先后排列的步骤,以及合并与逐层各占多少。 */
export interface BatchPlan {
  steps: BatchStep[];
  /** 合并请求覆盖的楼层数 */
  liteFloors: number;
  /** 合并请求次数 */
  liteSteps: number;
  /** 逐层完整摘要的楼层数 */
  fullFloors: number;
}

/** 少于这么多层的连续待摘楼层(多为中间漏摘的洞)仍逐层完整摘要,不合并。 */
const LITE_MIN_RUN = 3;

/** chatMetadata 里全部重新摘要的运行记录键。 */
export const REBUILD_RUN_KEY = 'prism_book_rebuild_run';

/**
 * 一次全部重新摘要:范围是开始时选定的起始楼层到开始时最后一个可处理的楼层(含)。之后新产生的楼层照常自动摘要,
 * 不算进这次。每楼成功后叶子带上 id(LeafExtra.rebuildRun),中断后继续只处理范围内还没有这个标记的楼层。
 */
export interface RebuildRun {
  id: string;
  startFloor: number;
  endFloor: number;
  startedAt: number;
}

/** 运行记录变化时加一,界面据此刷新进度(chatMetadata 不是响应式数据)。 */
export const rebuildRunState = reactive({ rev: 0 });

/** 读运行记录;没有或格式不对时返回 null,不改动原数据。 */
export function readRebuildRun(meta: Record<string, unknown> | undefined = getContext()?.chatMetadata as Record<string, unknown> | undefined): RebuildRun | null {
  const raw = meta?.[REBUILD_RUN_KEY];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const floor = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;
  if (typeof r.id !== 'string' || !r.id || !floor(r.startFloor) || !floor(r.endFloor) || r.startFloor > r.endFloor) return null;
  return { id: r.id, startFloor: r.startFloor, endFloor: r.endFloor, startedAt: typeof r.startedAt === 'number' ? r.startedAt : 0 };
}

/** 写入或删除(run=null)运行记录并保存聊天元数据。meta 须是这次运行所属聊天的元数据。 */
function writeRebuildRun(meta: Record<string, unknown>, run: RebuildRun | null): void {
  if (run) meta[REBUILD_RUN_KEY] = { ...run };
  else delete meta[REBUILD_RUN_KEY];
  rebuildRunState.rev++;
  if (getContext()?.chatMetadata === meta) getContext()?.saveMetadataDebounced?.();
}

/**
 * 全部重新摘要会处理的楼层(由旧到新):AI 楼,跳过继承种子、导入旧总结覆盖的楼层、无法确定分页归属的旧摘要,
 * 以及清洗后没有故事正文的楼层(保留原摘要)。记忆受保护时为空。
 */
export function rebuildableFloors(chat: STMessage[] = getContext()?.chat ?? []): number[] {
  if (getContext()?.chat === chat && memoryWriteIssue()) return [];
  const imported = importedHistoryRanges();
  const out: number[] = [];
  chat.forEach((m, i) => {
    if (!isAiFloor(m) || getLeaf(m)?.seed || floorInImportedRanges(i, imported) || legacyLeafIssue(m?.extra?.bbs_leaf, m)) return;
    if (hasStoryBody(m.mes)) out.push(i);
  });
  return out;
}

/** 这一楼当前显示的回复是否已由这次运行重新摘要(翻页、重抽后不算)。 */
function rebuiltIn(m: STMessage | undefined, runId: string): boolean {
  return leafValid(m) && getLeaf(m)?.rebuildRun === runId;
}

/** 全部重新摘要的进度:范围内可处理的楼层数、已完成数和下一个要处理的楼层(全部完成为 null)。 */
export interface RebuildProgress {
  run: RebuildRun;
  total: number;
  done: number;
  next: number | null;
}

/** 按运行记录和叶子标记算进度;没有记录时返回 null。 */
export function rebuildProgress(
  chat: STMessage[] = getContext()?.chat ?? [],
  meta: Record<string, unknown> | undefined = getContext()?.chatMetadata as Record<string, unknown> | undefined,
): RebuildProgress | null {
  const run = readRebuildRun(meta);
  if (!run) return null;
  let done = 0;
  let next: number | null = null;
  const floors = rebuildableFloors(chat).filter(f => f >= run.startFloor && f <= run.endFloor);
  for (const f of floors) {
    if (rebuiltIn(chat[f], run.id)) done++;
    else if (next === null) next = f;
  }
  return { run, total: floors.length, done, next };
}

/** 新开一次全部重新摘要时要处理的楼层:from 起(不填为第一个可处理的楼层)的全部可处理楼层。 */
export function rebuildPlanFloors(from?: number, chat: STMessage[] = getContext()?.chat ?? []): number[] {
  const floors = rebuildableFloors(chat);
  return from === undefined ? floors : floors.filter(f => f >= from);
}

/**
 * 新开一次全部重新摘要:从 from(不填为第一个可处理的楼层;不是可处理的楼层时从它之后的第一个开始)
 * 到当前最后一个可处理的楼层。原有的未完成记录被替换。
 */
export function startRebuild(from?: number): Promise<BatchBackfillResult> {
  const floors = rebuildPlanFloors(from);
  if (!floors.length) return Promise.resolve({ done: 0, total: 0, cancelled: false });
  const id = 'rb-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
  return batchBackfill({ rebuildRun: { id, startFloor: floors[0], endFloor: floors[floors.length - 1], startedAt: Date.now() } });
}

/** 继续未完成的全部重新摘要:只处理范围内还没有本次标记的楼层。没有记录时什么也不做。 */
export function continueRebuild(): Promise<BatchBackfillResult> {
  const run = readRebuildRun();
  if (!run) return Promise.resolve({ done: 0, total: 0, cancelled: false });
  return batchBackfill({ rebuildRun: run });
}

/** 结束未完成的全部重新摘要:只删运行记录,已有摘要不变。正在处理或记忆受保护时不删,返回 false。 */
export function discardRebuildRun(): boolean {
  const meta = getContext()?.chatMetadata as Record<string, unknown> | undefined;
  if (busy || !meta || memoryWriteIssue()) return false;
  if (readRebuildRun(meta)) writeRebuildRun(meta, null);
  return true;
}

/** 某 AI 楼送去摘要的原文字数(含它前面的用户发言),用于给合并请求分组。 */
function floorSourceChars(chat: STMessage[], floor: number): number {
  let chars = cleanBody(chat[floor]?.mes ?? '').length;
  for (let i = floor - 1; i >= 0; i--) {
    const m = chat[i];
    if (m?.extra?.bbs_omit) continue;
    if (isAiFloor(m)) break;
    if (m?.is_user && !m.is_system) chars += cleanBody(m.mes).length;
  }
  return chars;
}

/**
 * 排出批量补摘的步骤。lite=false 时每层一步(原来的逐层补摘)。
 * lite=true 时:最近 fullRecent 层 AI 回复中的待摘楼层逐层完整摘要;更早的待摘楼层合并请求——
 * 只合并相邻的待摘楼层(中间隔着已有摘要的楼层就另起一组),每组不超过 maxFloors 层、原文约 maxChars 字,
 * 一段连续楼层按组数均分,免得最后剩下零星一两层。少于 LITE_MIN_RUN 层的零散缺口仍逐层摘要。
 */
export function planBatchBackfill(
  chat: STMessage[],
  floors: number[],
  opts: { lite?: boolean; fullRecent?: number; maxFloors?: number; maxChars?: number } = {},
): BatchPlan {
  const sorted = [...new Set(floors)].sort((a, b) => a - b);
  const fullSteps = (list: number[]): BatchStep[] => list.map(f => ({ lite: false, floors: [f] }));
  if (!opts.lite) return { steps: fullSteps(sorted), liteFloors: 0, liteSteps: 0, fullFloors: sorted.length };
  const fullRecent = normalizeBatchFullRecent(opts.fullRecent ?? apiSettings.batchFullRecent);
  const maxFloors = normalizeBatchMaxFloors(opts.maxFloors ?? apiSettings.batchMaxFloors);
  const maxChars = Math.max(500, opts.maxChars ?? apiSettings.batchMaxChars);
  const ai: number[] = [];
  for (let i = 0; i < chat.length; i++) if (isAiFloor(chat[i])) ai.push(i);
  const aiPos = new Map(ai.map((f, i) => [f, i]));
  // 从倒数第 fullRecent 层 AI 回复起逐层完整摘要
  const recentStart = fullRecent <= 0 ? Number.POSITIVE_INFINITY : fullRecent >= ai.length ? -1 : ai[ai.length - fullRecent];
  const runs: number[][] = [];
  for (const f of sorted.filter(x => x < recentStart)) {
    const run = runs[runs.length - 1];
    if (run && aiPos.get(f) === (aiPos.get(run[run.length - 1]) ?? -2) + 1) run.push(f);
    else runs.push([f]);
  }
  const steps: BatchStep[] = [];
  let liteSteps = 0;
  let liteFloors = 0;
  for (const run of runs) {
    if (run.length < LITE_MIN_RUN) { steps.push(...fullSteps(run)); continue; }
    const target = Math.ceil(run.length / Math.ceil(run.length / maxFloors));
    let group: number[] = [];
    let chars = 0;
    const flush = () => { steps.push({ lite: true, floors: group }); liteSteps++; liteFloors += group.length; group = []; chars = 0; };
    for (const f of run) {
      const size = floorSourceChars(chat, f);
      if (group.length && (group.length >= target || chars + size > maxChars)) flush();
      group.push(f);
      chars += size;
    }
    if (group.length) flush();
  }
  steps.push(...fullSteps(sorted.filter(x => x >= recentStart)));
  return { steps, liteFloors, liteSteps, fullFloors: sorted.length - liteFloors };
}

/** 批量按楼序处理;逐层完整摘要每楼提交后才构造下一楼状态,合并请求每组提交后再排下一组;失败立即停止。 */
export function batchBackfill(opts: BatchBackfillOpts = {}): Promise<BatchBackfillResult> {
  const issue = memoryWriteIssue();
  if (issue) { engineState.lastError = issue; return Promise.resolve({ done: 0, total: 0, cancelled: false }); }
  if (busy) return Promise.resolve({ done: 0, total: 0, cancelled: false });
  const result = batchBackfillWork(opts);
  const tracked = result.then(() => {}, () => {}).finally(() => {
    if (currentRun === tracked) currentRun = null;
  });
  currentRun = tracked;
  return result;
}

async function batchBackfillWork(opts: BatchBackfillOpts): Promise<BatchBackfillResult> {
  if (!engineActiveHere()) return { done: 0, total: 0, cancelled: false };
  if (busy) return { done: 0, total: 0, cancelled: false };
  const sender = resolveSender('summary');
  if ('error' in sender) {
    engineState.lastError = sender.error;
    return { done: 0, total: 0, cancelled: false };
  }
  const ctx = getContext();
  if (!ctx) return { done: 0, total: 0, cancelled: false };
  const chat = ctx.chat ?? [];
  const run = opts.rebuildRun;
  const regenerate = !!opts.regenerate || !!run;
  const meta = ctx.chatMetadata as Record<string, unknown> | undefined;
  const jobName = regenerate ? '全部重新摘要' : '批量补摘';

  // 目标楼层:显式传入则过滤成「当前确实待摘的 AI 楼」(防陈旧),否则取全部待摘
  // 重建跳过继承种子、导入历史覆盖的楼层,以及无法确定分页归属的旧摘要(不覆盖)
  const pending = new Set(regenerate
    ? chat.map((m, i) => isAiFloor(m) && !getLeaf(m)?.seed && !importedHistoryCovers(i) && !legacyLeafIssue(m?.extra?.bbs_leaf, m) ? i : -1).filter(i => i >= 0)
    : pendingAiFloors(chat));
  // 全部重新摘要:范围内可处理的楼层里,只做还没有本次标记的
  const runFloors = run ? rebuildableFloors(chat).filter(f => f >= run.startFloor && f <= run.endFloor) : [];
  const requested = run
    ? runFloors.filter(f => !rebuiltIn(chat[f], run.id))
    : [...new Set(opts.floors ?? [...pending])].filter(f => pending.has(f)).sort((a, b) => a - b);
  // 清洗后没有故事正文的楼层不请求 AI:补摘时跳过并在结束后说明改法(重建时保留原摘要)
  const bodyless = requested.filter(f => !hasStoryBody(chat[f].mes));
  const floors = requested.filter(f => hasStoryBody(chat[f].mes));
  const total = floors.length;
  const queued = new Map(floors.map(f => [f, { message: chat[f], text: chat[f].mes, swipe: chat[f].swipe_id }]));
  if (total === 0) {
    if (bodyless.length && !regenerate) { engineState.lastError = noStoryBodyMessage(bodyless); engineState.lastFailure = null; }
    // 继续时已经没有剩下的楼层:这次运行已完成
    if (run && meta && readRebuildRun(meta)?.id === run.id) writeRebuildRun(meta, null);
    await afterSummaryHideAndInject(chat);
    return { done: 0, total: 0, cancelled: false };
  }
  const plan = planBatchBackfill(chat, floors, { lite: !!opts.lite && !regenerate });

  const chatId = ctx.getCurrentChatId?.();
  console.log('[棱镜宝书] 批量记忆处理:', total, '楼,', plan.liteSteps ? `其中 ${plan.liteFloors} 楼合并为 ${plan.liteSteps} 次请求,` : '', sender.label);

  busy = true;
  engineState.running = true;
  engineState.lastError = '';
  engineState.lastFailure = null;
  // 运行记录在真正开始时写入:取消、失败或刷新后据此从停下的楼层继续
  if (run && meta) writeRebuildRun(meta, run);
  // 批量状态(模块级单例)→ UI 跨关窗重开可恢复进度/取消
  batchState.running = true;
  batchState.cancelRequested = false;
  batchState.done = 0;
  batchState.total = total;
  batchState.mode = regenerate ? 'rebuild' : 'backfill';
  batchState.priorDone = run ? runFloors.length - requested.length : 0;
  batchState.lite = plan.liteSteps > 0;
  batchState.stage = '';
  batchState.steps = plan.steps.length;
  batchState.stepsDone = 0;
  batchState.startedAt = Date.now();
  batchState.lastDoneAt = 0;
  let done = 0;
  let cancelled = false;
  // 合并请求一次写入多层:每组写完就合并总结,后面请求的前情提要保持精简。
  // 总结失败就停下(原因已写入 lastError),免得后面的请求带着越积越长的摘要继续发。
  let consolidationFailed = false;
  const queue: BatchStep[] = [...plan.steps];
  let attempting: readonly number[] = [];
  // 逐楼摘要之间的总结偶尔失败(网络、服务商临时故障)、之后又合并成功时,清掉这条已过时的报错,
  // 免得批量全部完成后摘要页仍显示「总结未完成」。暂停自动重发(截断等)的批次保留原因。
  let resummaryError = '';
  const clearStaleResummaryError = (): void => {
    if (resummaryError && !resummaryHold.active && engineState.lastError === resummaryError) {
      engineState.lastError = '';
      engineState.lastFailure = null;
    }
    resummaryError = '';
  };
  try {
    while (queue.length) {
      const step = queue.shift()!;
      if (batchState.cancelRequested) { cancelled = true; break; }
      if (getContext()?.chat !== chat || getContext()?.getCurrentChatId?.() !== chatId) {
        throw new Error(run
          ? '聊天切换了，全部重新摘要已停止。回到原来的聊天后，可在摘要页点「继续」从停下的楼层接着处理。'
          : `聊天切换了，${jobName}已停止，请回到原来的聊天继续。`);
      }
      for (const f of step.floors) {
        const source = queued.get(f)!;
        if (!isAiFloor(chat[f]) || chat[f] !== source.message || chat[f].mes !== source.text || chat[f].swipe_id !== source.swipe) {
          throw new Error(run
            ? '有楼层被改动，全部重新摘要已停止。可在摘要页点「继续」，改动过的楼层按新内容重新摘要。'
            : `有楼层被改动，${jobName}已停止。`);
        }
      }
      attempting = step.floors;
      batchState.stage = step.lite ? 'lite' : 'full';
      if (step.lite) {
        // 一组合并摘要最终没写全时:先保存缺口之前的楼层;其余对半拆开重试,拆到一层改为逐层完整摘要,仍失败才停下。
        // 回复被截断或上下文超长时直接对半拆。拆出的步骤紧接着处理,不在中间留下缺口。
        let rest: number[];
        try {
          rest = await summarizeLiteChunk(chat, step.floors, sender);
        } catch (error) {
          if (!liteSplittable(error) || step.floors.length < 1) throw error;
          console.log('[棱镜宝书] 合并摘要未保存,拆小重试:', step.floors, error instanceof Error ? error.message : error);
          rest = step.floors;
        }
        const saved = step.floors.length - rest.length;
        if (saved > 0) {
          done += saved;
          consolidationFailed = !(await consolidateAll());
        }
        if (rest.length && !consolidationFailed) {
          // 对半拆开;拆到一层的改为逐层完整摘要
          const half = Math.ceil(rest.length / 2);
          const retry: BatchStep[] = (rest.length === 1 ? [rest] : [rest.slice(0, half), rest.slice(half)])
            .map(group => ({ lite: group.length > 1, floors: group }));
          queue.unshift(...retry);
          batchState.steps += retry.length;
        }
      } else {
        const f = step.floors[0];
        const replaceLeaf = regenerate ? getLeaf(chat[f]) ?? undefined : undefined;
        await summarizeFloorWork(chat, f, sender, { replaceLeaf, rebuild: regenerate, ...(run ? { rebuildRun: run.id } : {}) });
        done += 1;
        // 每楼写完跑一轮总结(与平时自动摘要一致),逐楼请求带的前情不会越积越长。
        // 重建时只合并覆盖楼层都早于下一个待重建楼层的根节点,免得合并后又被下一楼的重建作废。
        const nextFloor = regenerate ? queue[0]?.floors[0] : undefined;
        const pass = await resummaryPass(regenerate && nextFloor !== undefined ? { beforeFloor: nextFloor } : {});
        if (pass.failed) resummaryError = engineState.lastError;
        else if (pass.made) clearStaleResummaryError();
      }
      attempting = [];
      batchState.done = done;
      batchState.stepsDone++;
      batchState.lastDoneAt = Date.now();
      if (consolidationFailed) break;
    }
    // 结束时把能合并的都合并完(可能跨多层);失败写 lastError,不影响已落的叶子。
    if (!cancelled && !consolidationFailed && await consolidateAll()) clearStaleResummaryError();
  } catch (e) {
    for (const f of attempting) {
      const source = queued.get(f);
      if (source && chat[f] === source.message && chat[f].swipe_id === source.swipe && chat[f].mes === source.text) markSummaryFailed(chat[f]);
    }
    recordFailure(e);
  } finally {
    busy = false;
    engineState.running = false;
    batchState.running = false;
    batchState.cancelRequested = false;
    batchState.stage = '';
  }
  if (bodyless.length && !regenerate && !engineState.lastError) {
    engineState.lastError = noStoryBodyMessage(bodyless);
    engineState.lastFailure = null;
  }
  // 全部重新摘要:范围内都完成才删运行记录;取消、失败或切换聊天时保留,之后可以继续
  if (run && meta && getContext()?.chat === chat && getContext()?.chatMetadata === meta) {
    const progress = rebuildProgress(chat, meta);
    if (progress?.run.id === run.id && progress.next === null) writeRebuildRun(meta, null);
  }
  if (getContext()?.chat === chat) await afterSummaryHideAndInject(chat);
  return { done, total, cancelled };
}

/** 合并摘要失败后可以拆小重试的情况:回复未通过校验、被截断、上下文超长。密钥、额度、网络等拆小也不会成功。 */
function liteSplittable(error: unknown): boolean {
  return error instanceof SummaryResponseError || (error instanceof ApiError && (error.kind === 'truncated' || error.kind === 'context-length'));
}

/**
 * 连续检查总结,直到没有可合并的(每轮每层最多合并一组);用户点了取消就先停。
 * 失败、总结任务没有可用 API,或这批节点的总结已因失败暂停自动重发时返回 false,原因留在 lastError。
 */
async function consolidateAll(maxRounds = 100): Promise<boolean> {
  for (let i = 0; i < maxRounds && !batchState.cancelRequested; i++) {
    const { made, failed } = await resummaryPass({ holdIsFailure: true });
    if (failed) return false;
    if (!made) return true;
  }
  return true;
}

/** 合并摘要里一层的结果。 */
interface LiteItem {
  summary: string;
  timeStart?: string;
  timeEnd?: string;
}

/**
 * 解析合并摘要:根键 floors 为数组,材料中的每个楼层恰好一条非空 summary(内容明显不是摘要的按空摘要处理,见 summarySanity.ts)。
 * 前几次尝试:任何格式问题抛 SummaryResponseError,由 sendAndParse 附上原因重试。
 * 最后一次尝试(finalAttempt):材料里的楼层都写全了时,忽略材料以外的楼层号、同层重复的取第一条;
 * 有漏写或空摘要的楼层时,只采用第一个缺口之前的连续楼层(不在中间留缺口),其余交给调用方拆小重试。
 * 既有缺口、又出现材料以外的楼层号或同层重复时多半是编号整体错位,仍整组不保存,免得把摘要挂到错误的楼层上。
 */
function parseLiteReply(raw: string, floors: number[], finalAttempt = false, sourceChars?: (floor: number) => number): { items: Map<number, LiteItem>; rest: number[] } {
  const d = extractJsonObject<Record<string, unknown>>(raw);
  if (d === null) {
    const unfinished = unfinishedReply(raw);
    if (unfinished) throw unfinished;
    if (!raw.trim()) throw new Error('合并摘要失败：模型返回了空内容，可以重试或换个渠道。');
    throw new SummaryResponseError('结果必须是一个 JSON 对象，根键 floors 为数组。');
  }
  if (!Array.isArray(d.floors)) throw new SummaryResponseError('结果的根键 floors 必须是数组，每项包含 floor、summary、timeStart、timeEnd。');
  const want = new Set(floors);
  const out = new Map<number, LiteItem>();
  const seen = new Set<number>();
  let foreign = '';
  let repeated = 0;
  for (const value of d.floors as unknown[]) {
    const item = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
    if (!item) {
      if (!finalAttempt) throw new SummaryResponseError('floors 中的每一项都必须是对象。');
      foreign = foreign || '非对象条目';
      continue;
    }
    const label = llmScalar(item.floor);
    const match = label.match(/^(?:楼层)?\s*#?\s*(\d+)$/);
    const floor = match ? Number(match[1]) : NaN;
    if (!want.has(floor)) {
      if (!finalAttempt) throw new SummaryResponseError(`floors 中出现了材料以外的楼层「${label || '空'}」；只为材料中的楼层各写一条，floor 填楼层编号数字。`);
      foreign = foreign || `「${label || '空'}」`;
      continue;
    }
    if (seen.has(floor)) {
      if (!finalAttempt) throw new SummaryResponseError(`楼层 #${floor} 写了不止一条；每层只写一条。`);
      repeated = floor;
      continue;
    }
    seen.add(floor);
    const summary = llmString(item.summary);
    if (!summary) {
      if (!finalAttempt) throw new SummaryResponseError(`楼层 #${floor} 的 summary 为空。`);
      continue;
    }
    // 拒答、复述指令这类不是摘要的内容,与空摘要同样处理:这一层不保存
    const implausible = sourceChars ? implausibleSummary(summary, sourceChars(floor), 'floor') : '';
    if (implausible) {
      if (!finalAttempt) throw new SummaryResponseError(`楼层 #${floor} 的 summary 不是这一楼的摘要（${implausible}）。请依据原文重写。`);
      continue;
    }
    out.set(floor, { summary, timeStart: storyTimeValue(llmScalar(item.timeStart)), timeEnd: storyTimeValue(llmScalar(item.timeEnd)) });
  }
  const missing = floors.filter(f => !out.has(f));
  if (!missing.length) return { items: out, rest: [] };
  const list = missing.map(f => '#' + f).join('、');
  if (!finalAttempt) throw new SummaryResponseError(`漏掉了楼层 ${list}；材料中的每个楼层都要写一条。`);
  const gaps = `漏掉了楼层 ${list}（或摘要为空）`;
  if (foreign || repeated) {
    throw new SummaryResponseError(`${gaps}，同时${foreign ? `出现了材料以外的楼层${foreign}` : `楼层 #${repeated} 写了不止一条`}，楼层编号可能整体错位，这一组没有保存。`);
  }
  const firstGap = floors.findIndex(f => !out.has(f));
  return { items: new Map(floors.slice(0, firstGap).map(f => [f, out.get(f)!])), rest: floors.slice(firstGap) };
}

/**
 * 较早楼层的合并摘要:一次请求为相邻的若干层各写一条摘要和起止时间,不记录状态。
 * 每层落成普通叶子(标 lite),之后照常合并成总结;召回、楼层面板和单楼重新摘要都照常可用。
 * 返回没有写上的楼层(最后一次尝试只写全了一部分时,第一个缺口及之后的楼层);整组失败直接抛出,这一组楼层保持待摘要。
 */
async function summarizeLiteChunk(chat: STMessage[], floors: number[], sender: Sender): Promise<number[]> {
  const ctx = getContext();
  if (!ctx) throw new Error('酒馆上下文还没准备好。');
  const label = floors.length > 1 ? `楼层 #${floors[0]}–#${floors[floors.length - 1]}` : `楼层 #${floors[0]}`;
  const covered = coveredSet(chat);
  const segments = floors.map(floor => {
    if (!chat[floor]) throw new Error(`楼层 #${floor} 已经不在了（可能在请求期间被删除）。`);
    if (!hasStoryBody(chat[floor].mes)) throw new Error(noStoryBodyMessage([floor]));
    return { floor, targets: floorTargets(chat, floor, covered) };
  });
  const parts = segments.map(s => renderMessageParts(chat, s.targets, ctx.name1, ctx.name2));
  const content = segments.map((s, i) => `═══ 楼层 #${s.floor} ═══\n${parts[i].content}`).join('\n\n')
    + renderSourceHints(parts.flatMap(p => p.sources));
  const requestChatId = ctx.getCurrentChatId?.();
  const requestMetadata = ctx.chatMetadata;
  const requestInitialTime = initialStoryTime();
  const sources = segments.flatMap(s => s.targets).map(i => ({ i, message: chat[i], text: chat[i].mes, swipe: chat[i].swipe_id }));
  // 待摘楼层可能挂着别的分页复制来的旧叶子;只核对请求期间有没有变
  const leavesBefore = floors.map(f => getLeaf(chat[f]));
  const assertUnchanged = () => {
    const issue = memoryWriteIssue();
    if (issue) throw new Error(issue);
    if (getContext()?.chat !== chat || getContext()?.chatMetadata !== requestMetadata || getContext()?.getCurrentChatId?.() !== requestChatId || initialStoryTime() !== requestInitialTime ||
        sources.some(s => chat[s.i] !== s.message || s.message.mes !== s.text || s.message.swipe_id !== s.swipe) ||
        floors.some((f, k) => getLeaf(chat[f]) !== leavesBefore[k])) {
      throw new Error('摘要期间聊天或正文发生变化，结果没有写入，请重新补摘。');
    }
  };

  // 截止到这组楼层之前的时间与历史(不泄漏未来)。前情与逐层摘要同口径,不截断:
  // 每组写完都会合并总结、总结失败时批量也会停下,前情不会无限增长;最早的高层总结和导入历史正是故事开端。
  const beforeIndex = segments[0].targets[0];
  const stateBefore = deriveMemory(chat, beforeIndex);
  const priorTime = latestStoryTime(chat.slice(0, beforeIndex)) || storyTimeValue(stateBefore.state.time);
  const fictionalOpening = !priorTime && !!initialStoryTime() && ctx.chatMetadata?.[INITIAL_TIME_ORIGIN_KEY] === 'fictional';
  const history = renderHistoryNodes(selectHistoryNodesBefore(memory.summaries, chat, beforeIndex));
  const prompt = buildBatchSummaryPrompt({ user: ctx.name1, char: ctx.name2, time: priorTime || initialStoryTime(), timeIsFictional: fictionalOpening, history, content }, { contentBoundary: sender.contentBoundary });
  const charCard = fetchCharCard();
  const persona = fetchUserPersona();
  // 与逐层摘要一样,稳定内容放前面,便于服务商复用缓存;不带世界书(按每组内容激活,长且各组不同)
  const messages: ChatMsg[] = [];
  const jb = taskContextPrompt();
  if (jb) messages.push({ role: 'system', content: jb });
  messages.push({ role: 'system', content: prompt.system });
  if (charCard) messages.push({ role: 'system', content: buildCharCardSystem(charCard) });
  if (persona) messages.push({ role: 'system', content: buildPersonaSystem(persona) });
  messages.push(
    { role: 'user', content: prompt.user },
    { role: 'system', content: batchSummaryChecklist() },
    { role: 'assistant', content: RESUMMARY_THINKING_PREFILL },
  );
  assertUnchanged();
  const diagnostic = startSummaryDiagnostic(sender, 'lite', {
    floors,
    texts: () => ({ raw: sources.map(s => s.text), cleaned: sources.map(s => cleanBody(s.text)) }),
    inputs: () => ({ card: charCard, persona }),
  });
  const items = await sendAndParse(request => { diagnostic.begin(); assertUnchanged(); return diagnostic.sent(sender.send(request, diagnostic.request(request))); }, messages, diagnostic.parse((raw, finalAttempt) => {
    const parsed = parseLiteReply(raw, floors, finalAttempt, f => floorSourceChars(chat, f));
    console.log('[棱镜宝书] 合并摘要校验通过:', { floors: [...parsed.items.keys()], rest: parsed.rest, chars: [...parsed.items.values()].map(item => Array.from(item.summary).length) });
    return parsed;
  })).catch((error: unknown) => {
    if (error instanceof SummaryResponseError) {
      throw new SummaryResponseError(`${label} 合并摘要未保存（这些楼层仍待摘要）。${error.message}`);
    }
    const failure = failureFor(error, `${label} 合并摘要未完成`, sender);
    // 输出被截断或上下文超长时,一次合并的楼层少一些也能解决(批量补摘会自动对半拆开重试)
    if (failure instanceof ApiError && (failure.kind === 'truncated' || failure.kind === 'context-length')) {
      const base = failure.hint && !/[。！？!?]$/.test(failure.hint) ? failure.hint + '。' : failure.hint;
      const hint = base + '也可以在批量补摘的确认框中调小「每次合并的楼层数」。';
      throw apiFailure(failure.kind, failure.title, hint, { status: failure.status, detail: failure.detail, partial: failure.partial });
    }
    throw failure;
  }).catch((error: unknown) => { throw diagnostic.attach(error); });
  assertUnchanged();

  // 时间:正文标签优先,其次模型给的。已设开场时间时与逐层摘要同口径:一端缺失沿用另一端,两端都缺沿用上一层的结束时间。
  const initial = initialStoryTime();
  const createdAt = Date.now();
  let prev = priorTime;
  for (const floor of floors) {
    const item = items.items.get(floor);
    if (!item) break; // 只写第一个缺口之前的连续楼层
    const tag = parseTimeRange(clampToTimeTags(chat[floor].mes));
    let timeStart = tag.start || item.timeStart;
    let timeEnd = tag.end || item.timeEnd;
    if (initial) {
      timeStart = timeStart || timeEnd || prev || initial;
      timeEnd = timeEnd || timeStart;
    }
    if (timeEnd) prev = timeEnd;
    const leaf: LeafExtra = {
      id: makeLeafId(),
      text: item.summary,
      delta: timeEnd ? { time: timeEnd } : {},
      timeStart,
      timeEnd,
      createdAt,
      swipe: typeof chat[floor].swipe_id === 'number' ? chat[floor].swipe_id : 0,
      lite: true,
      v: 1,
    };
    writeCurrentLeaf(chat[floor], leaf);
    clearSummaryFailure(chat[floor]);
  }
  if (items.rest.length) console.log('[棱镜宝书] 合并摘要只写全了一部分,其余楼层拆小重试:', items.rest);
  if (items.items.size) {
    engineState.lastRunAt = Date.now();
    invalidateRecallCache();
    recomputeDerived();
    refreshInjection();
    scheduleLeafFlush();
    scheduleVectorIndex();
  }
  return items.rest;
}

/**
 * 当前已被覆盖的楼层索引集合(几何即时推导,不读存储)。
 * 一条 AI 楼若有有效叶子 → 它及其前置「尚未被更早 AI 叶子覆盖」的楼(含 user 楼)都算被覆盖。
 * 即区间 (上一条有效 AI 叶子, 本条有效 AI 叶子] 全覆盖。待摘要 AI 楼不闭合区间。
 */
export function coveredSet(chat: STMessage[]): Set<number> {
  const covered = new Set<number>();
  for (const [start, end] of importedHistoryRanges()) {
    for (let i = start; i <= Math.min(end, chat.length - 1); i++) {
      if (!chat[i]?.extra?.bbs_omit) covered.add(i); // 番外楼仍遵守“完全忽略”,不因导入范围而被隐藏
    }
  }
  let segStart = 0;
  for (let i = 0; i < chat.length; i++) {
    if (!isAiFloor(chat[i])) continue;
    if (leafValid(chat[i])) {
      for (let k = segStart; k <= i; k++) covered.add(k);
      segStart = i + 1;
    }
    // 待摘要 AI 楼(无有效叶子):段不前进,等它被摘后再覆盖
  }
  return covered;
}

/** 某层级触发压缩所需的阈值:L0→L1、L1→L2、L2+ 分开控制,避免高层长文本按 7 条堆积。 */
function thresholdForLevel(level: number): number {
  if (level === 0) return apiSettings.leafBatchThreshold;
  if (level === 1) return apiSettings.resummaryThreshold;
  return apiSettings.higherResummaryThreshold;
}

/**
 * 把一批待融合节点拼成给总结模型的 content:**每段头部标注该段时间范围**。
 * 关键:摘要正文的权威时间存在 timeStart/timeEnd 字段(正文里常不含完整日期),
 * 若只喂正文,总结被「必须写满日期」的规则逼着现编 → 日期全对不上(已修的 bug)。
 * 故这里把真实时间随正文一并交给模型,让它「看着写」而非凭空造。
 * 时间括注:两端齐→「起 – 止」;只有一端→那一端;都无→不加括注(不硬造)。
 */
function joinNodesForResummary(nodes: Array<{ text: string; timeStart?: string; timeEnd?: string }>): { content: string; hints: string } {
  const sources = nodes.map((n, i) => {
    const start = llmOptionalScalar(n.timeStart);
    const end = llmOptionalScalar(n.timeEnd);
    let time = '';
    if (start && end) time = start === end ? `(${start}) ` : `(${start} – ${end}) `;
    else if (start || end) time = `(${start || end}) `;
    return { source: `[${i + 1}]`, text: `${time}${n.text}` };
  });
  // 提醒只在预算计算后附加到材料,不能用重复原文抬高二次总结的目标字数。
  return {
    content: sources.map(({ source, text }) => `${source} ${text}`).join('\n\n'),
    hints: renderSourceHints(sources),
  };
}

/** 压缩用的根节点视图:带起止时间(叶子直接取,comp 取已聚合的范围),供向上合并时取边界。 */
interface RootView {
  id: string;
  text: string;
  createdAt: number;
  timeStart?: string;
  timeEnd?: string;
}

/**
 * 各总结节点覆盖的楼层范围:叶子取所在楼层,导入历史取导入范围,总结取后代的最小与最大值。
 * 后代都找不到(例如只剩别的分页上的叶子)的节点不在结果里。
 */
function summaryFloorRanges(chat: STMessage[]): Map<string, [number, number]> {
  const leafFloor = new Map<string, number>();
  for (let i = 0; i < chat.length; i++) {
    if (chat[i]?.extra?.bbs_omit || !leafValid(chat[i])) continue;
    leafFloor.set((getLeaf(chat[i]) as LeafExtra).id, i);
  }
  const byId = new Map(memory.summaries.map(s => [s.id, s]));
  const memo = new Map<string, [number, number] | undefined>();
  const range = (id: string, seen: Set<string>): [number, number] | undefined => {
    if (leafFloor.has(id)) { const f = leafFloor.get(id)!; return [f, f]; }
    if (memo.has(id)) return memo.get(id);
    const s = byId.get(id);
    if (!s || seen.has(id)) return undefined;
    seen.add(id);
    let out: [number, number] | undefined;
    if (s.imported) {
      const lo = Math.max(0, Math.floor(s.importedFloorStart ?? 0));
      out = [lo, Math.max(lo, Math.floor(s.importedFloorEnd ?? lo))];
    } else {
      for (const child of s.childIds) {
        const v = range(child, seen);
        if (!v) continue;
        out = out ? [Math.min(out[0], v[0]), Math.max(out[1], v[1])] : v;
      }
    }
    memo.set(id, out);
    return out;
  };
  const out = new Map<string, [number, number]>();
  for (const s of memory.summaries) {
    const v = range(s.id, new Set());
    if (v) out.set(s.id, v);
  }
  return out;
}

/**
 * 某层级「未被收纳的根节点」,按剧情先后升序。level0=叶子(扫 chat),level≥1=森林。
 * beforeFloor:只取覆盖的楼层全部早于这一楼的根节点(重建时用,免得合并刚重建的摘要后又被下一楼的重建作废)。
 */
function rootsAtLevel(level: number, chat: STMessage[], beforeFloor = Number.POSITIVE_INFINITY): RootView[] {
  const collected = new Set<string>();
  for (const s of memory.summaries) for (const c of s.childIds) collected.add(c);

  if (level === 0) {
    const out: RootView[] = [];
    for (let i = 0; i < chat.length && i < beforeFloor; i++) {
      if (chat[i]?.extra?.bbs_omit) continue; // 番外楼:不进森林压缩
      if (!leafValid(chat[i])) continue;
      const lf = getLeaf(chat[i]) as LeafExtra;
      if (collected.has(lf.id)) continue; // 已被某 L1 收纳
      out.push({ id: lf.id, text: llmString(lf.text), createdAt: lf.createdAt, timeStart: llmOptionalScalar(lf.timeStart), timeEnd: llmOptionalScalar(lf.timeEnd) }); // 已按楼层序
    }
    return out;
  }
  // 按覆盖的楼层排(与摘要页、注入同口径),楼层找不到的排最后,同楼层再看生成时间。
  // 只按生成时间排时,在已有摘要之前补摘的旧楼层会生成得晚、被排到后面,合并出的上层总结就前后颠倒。
  const ranges = summaryFloorRanges(chat);
  const floorOf = (s: MemSummary) => ranges.get(s.id)?.[0] ?? Number.POSITIVE_INFINITY;
  return memory.summaries
    .filter(s => s.level === level && !collected.has(s.id))
    .filter(s => beforeFloor === Number.POSITIVE_INFINITY || (ranges.get(s.id)?.[1] ?? Number.POSITIVE_INFINITY) < beforeFloor)
    .sort((a, b) => (floorOf(a) - floorOf(b)) || a.createdAt - b.createdAt || a.id.localeCompare(b.id))
    .map(s => ({ id: s.id, text: llmString(s.text), createdAt: s.createdAt, timeStart: llmOptionalScalar(s.timeStart), timeEnd: llmOptionalScalar(s.timeEnd) }));
}

/**
 * 可逆层级压缩(不删底层)。
 * 从最低层往上逐层检查:某层「未被收纳的根节点」攒够该层阈值时,
 * 用 AI 把这批的**叙事文本**融合成一条上层节点,childIds 收纳它们(底层全部保留)。
 * 一次调用会向上连锁(加叶子→可能生 L1→可能生 L2…),按各层阈值递归。
 */
/** 本次压缩失效后不能靠重试旧请求恢复；保留原摘要，交还用户重新选择。 */
class SummarySourceChangedError extends Error {}

/**
 * 只跟踪本次压缩引用的子树，而非整段聊天。
 * 新楼续写、无关摘要编辑不使旧楼压缩失效；来源编辑/删除/换页、重复收纳、
 * 切换聊天仍阻止写入。对下层叶子也检查，避免上层摘要掩盖其来源变化。
 */
function summaryRequestGuard(chat: STMessage[], sourceIds: string[]): () => void {
  const ctx = getContext();
  const id = ctx?.getCurrentChatId?.();
  const meta = ctx?.chatMetadata;
  const roots = new Set(sourceIds);
  const changed = () => new SummarySourceChangedError('要合并的摘要在这期间被修改、删除或合并了，结果未写入；原摘要都还在，请重新选择后再合并。');
  function snapshot(): string {
    const comps = new Map(memory.summaries.map(s => [s.id, s]));
    const duplicateIds = new Set<string>();
    const compIds = new Set<string>();
    const parents = new Map<string, string[]>();
    for (const comp of memory.summaries) {
      if (compIds.has(comp.id)) duplicateIds.add(comp.id);
      compIds.add(comp.id);
      for (const child of comp.childIds) {
        const owners = parents.get(child) ?? [];
        owners.push(comp.id);
        parents.set(child, owners);
      }
    }
    const leaves = new Map<string, { floor: number; message: STMessage; leaf: LeafExtra }>();
    for (let floor = 0; floor < chat.length; floor++) {
      const message = chat[floor];
      if (!message || !leafValid(message)) continue;
      const leaf = getLeaf(message) as LeafExtra;
      if (leaves.has(leaf.id)) duplicateIds.add(leaf.id);
      leaves.set(leaf.id, { floor, message, leaf });
    }
    // 来源必须仍是根，防止另一次合并把同一条摘要收纳两次。
    if (memory.summaries.some(s => s.childIds.some(child => roots.has(child)))) throw changed();
    const seen = new Set<string>();
    const visiting = new Set<string>();
    const result: unknown[] = [];
    const visit = (nodeId: string) => {
      if (visiting.has(nodeId) || duplicateIds.has(nodeId)) throw changed();
      if (seen.has(nodeId)) return;
      seen.add(nodeId);
      visiting.add(nodeId);
      const owners = parents.get(nodeId) ?? [];
      // 不允许子树中的任何来源被重复收纳；快照同时跟踪归属，覆盖等待期间的新引用。
      if (owners.length > 1) throw changed();
      result.push(['parents', nodeId, [...owners].sort()]);
      const comp = comps.get(nodeId);
      const entry = leaves.get(nodeId);
      if (comp && entry) throw changed();
      if (comp) {
        result.push(['summary', comp.id, comp.text, comp.level, comp.createdAt, comp.timeStart,
          comp.timeEnd, comp.childIds, comp.imported, comp.importedFloorStart, comp.importedFloorEnd]);
        for (const child of comp.childIds) visit(child);
      } else if (entry) {
        const { floor, message, leaf } = entry;
        result.push(['leaf', floor, leaf.id, leaf.text, leaf.createdAt, leaf.timeStart, leaf.timeEnd,
          leaf.timeLabel, leaf.swipe ?? 0, leaf.seed, message.swipe_id ?? 0, !!message.extra?.bbs_omit, cleanBody(message.mes)]);
      } else {
        // 旧导入节点可能没有可用底层；记录缺口而非制造或重建叶子。
        result.push(['missing', nodeId]);
      }
      visiting.delete(nodeId);
    };
    sourceIds.forEach(visit);
    return JSON.stringify(result);
  }
  const sources = snapshot();
  return () => {
    const current = getContext();
    const issue = memoryWriteIssue();
    if (issue) throw new SummarySourceChangedError(issue);
    if (current?.chat !== chat || current?.chatMetadata !== meta || current?.getCurrentChatId?.() !== id) {
      throw new SummarySourceChangedError('总结期间切换了聊天，结果未写入，请回到原来的聊天再试。');
    }
    if (snapshot() !== sources) throw changed();
  };
}

/**
 * 总结失败后暂停自动重发。回复被截断、上下文超长、参数被拒、内容被拦截这几类失败,用同一批节点再请求多半还会失败,
 * 每写一楼都重发一次只会持续扣费。记下失败的批次(层级、节点 id)和当时的渠道、模型、最大输出,
 * 在这批节点或这些设置变化之前不再自动重发;摘要页显示原因并提供「重试总结」(手动总结不受限制)。
 * 网络、服务商临时故障等可重试的错误照常自动重试。只在内存里,切换聊天或刷新页面后清除。
 */
export const resummaryHold = reactive({
  active: false,
  chatId: '',
  level: 0,
  ids: [] as string[],
  settingsKey: '',
  /** 失败原因(与当时 lastError 相同) */
  message: '',
});
const HOLD_KINDS = new Set(['truncated', 'context-length', 'bad-request', 'filtered']);

/** 总结所用 API 的相关设置;变化后暂停的批次可以再自动尝试。 */
function resummarySettingsKey(): string {
  // 提示词换了(内置版本或自定义模板)也算设置变了:漏写输入、写得太长被截断的同一批,换一版提示词可能就写得成
  const prompts = [apiSettings.promptStyle, apiSettings.prompts.resummary, apiSettings.prompts.resummary2];
  const channel = getChannelForTask('resummary');
  if (channel) {
    const { key: _key, ...rest } = channel;
    return JSON.stringify(['channel', rest, prompts]);
  }
  return JSON.stringify(['main', mainApiModelName(getContext()), apiSettings.mainApiMaxTokens, apiSettings.mainApiPrefill, prompts]);
}

function clearResummaryHold(): void {
  Object.assign(resummaryHold, { active: false, chatId: '', level: 0, ids: [], settingsKey: '', message: '' });
}

/** 这一批是否正处于暂停自动重发:同一聊天、同一层、同一批节点、设置也没变。不再对应时清除记录。 */
function resummaryHeld(chatId: string, level: number, ids: string[]): boolean {
  if (!resummaryHold.active) return false;
  if (resummaryHold.chatId !== chatId || resummaryHold.settingsKey !== resummarySettingsKey()) { clearResummaryHold(); return false; }
  return resummaryHold.level === level && resummaryHold.ids.length === ids.length && resummaryHold.ids.every((id, i) => id === ids[i]);
}

interface ResummaryOptions {
  /** 手动触发(立即总结、重试总结):不受暂停记录限制 */
  force?: boolean;
  /** 只合并覆盖楼层都早于这一楼的根节点(重建时用) */
  beforeFloor?: number;
  /** 遇到暂停的批次时当作失败(批量补摘用:不带着越积越长的前情继续补摘) */
  holdIsFailure?: boolean;
}

/**
 * 检查各层是否攒够阈值,够了就合并成上层总结(可连锁多层)。返回生成条数,以及是否失败(原因在 lastError)。
 */
async function resummaryPass(options: ResummaryOptions = {}): Promise<{ made: number; failed: boolean }> {
  const issue = memoryWriteIssue();
  if (issue) { engineState.lastError = issue; return { made: 0, failed: true }; }
  if (!engineActiveHere()) return { made: 0, failed: false };
  const ctx = getContext();
  if (!ctx) return { made: 0, failed: false };
  const chat = ctx.chat ?? [];
  const chatId = ctx.getCurrentChatId?.() ?? '';

  let made = 0; // 本次连锁共生成的总结条数

  // 最高现存压缩层级,作为连锁上限(+1 容纳新生成的层)
  const maxLevel = memory.summaries.reduce((m, s) => Math.max(m, s.level), 0);

  for (let level = 0; level <= maxLevel + 1; level++) {
    const threshold = thresholdForLevel(level);
    if (!threshold || threshold < 2) continue;

    const roots = rootsAtLevel(level, chat, options.beforeFloor);
    // 叶子层(L0→L1)保留最近 N 条不压:门槛抬到 阈值+保留数,但下面仍只压最旧的 阈值 条,
    // newest 的 N 条自然留作根、继续被逐条注入,避免「一次全压塌成 L1」的注入断崖。
    // 仅 level 0 生效(更高层已是压缩散文,再留无意义);keep=0 即退回旧行为。
    const keep = level === 0 ? Math.max(0, apiSettings.leafKeepRecent) : 0;
    if (roots.length < threshold + keep) continue;

    const batch = roots.slice(0, threshold);
    const ids = batch.map(n => n.id);
    if (!options.force && resummaryHeld(chatId, level, ids)) {
      // 同一批节点上次因截断等原因失败,设置也没变:不自动重发
      if (options.holdIsFailure) {
        engineState.lastError = resummaryHold.message;
        engineState.lastFailure = null;
        return { made, failed: true };
      }
      return { made, failed: false };
    }

    const sender = resolveSender('resummary');
    if ('error' in sender) {
      engineState.lastError = sender.error;
      engineState.lastFailure = null;
      return { made, failed: true };
    }

    const { content, hints } = joinNodesForResummary(batch);
    // 传**输出层级**(level+1):L1(普通总结)/ L2+(二次总结,字数随输入动态)
    const prompt = buildResummaryPrompt({ user: ctx.name1, char: ctx.name2, content, level: level + 1 }, { contentBoundary: sender.contentBoundary });
    // 输出层级 level+1:为 1 是普通总结,≥2 是二次总结
    const what = level + 1 === 1 ? '总结' : '二次总结';

    try {
      const assertSourcesUnchanged = summaryRequestGuard(chat, ids);
      const jb = taskContextPrompt();
      const messages: ChatMsg[] = [];
      if (jb) messages.push({ role: 'system', content: jb });
      messages.push(
        { role: 'system', content: prompt.system },
        { role: 'user', content: prompt.user + hints },
        { role: 'system', content: prompt.checklist },
        { role: 'assistant', content: RESUMMARY_THINKING_PREFILL },
      );
      // 发请求 + 解析,失败按设置重试(请求报错或 JSON 无效/缺 summary 都算失败)
      const delta = await sendAndParse(request => { assertSourcesUnchanged(); return sender.send(request); }, messages, (raw, finalAttempt) => {
        console.log('[棱镜宝书] 总结原始返回(未清洗):\n', raw);
        return parseResummaryReply(raw, what, content.length, prompt.coverage ? { inputs: batch.map(n => n.text), finalAttempt, second: level + 1 >= 2 } : undefined);
      });

      assertSourcesUnchanged();
      // 写完后核对一遍(设置开启时):只换写错的句子,核对失败照原样保存
      const text = await selfCheckedSummary(sender, what, content, delta.summary.trim(), assertSourcesUnchanged);
      assertSourcesUnchanged();
      // 生成上层节点收纳这批(**不删 batch**),时间戳取批内最新,排在它们之后
      const newCreatedAt = Math.max(...batch.map(s => s.createdAt)) + 1;
      // 起止时间:batch 已按时间升序 → 首个有起始的作 start,末个有结束的作 end
      const timeStart = batch.find(s => s.timeStart)?.timeStart;
      const timeEnd = [...batch].reverse().find(s => s.timeEnd)?.timeEnd;
      addSummary({
        text,
        level: level + 1,
        childIds: ids,
        auto: true,
        createdAt: newCreatedAt,
        timeStart,
        timeEnd,
      });
      made += 1;
      if (delta.missed.length) toast(missedInputsNotice(what, delta.missed), 'warning');
      if (resummaryHold.active && resummaryHold.level === level) clearResummaryHold();
      refreshInjection();
      // 不 break:继续外层 for,上一层可能也攒够了 → 连锁压更高层
    } catch (e) {
      const failure = failureFor(e, `${what}未完成`, sender);
      recordFailure(failure);
      // 漏掉输入、重试后仍然如此的批次同样暂停自动重发:否则每来一楼都会原样再请求一次
      if ((failure instanceof ApiError && HOLD_KINDS.has(failure.kind)) || e instanceof ResummaryCoverageError) {
        Object.assign(resummaryHold, { active: true, chatId, level, ids, settingsKey: resummarySettingsKey(), message: engineState.lastError });
      }
      return { made, failed: true }; // 本层失败则停止连锁
    }
  }
  return { made, failed: false };
}

/** 检查并合并总结(自动路径);返回新生成的总结条数。失败原因在 lastError。 */
export async function checkResummary(options: ResummaryOptions = {}): Promise<number> {
  return (await resummaryPass(options)).made;
}

/** 句末标点:分段处已经有它就直接相接,没有就补一个句号。 */
const SENTENCE_END = /[。！？；…」』”）)!?;.]$/;

/**
 * 总结和二次总结要求单段文字,注入正文和再往上合并时,各条之间用空行分隔。总结篇幅加长后(1.4.12 起默认 600–1000 字),
 * DeepSeek 常分成几段写,分出的段落会被当成另外几条没有时间的记录。这里合成一段。
 */
function singleParagraph(text: string): string {
  const parts = text.split(/\s*\n+\s*/).filter(Boolean);
  return parts.map((p, i) => (i < parts.length - 1 && !SENTENCE_END.test(p) ? `${p}。` : p)).join('');
}

/**
 * 取出总结正文。模型偶尔把长正文拆成几个字段,只取 summary 的话后面几段就无声地丢了。
 * 实测(deepseek-v4.1-flash,约 700 次总结请求里 2 次):{"summary": "…", "summary_continued": "…"},最多拆到 summary_continued4。
 * 名字是 summary 加「continued / part / 续 / 序号」的字符串字段,按出现的先后接在后面;
 * summary_note、summary_chars 这类模型自己加的备注和字数不是正文,不接。
 */
const SUMMARY_CONTINUATION_KEY = /^summary[\s_-]*(cont(inued|inuation)?|part|续)?[\s_-]*\d*$/i;

/**
 * 精简版二次总结的大事记:{"timeline": [{ "date": "日期", "event": "一句话", "agreed": "短语" }, …]},接成一段文字保存。
 * 一项接成「日期：事件；定下的事」,补上句号;项直接写成一个字符串的照用。
 * 内置提示词不要求 state(结束时仍然有效的事,实测里这一段错得最多);模型自己带了,或自定义模板要了,就接在最后并标明。
 */
function chronicleItems(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(item => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      // { date, event, agreed }:日期在前,其余字段按出现的先后用分号接起来;没有 date 字段时第一个字段当开头
      const { date, ...rest } = item as Record<string, unknown>;
      const parts = [date, ...Object.values(rest)].map(llmScalar).map(text => text.replace(/[。；;，,\s]+$/, '')).filter(Boolean);
      return parts.length > 1 ? `${parts[0]}：${parts.slice(1).join('；')}` : parts[0] ?? '';
    }
    return llmScalar(item);
  }).map(text => text.replace(/\s*\n+\s*/g, '')).filter(Boolean);
}
function chronicleText(d: Record<string, unknown>): string {
  const timeline = chronicleItems(d.timeline);
  if (!timeline.length) return '';
  const state = chronicleItems(d.state).map(text => text.replace(/[。；;.，,、\s]+$/, '')).filter(Boolean);
  // 每项收在句号上(以引号、括号收尾的也补):各项接成一段后,一项就是一句
  const body = timeline.map(text => text.replace(/[；;，,、\s]+$/, '')).map(text => (/[。！？…!?.][」』”）)]?$/.test(text) ? text : `${text}。`)).join('');
  return state.length ? `${body}到此为止仍然有效：${state.join('；')}。` : body;
}

function resummaryText(d: Record<string, unknown> | null): string {
  const head = llmString(d?.summary);
  if (d && !head) return chronicleText(d);
  if (!d || !head) return head;
  const rest = Object.entries(d)
    .filter(([key, value]) => key !== 'summary' && SUMMARY_CONTINUATION_KEY.test(key) && llmString(value))
    .map(([, value]) => llmString(value));
  return [head, ...rest].join('\n');
}

/** 核对每条输入有没有被写到(见 summaryCoverage.ts);只有精简版内置提示词才核对。 */
interface CoverageCheck { inputs: string[]; finalAttempt: boolean; second: boolean }
/** 大事记一项的字数超过它,就当作是把输入整段搬了进来(提示词里要求的是一百字以内,留一倍余量给事多的场合)。 */
const CHRONICLE_ITEM_MAX = 200;
/** 总结漏掉了输入、重试后仍然如此。这一批暂停自动重发(同截断等失败),免得每来一楼都原样再请求一次。 */
class ResummaryCoverageError extends Error {}
function missedInputsNotice(what: string, missed: number[]): string {
  return `${what}已保存，但其中没有写到输入的${missed.map(i => `第 ${i + 1} 条`).join('、')}摘要（重试后仍然如此）；这部分内容只留在逐楼摘要里。`;
}

/**
 * 解析总结回复;拿不到 summary 时说清是截断、空回还是没按格式输出。
 * inputChars 是待合并内容的字数:summary 相对它短得离谱,或者是拒答、复述指令时不保存(见 summarySanity.ts)——
 * 存下来的话,这一批摘要的内容就被一句废话顶替了。
 * coverage(只有精简版内置提示词):
 *  - 字句和输入一处也对不上(「没有收到材料」之类的说明):不保存;
 *  - 有整条输入没被写到,还能重试:按格式错误处理,把漏掉的是第几条告诉模型重写;
 *  - 最后一次尝试:二次总结漏了任何一条(一条就是十几楼)、或总结漏了两条以上或四分之一以上,不保存;
 *    总结只漏一条时照常保存,由调用方提示(missed),这条摘要的内容仍在逐楼摘要里;
 *  - 二次总结的大事记把输入整段搬进了各项,还能重试就让模型重写一次。
 */
function parseResummaryReply(raw: string, what: string, inputChars = 0, coverage?: CoverageCheck): { summary: string; missed: number[] } {
  const d = extractJsonObject<Record<string, unknown>>(raw);
  const summary = singleParagraph(resummaryText(d));
  if (summary) {
    const implausible = implausibleSummary(summary, inputChars, 'merge');
    if (implausible) throw new Error(`${what}失败：模型交回的不是总结（${implausible}），没有保存，可以重试或换个模型。`);
    // 交回的是「没有收到材料」之类的说明,或写成了别的内容:字句和输入一处也对不上
    if (coverage && unrelatedToInputs(coverage.inputs, summary)) throw new Error(`${what}失败：模型交回的内容和输入对不上（没有写到输入里的事），没有保存，可以重试或换个模型。`);
    const missed = coverage ? uncoveredInputs(coverage.inputs, summary) : [];
    if (coverage && missed.length) {
      const list = missed.map(i => `第 ${i + 1} 条`).join('、');
      if (!coverage.finalAttempt) throw new SummaryResponseError(`${what}里没有写到输入的${list}。每条输入里的场合都要写到，请重新输出完整的${what}。`);
      if (coverage.second || missed.length >= 2 || missed.length / coverage.inputs.length >= 0.25) {
        throw new ResummaryCoverageError(`${what}失败：${what}里没有写到输入的${list}（重试后仍然如此），没有保存。可以重试，或换个模型。`);
      }
    }
    // 大事记的一项只该是一个场合的一两句话。把输入整段搬进各项的(开预填充时常见),还能重试就让模型重写;最后一次照常保存(事都在,只是没有缩短)
    if (coverage && !coverage.finalAttempt && d && !llmString(d.summary)) {
      const sizes = chronicleItems(d.timeline).map(text => Array.from(text).length);
      const long = sizes.filter(size => size > CHRONICLE_ITEM_MAX);
      if (long.length >= 3) {
        throw new SummaryResponseError(`timeline 里有 ${long.length} 项超过 ${CHRONICLE_ITEM_MAX} 字（最长的 ${Math.max(...long)} 字），是把输入整段搬了进来。每一项重新写成一两句话（不超过一百个字），只留这个场合的事件、结果和定下的事，场合里的细节这一级不带；不用逐项数字数，也不要在检查块里打草稿。请重新输出完整的 timeline。`);
      }
    }
    return { summary, missed };
  }
  if (d === null) {
    const unfinished = unfinishedReply(raw);
    if (unfinished) throw unfinished;
  }
  if (!raw.trim()) throw new Error(`${what}失败：模型返回了空内容，可以重试或换个渠道。`);
  throw new Error(`${what}失败：模型没有按要求输出 JSON（可能是拒答，或只写了说明文字），可以重试或换个模型。`);
}

/** 核对的回复不超过这么多个字符就当成空回复(开着预填充时,个别渠道偶尔只回一个「>」就结束)。 */
const SELF_CHECK_EMPTY_CHARS = 8;

/**
 * 总结、二次总结写完后的核对(设置「总结写完后核对」,默认开;规则和替换办法见 summarySelfCheck.ts):
 * 多发一个请求,让模型对照输入找出写错的句子,按原句替换后返回。
 * 不重试,只有空回复(几乎不花钱)再发一次。请求失败、没按格式回复、一处也没改上、解析或替换时出了意料之外的错,都原样返回——
 * 核对出了问题,不能让刚写好的总结存不下来。
 * 核对期间来源变了(切换聊天、要合并的摘要被改动)照常抛出,由调用方按「结果未写入」处理。
 */
async function selfCheckedSummary(sender: Sender, what: string, content: string, summary: string, assertSourcesUnchanged: () => void): Promise<string> {
  if (!apiSettings.resummarySelfCheck) return summary;
  let raw = '';
  try {
    const prompt = buildSelfCheckPrompt(what, content, summary);
    const jb = taskContextPrompt();
    const messages: ChatMsg[] = [];
    if (jb) messages.push({ role: 'system', content: jb });
    messages.push(
      { role: 'system', content: prompt.system },
      { role: 'user', content: prompt.user },
      { role: 'system', content: prompt.note },
      { role: 'assistant', content: prompt.prefill },
    );
    for (let attempt = 0; attempt < 2; attempt++) {
      assertSourcesUnchanged();
      try {
        raw = await sender.send(messages);
      } catch (e) {
        if (attempt === 0 && e instanceof ApiError && e.kind === 'empty') continue;
        throw e;
      }
      if (Array.from(String(raw ?? '').trim()).length > SELF_CHECK_EMPTY_CHARS) break;
    }
  } catch (e) {
    if (e instanceof SummarySourceChangedError) throw e;
    console.warn(`[棱镜宝书] ${what}写完后的核对没有完成,按原样保存:`, e instanceof Error ? e.message : String(e));
    return summary;
  }
  console.log(`[棱镜宝书] ${what}核对原始返回(未清洗):\n`, raw);
  try {
    const fixes = parseSelfCheckReply(raw);
    if (!fixes) {
      console.warn(`[棱镜宝书] ${what}核对的回复没有按格式输出,按原样保存。`);
      return summary;
    }
    const result = applyFixes(summary, fixes);
    if (fixes.length) console.log(`[棱镜宝书] ${what}核对:改正 ${result.applied.length} 处,没有采用 ${result.skipped.length} 处`, { applied: result.applied, skipped: result.skipped });
    return result.text.trim() ? result.text : summary;
  } catch (e) {
    console.warn(`[棱镜宝书] ${what}核对的结果没能套用,按原样保存:`, e instanceof Error ? e.message : String(e));
    return summary;
  }
}

/* ============ 手动强制总结(多选合并,无视阈值) ============ */

/** 一个可被合并的节点(叶子或压缩节点)在引擎里的统一视图。 */
interface SelectableNode {
  id: string;
  text: string;
  level: number; // 叶子=0,comp=其层级
  timeStart?: string;
  timeEnd?: string;
  floorLo: number; // 覆盖楼层下界(叶子=自身楼层;comp=后代叶子最小);无则 -1
  floorHi: number; // 覆盖楼层上界
}

/**
 * 解析当前森林里「所有节点」的统一视图 + 覆盖楼层。
 * 叶子来自 chat(有效叶子),楼层 = msgIndex;comp 来自 memory.summaries,楼层 = 递归后代叶子 min..max。
 * 供 summarizeSelected 排序、取时间范围、算覆盖范围。
 */
function collectSelectableNodes(chat: STMessage[]): Map<string, SelectableNode> {
  const map = new Map<string, SelectableNode>();
  // 叶子:id → 楼层
  const leafFloor = new Map<string, number>();
  for (let i = 0; i < chat.length; i++) {
    if (chat[i]?.extra?.bbs_omit) continue; // 番外楼:不作为可选节点
    if (!leafValid(chat[i])) continue;
    const lf = getLeaf(chat[i]) as LeafExtra;
    leafFloor.set(lf.id, i);
    map.set(lf.id, { id: lf.id, text: llmString(lf.text), level: 0, timeStart: llmOptionalScalar(lf.timeStart), timeEnd: llmOptionalScalar(lf.timeEnd), floorLo: i, floorHi: i });
  }
  // comp:递归解析后代叶子楼层
  const byComp = new Map(memory.summaries.map(s => [s.id, s]));
  const floorsOf = (id: string, seen: Set<string>, acc: number[]): void => {
    if (seen.has(id)) return;
    seen.add(id);
    const lf = leafFloor.get(id);
    if (lf !== undefined) { acc.push(lf); return; }
    const c = byComp.get(id);
    if (!c) return;
    if (c.imported) {
      acc.push(c.importedFloorStart ?? 0, c.importedFloorEnd ?? c.importedFloorStart ?? 0);
      return;
    }
    for (const cid of c.childIds ?? []) floorsOf(cid, seen, acc);
  };
  for (const s of memory.summaries) {
    const floors: number[] = [];
    floorsOf(s.id, new Set(), floors);
    const lo = floors.length ? Math.min(...floors) : -1;
    const hi = floors.length ? Math.max(...floors) : -1;
    map.set(s.id, { id: s.id, text: llmString(s.text), level: s.level, timeStart: llmOptionalScalar(s.timeStart), timeEnd: llmOptionalScalar(s.timeEnd), floorLo: lo, floorHi: hi });
  }
  return map;
}

/**
 * 手动强制总结:把用户勾选的若干**根节点**(叶子/总结混层)无视阈值合并成一条上层总结。
 * 与自动 checkResummary 的区别:不看阈值、不看层级是否齐整,直接压这一批。
 *  - level = max(选中层级) + 1;时间范围 = 排序后首个 timeStart + 末个 timeEnd(同 checkResummary)。
 *  - 连续性兜底:选中节点覆盖楼层需连成一段(UI 已限制,这里防御);跨层混选允许。
 *  - 生成节点 auto=false 标手动。busy 互斥,收尾同 resummarizeNow + 隐藏/注入。
 * 返回 { made, error }:made=1 成功,0 未生成(error 说明原因)。
 */
export async function summarizeSelected(nodeIds: string[]): Promise<{ made: number; error?: string }> {
  const issue = memoryWriteIssue();
  if (issue) { engineState.lastError = issue; return { made: 0, error: issue }; }
  if (!engineActiveHere()) return { made: 0, error: '当前聊天没有启用棱镜宝书。' };
  if (busy) return { made: 0, error: '有任务正在进行，请稍后再试。' };
  if (nodeIds.length < 2) return { made: 0, error: '至少选择两条才能合并' };

  const ctx = getContext();
  if (!ctx) return { made: 0, error: '酒馆上下文还没准备好。' };
  const chat = ctx.chat ?? [];

  const all = collectSelectableNodes(chat);
  const picked: SelectableNode[] = [];
  for (const id of nodeIds) {
    const n = all.get(id);
    if (!n) return { made: 0, error: '选中的内容有变化，请重新选择。' };
    picked.push(n);
  }
  // 按覆盖楼层升序(与摘要森林时序一致);无楼层的排最后
  const key = (n: SelectableNode) => (n.floorLo < 0 ? Number.MAX_SAFE_INTEGER : n.floorLo);
  picked.sort((a, b) => key(a) - key(b));

  // 连续性兜底:选中项必须是「当前根序列」里的一段连续切片(中间不能跳过其它根)。
  // ⚠️ 不能用 msgIndex 差值(cur.floorLo > prev.floorHi + 1)判断——叶子的 floorLo/Hi 只记
  // 自身那条 AI 楼的 index,不含前置 user 楼,而相邻 AI 楼之间必然隔着 user 楼(差≥2),
  // 那样会把任意两条相邻叶子摘要误判为不连续(合并静默失败的根因)。改为按「根在森林里的次序」
  // 判断,与 UI 的 canMerge(根序列数组索引相邻)同源。
  const referenced = new Set<string>();
  for (const s of memory.summaries) for (const c of s.childIds ?? []) referenced.add(c);
  const rootOrder = [...all.values()].filter(n => !referenced.has(n.id)).sort((a, b) => key(a) - key(b));
  const posOf = new Map(rootOrder.map((n, i) => [n.id, i] as const));
  const positions: number[] = [];
  for (const n of picked) {
    const p = posOf.get(n.id);
    if (p === undefined) return { made: 0, error: '选中的条目里有已经合并过的摘要，请只选最上层的条目。' };
    positions.push(p);
  }
  positions.sort((a, b) => a - b);
  for (let i = 1; i < positions.length; i++) {
    if (positions[i] !== positions[i - 1] + 1) {
      return { made: 0, error: '只能合并相邻的条目（中间不能隔着别的）。' };
    }
  }

  const sender = resolveSender('resummary');
  if ('error' in sender) return { made: 0, error: sender.error };

  const level = Math.max(...picked.map(n => n.level)) + 1;
  const { content, hints } = joinNodesForResummary(picked);
  const prompt = buildResummaryPrompt({ user: ctx.name1, char: ctx.name2, content, level }, { contentBoundary: sender.contentBoundary });
  const what = level === 1 ? '总结' : '二次总结';

  busy = true;
  engineState.running = true;
  engineState.lastError = '';
  try {
    const assertSourcesUnchanged = summaryRequestGuard(chat, picked.map(n => n.id));
    const jb = taskContextPrompt();
    const messages: ChatMsg[] = [];
    if (jb) messages.push({ role: 'system', content: jb });
    messages.push(
      { role: 'system', content: prompt.system },
      { role: 'user', content: prompt.user + hints },
      { role: 'system', content: prompt.checklist },
      { role: 'assistant', content: RESUMMARY_THINKING_PREFILL },
    );
    const delta = await sendAndParse(request => { assertSourcesUnchanged(); return sender.send(request); }, messages, (raw, finalAttempt) => {
      console.log('[棱镜宝书] 强制总结原始返回(未清洗):\n', raw);
      return parseResummaryReply(raw, what, content.length, prompt.coverage ? { inputs: picked.map(n => n.text), finalAttempt, second: level >= 2 } : undefined);
    });

    assertSourcesUnchanged();
    const text = await selfCheckedSummary(sender, what, content, delta.summary.trim(), assertSourcesUnchanged);
    assertSourcesUnchanged();
    // 时间范围:picked 已按楼层升序 → 首个有起始的作 start,末个有结束的作 end(同 checkResummary)
    const timeStart = picked.find(s => s.timeStart)?.timeStart;
    const timeEnd = [...picked].reverse().find(s => s.timeEnd)?.timeEnd;
    addSummary({
      text,
      level,
      childIds: picked.map(s => s.id),
      auto: false, // 手动合并
      timeStart,
      timeEnd,
    });
    if (delta.missed.length) toast(missedInputsNotice(what, delta.missed), 'warning');
    engineState.lastRunAt = Date.now();
    recomputeDerived();
  } catch (e) {
    recordFailure(failureFor(e, `合并${what}未完成`, sender));
    return { made: 0, error: engineState.lastError };
  } finally {
    busy = false;
    engineState.running = false;
  }
  await afterSummaryHideAndInject(chat);
  return { made: 1 };
}

/**
 * 手动「立即检测并总结」:供摘要页按钮(立即总结、重试总结)调用。
 * 与自动路径同一套阈值/连锁逻辑,但带 busy 互斥,避免与正在跑的摘要/总结撞车;
 * 手动触发不受「失败后暂停自动重发」限制。返回新生成的总结条数(0 = 未达阈值,什么都没做)。
 */
export async function resummarizeNow(): Promise<number> {
  if (!engineActiveHere()) return 0;
  if (busy) return 0;
  busy = true;
  engineState.running = true;
  engineState.lastError = '';
  engineState.lastFailure = null;
  try {
    return (await resummaryPass({ force: true })).made;
  } finally {
    busy = false;
    engineState.running = false;
  }
}

/**
 * 响应 chat 结构变动(翻页/删除/编辑):数据已随消息自动跟随,只需清坏链、重算派生、刷新,
 * 不做任何索引手术、**不触发摘要生成**(生成由 maybeSummarizePrevAi 按规则单独决定)。
 * debounce 合并快速连翻。
 */
let reactTimer: ReturnType<typeof setTimeout> | null = null;
function reactToChatMutation(syncHidden = false): void {
  if (memoryWriteIssue()) { recomputeDerived(); refreshInjection(); return; }
  // 缓存立即失效、索引另行防抖；UI/派生重算仍按下方 200ms 合并。
  scheduleVectorIndex();
  if (reactTimer) clearTimeout(reactTimer);
  const scheduledIn = getContext()?.chat;
  const hadMessages = !!scheduledIn?.length;
  reactTimer = setTimeout(() => {
    reactTimer = null;
    // 酒馆重载当前聊天时(原版 1.13.5、1.14 删页之后就会)先把聊天清空、读回来再填,数组、元数据、聊天 id 都还是原来的:
    // 这期间清理会把全部总结当成残缺的删掉。重载完由 CHAT_CHANGED 刷新。
    if (hadMessages && getContext()?.chat === scheduledIn && !scheduledIn?.length) return;
    pruneAndReport('mutation');
    recomputeDerived(); // 删叶/陈旧 → 物品/计划回退;UI(derivedMeta)更新
    if (syncHidden && engineActiveHere() && apiSettings.autoSummaryEnabled) {
      void syncWindowHiddenState(getContext()?.chat ?? [])
        .catch(e => {
          engineState.lastError = e instanceof Error ? e.message : String(e);
        })
        .finally(() => refreshInjection());
      return;
    }
    refreshInjection(); // 不再注入陈旧/已删叶子
  }, 200);
}

/** 刚删过回复某一页的聊天(见 MESSAGE_SWIPE_DELETED 的监听):随后那次清理按删页说明,「翻页」事件先清理再做兼容检查。 */
let pageDeletedIn: { chat: STMessage[]; chatId: string | undefined } | null = null;
/** 取走删页标记:是不是正打开着的这个聊天刚删过页。 */
function takePageDeleted(): boolean {
  const mark = pageDeletedIn;
  pageDeletedIn = null;
  const ctx = getContext();
  return !!mark && mark.chat === ctx?.chat && mark.chatId === ctx?.getCurrentChatId?.();
}

/**
 * 叶子失效 → 删包含它的整条祖先压缩链,并说明作废了几条总结(在酒馆里直接删楼时没有别的提示)。
 * cause 为 cold:读入 TT 酒馆没载入的回复分页之后,补做读入期间暂停的清理(见 store.ts 的 scheduleColdPageLoad);
 * page:删掉了回复的某一页(刚删过页之后的那次 mutation 清理也算)。
 */
function pruneAndReport(cause: 'mutation' | 'cold' | 'page'): void {
  if (cause === 'mutation' && takePageDeleted()) cause = 'page';
  const before = memory.summaries.map(s => ({ id: s.id, level: s.level }));
  pruneBrokenComps();
  const kept = new Set(memory.summaries.map(s => s.id));
  const removed = before.filter(s => !kept.has(s.id));
  if (!removed.length) return;
  const levels = [...new Set(removed.map(s => s.level))].sort((a, b) => a - b)
    .map(level => `L${level} ${removed.filter(s => s.level === level).length} 条`).join('、');
  const what = `包含其摘要的 ${removed.length} 条总结（${levels}）已作废；逐楼摘要保留，之后会按设置重新合并。`;
  toast(cause === 'page' ? `删掉回复的一页后，${what}`
    : cause === 'mutation' ? `楼层删除后，${what}`
    : `包含已失效摘要的 ${removed.length} 条总结（${levels}）已作废；逐楼摘要保留，之后会按设置重新合并。`, 'info');
}

/* ============ 回复结束后立即摘要(可选,默认关) ============ */

/** 回复结束到开始摘要之间稍等片刻:让酒馆存完这条回复、其他插件处理完结束事件。 */
const REPLY_END_SUMMARY_DELAY_MS = 500;

/** 回复渲染后稍等片刻再重算派生缓存:连发的渲染事件(脚本重绘多楼)合并成一次。 */
export const RENDERED_RECOMPUTE_DELAY_MS = 100;

/**
 * 立即摘要时这层的正文(清洗后)。之后续写或编辑改了正文,就按新内容重写这层摘要,
 * 结果与默认时机(发送下一条时才摘要)一致。只存在内存里:切聊天或刷新页面后失效。
 */
let replyLeafSnapshot: { chat: STMessage[]; chatId: string | undefined; floor: number; leafId: string; text: string } | null = null;

/** 打开着的还是不是这个聊天。酒馆换聊天后消息数组仍是同一个对象(只是清空重填),要连聊天 id 一起比。 */
function chatStillOpen(chat: STMessage[], chatId: string | undefined): boolean {
  const now = getContext();
  return now?.chat === chat && now.getCurrentChatId?.() === chatId;
}

function rememberReplyLeaf(chat: STMessage[], chatId: string | undefined, floor: number): void {
  const m = chat[floor];
  const leaf = getLeaf(m);
  replyLeafSnapshot = m && leaf && leafValid(m) ? { chat, chatId, floor, leafId: leaf.id, text: cleanBody(m.mes) } : null;
}

/** 立即摘要过的那层,正文之后被续写或编辑过、需要按新内容重写摘要(同步判断,不发请求)。 */
function replyLeafNeedsRefresh(): boolean {
  const snap = replyLeafSnapshot;
  if (!snap || !apiSettings.summarizeOnReplyEnd || !chatStillOpen(snap.chat, snap.chatId)) return false;
  const m = snap.chat[snap.floor];
  const leaf = getLeaf(m);
  return !!m && !!leaf && leaf.id === snap.leafId && leafValid(m) && cleanBody(m.mes) !== snap.text;
}

/**
 * 按新内容重写立即摘要过的那层。保留叶子 id,不触发上层总结;
 * 已并入总结的不重写(重写会拆掉包含它的上层总结),保留原摘要,需要时在楼层面板手动重新摘要。
 */
async function refreshEditedReplyLeaf(): Promise<void> {
  if (!replyLeafNeedsRefresh() || busy || !engineActiveHere() || !apiSettings.autoSummaryEnabled) return;
  const snap = replyLeafSnapshot!;
  const leaf = getLeaf(snap.chat[snap.floor])!;
  if (memory.summaries.some(s => s.childIds?.includes(leaf.id))) { replyLeafSnapshot = null; return; }
  await runSummary(snap.floor, { replaceLeaf: leaf, checkResummary: false, quietIfSourceChanged: true });
  await afterSummaryHideAndInject(snap.chat);
  if (chatStillOpen(snap.chat, snap.chatId) && getLeaf(snap.chat[snap.floor]) !== leaf) rememberReplyLeaf(snap.chat, snap.chatId, snap.floor);
}

/**
 * 回复生成结束:为刚写完的这条回复写摘要;续写结束时按续写后的正文重写。chatId 是回复结束时的聊天,等待期间换了聊天就不再继续。
 * 开了「延后摘要」时这里不用另外处理:maybeSummarizePrevAi 自己把要写的那条往前挪,刚写完的这条不会有摘要,下面的重写和快照也就不会发生。
 */
async function summarizeFinishedReply(chat: STMessage[], chatId: string | undefined): Promise<void> {
  if (!engineActiveHere() || !apiSettings.autoSummaryEnabled || !apiSettings.summarizeOnReplyEnd) return;
  // 上一次摘要还没结束(例如刚重抽,旧回复的摘要仍在请求)时先等它;旧回复已变,那次会放弃写入。
  for (let i = 0; busy && i < 5; i++) await (currentSummaryPromise() ?? Promise.resolve());
  if (busy || !chatStillOpen(chat, chatId)) return;
  const floor = prevAiFloor(chat, false);
  if (floor < 0) return;
  if (leafValid(chat[floor])) { await refreshEditedReplyLeaf(); return; }
  await maybeSummarizePrevAi(false, false, true, true);
  // 先补的是唯一的旧缺口时,接着摘这条新回复
  if (chatStillOpen(chat, chatId) && !leafValid(chat[floor]) && !busy && holesExceptLast(chat).length === 0) {
    await maybeSummarizePrevAi(false, false, true, true);
  }
  if (chatStillOpen(chat, chatId) && leafValid(chat[floor])) rememberReplyLeaf(chat, chatId, floor);
}

/**
 * 手动修改跟着有效摘要走:翻页后不再显示的回复、或 evictFloor 指定的即将被重新生成的那楼,
 * 其摘要上的手动修改移到之前最近一条有效摘要;有改动时重算派生并落盘(注入由随后的刷新处理)。
 */
function moveManualOps(evictFloor?: number): void {
  const chat = getContext()?.chat;
  if (chat && relocateManualOps(chat, evictFloor)) { recomputeDerived(); scheduleLeafFlush(); }
}

/**
 * 绑定事件。摘要触发规则:**只确保「上一条已定稿 AI 消息」有摘要**(单楼增量,非全量)。
 * 进入聊天 / 翻到没摘要的页,都不再自动立刻补摘。
 *  - USER_MESSAGE_RENDERED:发新消息(聊天末尾新出现的用户消息)→ 摘「上一条 AI」(skipLastAi=false)。
 *  - GENERATION_STARTED(regenerate/swipe):末尾 AI 正在被改写,跳过它 → 摘「之前那条 AI」(skipLastAi=true)。
 *  - GENERATION_AFTER_COMMANDS:酒馆选出要发送的楼层之前,同步一次滑动隐藏(syncWindowBeforeGeneration)。
 *  - GENERATION_ENDED(可选「回复结束后立即摘要」,默认关):回复一结束就摘这条回复;之后续写或编辑,按新内容重写。
 *  - MESSAGE_SWIPED / MESSAGE_EDITED:数据随消息跟随 → reactToChatMutation(清坏链+重算+刷新),不在此处生成。
 *    删页之后的那次 MESSAGE_SWIPED 先清理作废的总结,再做兼容检查。
 *  - MESSAGE_SWIPE_DELETED:删掉某一页后,各页上按页码认的摘要和召回记录跟着改号;被删那一页的摘要并进了总结时,
 *    那几条总结作废(同删楼);再刷新一次(有的版本删别的页时不发 MESSAGE_SWIPED)。
 *  - MESSAGE_DELETED:同上,并同步一次滑动隐藏/取消隐藏;上一次召回注入的内容先清掉(见 dropRecallInjection)。
 *  - CHAT_CHANGED:store 负责重载,这里刷新注入。
 */
export function bindEngine(): void {
  const ctx = getContext();
  if (!ctx?.eventSource || !ctx?.eventTypes) return;
  const es = ctx.eventSource;
  const et = ctx.eventTypes;

  normalizeBacklogNotices(ctx.chat ?? []);
  console.log('[棱镜宝书] bindEngine 执行,监听', et.USER_MESSAGE_RENDERED, et.GENERATION_STARTED);

  // 发新消息:此刻末尾 AI 是「上一条已定稿」的回复,从最早缺口开始顺序追赶到它。
  // 立即摘要过的上一条回复之后被编辑过时,先按新内容重写它。
  // 只认聊天末尾新出现的用户消息:/sys、/comment 也发这个事件,酒馆助手重绘楼层时还会对每一楼都发一遍,
  // 那些时候摘要会在回复刚写完时就开始,与「回复结束后立即摘要」是否开启无关。
  const handledUserMessages = new WeakSet<STMessage>();
  es.on(et.USER_MESSAGE_RENDERED, (messageId?: unknown) => {
    const chat = getContext()?.chat ?? [];
    const index = messageId === undefined || messageId === null || messageId === '' ? chat.length - 1 : Number(messageId);
    const message = chat[index];
    if (index !== chat.length - 1 || !message?.is_user || handledUserMessages.has(message)) return;
    handledUserMessages.add(message);
    console.log('[棱镜宝书] USER_MESSAGE_RENDERED → 摘上一条 AI');
    if (summaryUsesMainApi()) { deferSummaryUntilGenerationEnds(); return; }
    if (replyLeafNeedsRefresh()) void refreshEditedReplyLeaf().then(() => maybeSummarizePrevAi(false, false, true));
    else void maybeSummarizePrevAi(false, false, true);
  });

  // 重新生成 / 翻页:聊天末尾实际是 AI 时才视为正在改写并跳过;
  // 末尾是用户楼时(如失败后恢复生成),前一条 AI 已稳定,仍应正常补摘。
  // ⚠️ 这里放行的 type(quiet/impersonate/continue)必须与 handleGenerationIntercept 第一道闸严格一致——
  //    两者口径一旦不同步,重生/翻页会出现「补摘」与「正文生成」并行(见拦截器注释的「关键时序/口径」)。
  if (et.GENERATION_STARTED) {
    es.on(et.GENERATION_STARTED, (type?: string, _opts?: unknown, dryRun?: boolean) => {
      if (dryRun) return;
      if (type === 'quiet' || type === 'impersonate' || type === 'continue') return; // 非真实新回复
      const chat = getContext()?.chat ?? [];
      const skipLastAi = shouldSkipLastAiForGeneration(chat, type);
      // 重新生成会删掉末尾这条回复:它的摘要上若有手动修改，先移到之前最近一条有效摘要(翻页保留原页，由 MESSAGE_SWIPED 处理)。
      if (type === 'regenerate' && skipLastAi) moveManualOps(chat.length - 1);
      console.log('[棱镜宝书] GENERATION_STARTED → 自动摘要, type =', type, '| skipLastAi =', skipLastAi);
      if (summaryUsesMainApi()) { deferSummaryUntilGenerationEnds(); return; }
      if (!skipLastAi && replyLeafNeedsRefresh()) void refreshEditedReplyLeaf().then(() => maybeSummarizePrevAi(false, false, true));
      else void maybeSummarizePrevAi(skipLastAi, false, !skipLastAi);
    });
  }

  // 回复结束后立即摘要(可选,默认关)。口径与札记、世界书的自动生成相同:产出新正文的生成
  // (normal/regenerate/swipe/continue)真正渲染出 AI 回复、且没有被停止,结束后才摘要这条回复。
  // 「回复已渲染」和「生成结束」的先后在流式、非流式下相反,由 ReplyEndTracker 两种都认,一次生成只收尾一次。
  const replyEnd = new ReplyEndTracker();
  let replyTimer: ReturnType<typeof setTimeout> | null = null;
  const clearReplyTimer = () => { if (replyTimer) clearTimeout(replyTimer); replyTimer = null; };
  const scheduleReplySummary = () => {
    if (!apiSettings.summarizeOnReplyEnd) return;
    const ctx = getContext();
    if (!ctx) return;
    const chat = ctx.chat ?? [], count = chat.length, chatId = ctx.getCurrentChatId?.();
    clearReplyTimer();
    replyTimer = setTimeout(() => {
      replyTimer = null;
      if (chatStillOpen(chat, chatId) && chat.length === count) void summarizeFinishedReply(chat, chatId);
    }, REPLY_END_SUMMARY_DELAY_MS);
  };
  if (et.GENERATION_STARTED) {
    es.on(et.GENERATION_STARTED, (type?: string, _opts?: unknown, dryRun?: boolean) => {
      if (!replyEnd.start(type, dryRun)) return;
      clearReplyTimer();
      // 翻页重新生成:新回复写入前,这条消息里还是被换掉那一页的正文,当前时间不能从它取
      const chat = getContext()?.chat ?? [];
      const last = chat[chat.length - 1];
      markRegenerating(type === 'swipe' && last && !last.is_user ? last : null);
    });
  }
  // 酒馆选出要发送的楼层之前同步隐藏(见 syncWindowBeforeGeneration)。返回 Promise,酒馆等它结束才继续。
  // 旧版酒馆没有 GENERATION_AFTER_COMMANDS 时退到 GENERATION_STARTED(同样在选楼层之前);
  // 须排在上面标记翻页的监听器之后。
  const beforeFloorsPicked = et.GENERATION_AFTER_COMMANDS ?? et.GENERATION_STARTED;
  if (beforeFloorsPicked) {
    es.on(beforeFloorsPicked, (type?: string, _opts?: unknown, dryRun?: boolean) => syncWindowBeforeGeneration(type, dryRun));
  }
  if (et.CHARACTER_MESSAGE_RENDERED) {
    es.on(et.CHARACTER_MESSAGE_RENDERED, (floor?: unknown, type?: unknown) => {
      if (replyEnd.render(floor, type)) scheduleReplySummary();
    });
  }
  if (et.GENERATION_STOPPED) es.on(et.GENERATION_STOPPED, () => { clearReplyTimer(); replyEnd.reset(); markRegenerating(null); });
  if (et.GENERATION_ENDED) {
    es.on(et.GENERATION_ENDED, () => {
      // 借用主 API 时推迟的摘要:酒馆在发出这个事件之后才退出生成状态,稍等一拍再看
      if (summaryAfterGeneration) setTimeout(runDeferredSummary, 0);
      markRegenerating(null);
      if (replyEnd.end()) scheduleReplySummary();
    });
  }

  // 以下三事件只让数据/UI 跟随,不主动生成摘要。
  // 删页之后的这次翻页:先清理随被删那一页作废的总结,再做兼容检查(否则会当成残缺的总结进只读保护)
  if (et.MESSAGE_SWIPED) es.on(et.MESSAGE_SWIPED, () => {
    if (takePageDeleted()) pruneAndReport('page');
    checkCompatibility(); moveManualOps(); reactToChatMutation();
  });
  // 删掉一条回复的某一页(「删除这一页」、/delswipe、TT 的选页窗口):后面各页往前挪了一位,按页码认的记录跟着改号,
  // 否则挪上来那一页的摘要失效、别的页带过来的旧副本却可能对上新位置(见 swipePages.ts,各版本酒馆发事件时的状态也在那里)。
  // 消息上的摘要是被删那一页的时,先把它上面的手动修改移到之前最近一条有效摘要(同重新生成)。
  // 只读保护期间照样换算页码(不换算的话保护解除后页码就错开了),只是不移手动修改、不清理总结。
  // 被删那一页的摘要已经并进总结时,那几条总结作废(同删楼):消息上已经不是被删那一页的数据时这里就清理;
  // 还是的话(原版删显示中的那一页),由随后的「翻页」事件在兼容检查之前清理,或由下面那次刷新清理,哪个先到算哪个。
  // 有的版本删别的页时不再发「翻页」事件,所以这里总要刷新一次(与随后的「翻页」事件合并)。
  if (et.MESSAGE_SWIPE_DELETED) es.on(et.MESSAGE_SWIPE_DELETED, (data?: { messageId?: unknown; swipeId?: unknown; newSwipeId?: unknown }) => {
    const ctx = getContext();
    const chat = ctx?.chat;
    const floor = Number(data?.messageId);
    const deleted = Number(data?.swipeId);
    const message = Number.isInteger(floor) ? chat?.[floor] : undefined;
    if (!chat || !message || message.is_user || !Number.isInteger(deleted) || deleted < 0) return;
    const next = data?.newSwipeId;
    shiftSummaryFailures(message, deleted);
    const result = renumberPagesAfterDelete(message, deleted, typeof next === 'number' && Number.isInteger(next) && next >= 0 ? next : undefined);
    if (result.evict) moveManualOps(floor);
    if (!memoryWriteIssue()) {
      pageDeletedIn = { chat, chatId: ctx?.getCurrentChatId?.() };
      pruneAndReport('page');
    }
    reactToChatMutation();
  });
  // 编辑消息:先把该楼正文里 <bbs_items> 旁注的改动反向同步回叶子 delta(用户手改物品),
  // 再走通用善后(清坏链/重算/刷新)。延迟一拍确保 ST 已把编辑写回 chat[messageId].mes。
  if (et.MESSAGE_EDITED) {
    es.on(et.MESSAGE_EDITED, (messageId?: number) => {
      setTimeout(() => {
        if (typeof messageId === 'number') {
          try { syncItemLogFromMessage(messageId); } catch (e) { console.warn('[棱镜宝书] 物品旁注反解析失败', e); }
        }
        reactToChatMutation();
      }, 0);
    });
  }
  // 删掉楼层:上一次召回注入的内容是照删楼前的剧情取回的,先清掉(下一次生成前会重新召回或沿用记着的结果)
  if (et.MESSAGE_DELETED) es.on(et.MESSAGE_DELETED, () => { dropRecallInjection(); reactToChatMutation(true); });

  // TT 酒馆读完没载入的回复分页、重新核对之后(见 memory/coldPages.ts):补做读入期间暂停的清理,刷新派生和注入
  onColdPagesLoaded(() => {
    if (!memoryWriteIssue()) pruneAndReport('cold');
    recomputeDerived();
    refreshInjection();
  });

  // AI 新回复落定:不一定会触发摘要(自动摘要关闭 / 它不是「上一条 AI」),
  // 但「未摘要楼层」列表必须跟上新增的 AI 楼,故无条件重算一次派生缓存(不发请求)。
  // 保留窗口随新回复前移,隐藏也跟着同步,摘要页的楼层光谱和实际发送的全文楼层才一致。
  // 酒馆助手等脚本重绘楼层时会对很多楼连发这个事件,长聊天每次重算要几十毫秒,合并成一次。
  let renderedTimer: ReturnType<typeof setTimeout> | null = null;
  if (et.CHARACTER_MESSAGE_RENDERED) {
    es.on(et.CHARACTER_MESSAGE_RENDERED, () => {
      if (renderedTimer) clearTimeout(renderedTimer);
      renderedTimer = setTimeout(() => {
        renderedTimer = null;
        recomputeDerived();
        if (engineActiveHere() && apiSettings.autoSummaryEnabled) void syncWindowAndInjection(getContext()?.chat ?? [], false);
      }, RENDERED_RECOMPUTE_DELAY_MS);
    });
  }

  if (et.CHAT_CHANGED) {
    es.on(et.CHAT_CHANGED, () => {
      // 记忆重载由 store 的 CHAT_CHANGED 监听负责;此处仅在其后刷新注入
      markRegenerating(null);
      pageDeletedIn = null; // 删页标记属于上个聊天
      replyEnd.reset(); // 还没收尾的那次生成属于上个聊天
      summaryAfterGeneration = false; // 推迟的摘要属于上个聊天
      clearRecallInjection(); // 切聊天先抹掉上个聊天的召回残留(新聊天下次生成再重算)
      clearRecallDebug(); // 「上次召回」的面板和快捷回复按钮也只说当前聊天
      clearResummaryHold(); // 总结的暂停记录只对当前聊天有效,切换聊天后清除(切回来时照常再试一次)
      resetSummaryDiagnostics(); // 摘要失败的诊断只属于出错的那个聊天,切回来也不恢复
      setTimeout(() => {
        normalizeBacklogNotices(getContext()?.chat ?? []);
        refreshInjection();
      }, 0);
    });
  }

  // 总开关切换:关闭→清掉已注入的记忆槽(不动已隐藏楼层与已存摘要,符合「已有数据不处理」);
  // 开启→把当前记忆重新注入回上下文。仅响应切换,不在首帧触发。
  watch(
    () => apiSettings.enabled,
    on => (on ? refreshInjection() : clearInjection()),
  );

  // 自动摘要开关切换:时间标签(隐藏正则 + 固定提示词)随它启停,不再独立开关。
  watch(
    () => apiSettings.autoSummaryEnabled,
    () => {
      syncTimeTagRegex();
      refreshInjection();
    },
  );

  // 仅摘要模式切换后立即刷新持久化的 ST 提示槽;正文中的既有旁注不主动清理。
  watch(
    () => [apiSettings.summaryOnlyMode, apiSettings.memoryBudgetTokens, apiSettings.prompts.timeTag, apiSettings.injection],
    () => { clearRecallInjection(); refreshInjection(); },
    { deep: true },
  );

  // 继续写不会触发新召回，模型、条数或启用状态改变时立即清空旧内容并重算预算。
  watch(
    () => [apiSettings.vector, apiSettings.keepRecent],
    () => { clearRecallInjection(); refreshInjection(); },
    { deep: true },
  );
  // 不将密钥或其摘要写入缓存。实际切换凭据时只让既有缓存失效。
  watch(
    () => [apiSettings.vector.embedding.key, apiSettings.vector.queryRewrite.key, apiSettings.vector.rerank.key],
    () => invalidateRecallCache(),
  );

  // 「延后摘要」改了:当前状态在提示词里的位置跟着变(见 inject.ts 的 delayedStateDepth)。
  watch(() => apiSettings.summaryDelayFloors, () => refreshInjection());
}
