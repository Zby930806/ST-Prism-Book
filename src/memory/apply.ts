import { apiSettings } from '@/api/settings';
import { getContext, setMessageText, type STMessage } from '@/st/context';
import { fmtItemLogInline } from './prompts';
import { lifeDetailSubject, mergeLifeDetailsOp, sameLifeDetail } from './lifeDetails';
import { applyKnowledgeOps, cleanKnowledgeOps, finalizeKnowledge, knowledgeNames, knowledgeOf, renameKnowledgeSubject, type KnowledgeFinalizeContext } from './knowledge';
import { mergeProtagonistDelta } from './protagonist';
import { applyNpcAffinity, cleanNpcAffinityLevel } from './npcRelations';
import { memory, memoryWriteIssue, assertMemoryWritable, recomputeDerived, saveMemory, scheduleColdPageLoad, scheduleLeafFlush } from './store';
import { coldPageInfo } from './coldPages';
import { writeCurrentLeaf } from './swipePages';
import { readItemsTagText, writeItemLogTag, writeVarLogTag } from './timeTag';
import { calculateRelativeDays, parseStoryDate } from './timeRel';
import { scheduleVectorIndex } from './vector';
import { invalidateRecallCache } from './vector/cache';
import { dropRecallInjection } from './vector/slot';
import { createEmptyMemory, NPC_ENRICH_FIELDS } from './types';
import type { BaibaiMemory, ItemDelta, ItemLogEntry, JsonValue, KnowledgeOp, LeafExtra, LifeDetailAdd, LifeDetailUpdate, MemLifeDetail, MemNpc, MemPlan, MemScene, MemSecret, MemSummary, NpcAffinity, NpcDelta, NpcEnrichment, NpcPresence, NpcRename, PlanResolveItem, PlanUpdate, ProtagonistDelta, SceneDelta, SceneFocus, SceneOp, SceneReparent, SecretAdd, SecretUpdate, StoredDelta, SummaryDelta, VarOp, VarTemplate, VarTier } from './types';

// 供既有调用方继续从 apply 取在场类型;定义在 types.ts 与名册展示共用。
export type { NpcPresence } from './types';

let idSeq = 0;
/** 生成稳定唯一 id(不依赖 random;时间走 nowMs 便于测试注入) */
function uid(prefix: string): string {
  idSeq += 1;
  return `${prefix}_${nowMs()}_${idSeq}`;
}

// 单点封装时间获取,测试可 mock
function nowMs(): number {
  return Date.now();
}

function norm(s: string): string {
  return s.trim().toLowerCase();
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function scalarText(v: unknown): string {
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number' || typeof v === 'boolean') return String(v).trim();
  return '';
}

function optText(v: unknown): string | undefined {
  return scalarText(v) || undefined;
}

/** 覆盖补丁文本:undefined=未提供;空字符串=明确清空。 */
function patchText(v: unknown): string | undefined {
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number' || typeof v === 'boolean') return String(v).trim();
  return undefined;
}

function optBool(v: unknown): boolean | undefined {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (s === 'true') return true;
    if (s === 'false') return false;
  }
  return undefined;
}

function optNumber(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v.trim());
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function arr(v: unknown): unknown[] {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

function namedText(v: unknown, keys: string[] = ['name', 'id', 'content']): string {
  const direct = scalarText(v);
  if (direct) return direct;
  if (!isRecord(v)) return '';
  for (const key of keys) {
    const s = scalarText(v[key]);
    if (s) return s;
  }
  return '';
}

function cleanTextList(v: unknown, keys?: string[]): string[] {
  return arr(v).map(x => namedText(x, keys)).filter(Boolean);
}

function cleanPath(v: unknown): string[] {
  if (Array.isArray(v)) return normScenePath(v);
  const s = scalarText(v);
  return s ? [s] : [];
}

function cleanItemDelta(raw: unknown): ItemDelta | null {
  if (!isRecord(raw)) {
    const name = scalarText(raw);
    return name ? { name } : null;
  }
  const name = namedText(raw, ['name', 'item', 'id']);
  if (!name) return null;
  return {
    name,
    desc: optText(raw.desc),
    qty: optNumber(raw.qty),
    carried: optBool(raw.carried),
    location: optText(raw.location),
  };
}

function cleanItemList(v: unknown): ItemDelta[] {
  return arr(v).map(cleanItemDelta).filter((x): x is ItemDelta => !!x);
}

/**
 * 建点宽、描述严:add 可以不带 desc(写不出稳定特征就只建节点);update 须带 desc,
 * 空字符串=清除错填的描述(节点保留),不带 desc 的 update 无事可做,丢弃。
 */
function cleanSceneDelta(raw: unknown, op: 'add' | 'update'): SceneDelta | null {
  if (!isRecord(raw)) return null;
  const path = cleanPath(raw.path);
  if (!path.length) return null;
  if (op === 'add') {
    const desc = optText(raw.desc);
    return desc ? { path, desc } : { path };
  }
  const desc = patchText(raw.desc);
  return desc === undefined ? null : { path, desc };
}

function cleanSceneList(v: unknown, op: 'add' | 'update'): SceneDelta[] {
  return arr(v).map(x => cleanSceneDelta(x, op)).filter((x): x is SceneDelta => !!x);
}

function cleanSceneReparent(raw: unknown): SceneReparent | null {
  if (!isRecord(raw)) return null;
  const node = cleanPath(raw.node);
  const newPath = cleanPath(raw.newPath);
  if (!node.length || !newPath.length) return null;
  const descs: Record<string, string> = {};
  if (isRecord(raw.descs)) {
    for (const [k, v] of Object.entries(raw.descs)) {
      const key = scalarText(k);
      const val = optText(v);
      if (key && val) descs[key] = val;
    }
  }
  return { node, newPath, descs };
}

function cleanSceneReparentList(v: unknown): SceneReparent[] {
  return arr(v).map(cleanSceneReparent).filter((x): x is SceneReparent => !!x);
}

function cleanSceneOp(raw: unknown): SceneOp | null {
  if (!isRecord(raw)) return null;
  if (raw.op === 'add' || raw.op === 'update') {
    const entry = cleanSceneDelta(raw, raw.op);
    return entry ? { op: raw.op, ...entry } : null;
  }
  if (raw.op === 'reparent') {
    const entry = cleanSceneReparent(raw);
    return entry ? { op: 'reparent', ...entry } : null;
  }
  if (raw.op === 'remove') {
    const path = cleanPath(raw.path);
    return path.length ? { op: 'remove', path } : null;
  }
  return null;
}

function cleanSceneOpList(v: unknown): SceneOp[] {
  return arr(v).map(cleanSceneOp).filter((x): x is SceneOp => !!x);
}

function cleanNpcDelta(raw: unknown, preserveEvidence = false): NpcDelta | null {
  if (!isRecord(raw)) {
    const name = scalarText(raw);
    return name ? { name } : null;
  }
  const name = namedText(raw, ['name', 'npc', 'id']);
  if (!name) return null;
  // 性别、年龄、ties、亲密记录、性格:模型输出的空串当作省略(不让随手填的空字段洗掉档案);
  // 存储数据里的空串只来自手动编辑的清空,保留下来,重放时才能清掉。
  const archiveText = preserveEvidence ? patchText : optText;
  return {
    name,
    gender: archiveText(raw.gender),
    age: archiveText(raw.age),
    ageTime: optText(raw.ageTime),
    // 档案纠错也允许明确清空;省略仍保持,不自动猜测哪些内容过期。
    relation: patchText(raw.relation),
    affinityInner: cleanNpcAffinityLevel(raw.affinityInner),
    affinityOuter: cleanNpcAffinityLevel(raw.affinityOuter),
    affinityNote: patchText(raw.affinityNote),
    ties: archiveText(raw.ties),
    intimacy: archiveText(raw.intimacy),
    title: patchText(raw.title),
    // 显式空串可清除误填的临时外貌;省略仍保持,不做关键词自动迁移。
    desc: patchText(raw.desc),
    personality: archiveText(raw.personality),
    // 即时层(覆盖型快照)用 patchText:省略=保持旧值,空字符串=明确清空(痊愈/脱下)。
    // 与 cleanProtagonistDelta 同语义;optText 会把空串洗成 undefined,导致永远无法清空。
    outfit: patchText(raw.outfit),
    condition: patchText(raw.condition),
    important: optBool(raw.important),
    follow: optBool(raw.follow),
    // 同 outfit/condition 的补丁语义:省略=保持旧值,空字符串=明确清空(离场且去向未明 → 所在不明)。
    // 此前用 optText 会把空串洗成 undefined,导致 AI 无法清掉旧地点、离场后仍被判为在场。
    location: patchText(raw.location),
    ...(preserveEvidence ? {
      locationStale: optBool(raw.locationStale),
      lastKnownLocation: isRecord(raw.lastKnownLocation) && typeof raw.lastKnownLocation.place === 'string' && raw.lastKnownLocation.place.trim()
        ? { place: raw.lastKnownLocation.place.trim(), time: scalarText(raw.lastKnownLocation.time), leafId: scalarText(raw.lastKnownLocation.leafId) } : undefined,
      // 伤情锚点同属内部证据:手动改名、带数据建新对话时沿用原记录时间;模型输出不得自带。
      conditionTime: optText(raw.conditionTime),
      // 曾用名同属内部数据:带数据建新对话的种子叶子写入,重放时并入角色的曾用名。
      formerNames: (() => { const names = [...new Set(cleanTextList(raw.formerNames))]; return names.length ? names : undefined; })(),
    } : {}),
  };
}

function cleanNpcList(v: unknown, preserveEvidence = false): NpcDelta[] {
  return arr(v).map(n => cleanNpcDelta(n, preserveEvidence)).filter((x): x is NpcDelta => !!x);
}

/** 改名:from/to 都要非空且不同;evidence 只用于解析校验,这里丢弃。 */
function cleanNpcRenameList(v: unknown): NpcRename[] {
  return arr(v).flatMap(raw => {
    if (!isRecord(raw)) return [];
    const from = scalarText(raw.from);
    const to = scalarText(raw.to);
    return from && to && norm(from) !== norm(to) ? [{ from, to }] : [];
  });
}

/**
 * 清洗局势卡快照,三态语义与 patchText 同族:
 *  - undefined → undefined(未提供=不更新)
 *  - null      → null(明确清空:场面彻底结束/章节落幕)
 *  - 对象      → 规范化后的整卡(缺局面一句话则视为无效更新,不当清空)
 */
function cleanSceneFocus(raw: unknown): SceneFocus | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (!isRecord(raw)) return undefined;
  const situation = optText(raw.situation);
  if (!situation) return undefined;
  const out: SceneFocus = { situation, participants: cleanTextList(raw.participants) };
  // currentFocus 已废弃:不再提示 AI 输出,此处仅为重放旧 delta 保留兼容
  const currentFocus = optText(raw.currentFocus);
  if (currentFocus) out.currentFocus = currentFocus;
  const tension = optText(raw.tension);
  if (tension) out.tension = tension;
  const pendingBeat = optText(raw.pendingBeat);
  if (pendingBeat) out.pendingBeat = pendingBeat;
  return out;
}

/** 清洗生活细节 add:text 必填;topics/anchors 各留前几个短词。keepId 只用于已存储的手动条目。 */
function cleanLifeDetailAdd(raw: unknown, keepId = false): LifeDetailAdd | null {
  if (!isRecord(raw)) return null;
  const text = optText(raw.text);
  if (!text) return null;
  const out: LifeDetailAdd = { text };
  const id = keepId ? cleanExplicitId(raw.id, 'detail') : undefined;
  if (id) out.id = id;
  const subject = typeof raw.subject === 'string' ? raw.subject.trim() : '';
  if (subject) out.subject = subject;
  const topics = cleanTextList(raw.topics).slice(0, 3);
  if (topics.length) out.topics = topics;
  const anchors = cleanTextList(raw.anchors).slice(0, 5);
  if (anchors.length) out.anchors = anchors;
  const until = optText(raw.until);
  if (until) out.until = until;
  return out;
}
function cleanLifeDetailAddList(v: unknown, keepId = false): LifeDetailAdd[] {
  return arr(v).map(x => cleanLifeDetailAdd(x, keepId)).filter((x): x is LifeDetailAdd => !!x);
}

/** 清洗生活细节 update:稳定 id 必填;tier 仅手动 op 出现,透传合法值。 */
function cleanLifeDetailUpdate(raw: unknown): (LifeDetailUpdate & { tier?: 'pinned' | 'active' | 'archive' }) | null {
  if (!isRecord(raw)) return null;
  const id = optText(raw.id);
  if (!id) return null;
  const out: LifeDetailUpdate & { tier?: 'pinned' | 'active' | 'archive' } = { id };
  const subject = typeof raw.subject === 'string' ? raw.subject.trim() : '';
  if (subject) out.subject = subject;
  const text = optText(raw.text);
  if (text) out.text = text;
  if (raw.topics !== undefined) out.topics = cleanTextList(raw.topics).slice(0, 3);
  if (raw.anchors !== undefined) out.anchors = cleanTextList(raw.anchors).slice(0, 5);
  if (raw.until !== undefined) out.until = optText(raw.until) ?? ''; // 空串=清除时效
  const tier = optText(raw.tier);
  if (tier === 'pinned' || tier === 'active' || tier === 'archive') out.tier = tier;
  return out;
}
function cleanLifeDetailUpdateList(v: unknown): (LifeDetailUpdate & { tier?: 'pinned' | 'active' | 'archive' })[] {
  return arr(v).map(cleanLifeDetailUpdate).filter((x): x is LifeDetailUpdate & { tier?: 'pinned' | 'active' | 'archive' } => !!x);
}

/** 信息差名单:去空白、去重,最多 12 人。 */
function cleanNameList(v: unknown): string[] {
  return [...new Set(cleanTextList(v, ['name']))].slice(0, 12);
}

/** 清洗信息差 add:内容必填;名单可空(可以只记知情者或只记不知情者)。keepId 只用于已存储的手动条目。 */
function cleanSecretAdd(raw: unknown, keepId = false): SecretAdd | null {
  if (!isRecord(raw)) return null;
  const content = optText(raw.content);
  if (!content) return null;
  const out: SecretAdd = { content };
  const id = keepId ? cleanExplicitId(raw.id, 'secret') : undefined;
  if (id) out.id = id;
  const knownBy = cleanNameList(raw.knownBy);
  const unaware = cleanNameList(raw.unaware);
  if (knownBy.length) out.knownBy = knownBy;
  if (unaware.length) out.unaware = unaware;
  return out;
}
function cleanSecretAddList(v: unknown, keepId = false): SecretAdd[] {
  return arr(v).map(x => cleanSecretAdd(x, keepId)).filter((x): x is SecretAdd => !!x);
}

/** 清洗信息差 update:id 必填;给出的名单整体覆盖(空数组=清空),省略=保持。 */
function cleanSecretUpdate(raw: unknown): SecretUpdate | null {
  if (!isRecord(raw)) return null;
  const id = optText(raw.id);
  if (!id) return null;
  const out: SecretUpdate = { id };
  const content = optText(raw.content);
  if (content) out.content = content;
  if (raw.knownBy !== undefined) out.knownBy = cleanNameList(raw.knownBy);
  if (raw.unaware !== undefined) out.unaware = cleanNameList(raw.unaware);
  return Object.keys(out).length > 1 ? out : null;
}
function cleanSecretUpdateList(v: unknown): SecretUpdate[] {
  return arr(v).map(cleanSecretUpdate).filter((x): x is SecretUpdate => !!x);
}

/** internal=true 时保留伤情锚点(带数据建新对话、手动编辑);模型输出走 finalizeDelta,不带锚点。 */
function cleanProtagonistDelta(raw: unknown, internal = false): ProtagonistDelta | null {
  if (!isRecord(raw)) return null;
  const out: ProtagonistDelta = {};
  for (const key of ['gender', 'age', 'ageTime', 'identity', 'appearance', 'outfit', 'condition'] as const) {
    const value = patchText(raw[key]);
    if (value !== undefined) out[key] = value;
  }
  const conditionTime = internal ? optText(raw.conditionTime) : undefined;
  if (conditionTime) out.conditionTime = conditionTime;
  return Object.keys(out).length ? out : null;
}

type PlanAdd = { kind: 'plan' | 'suspense'; content: string; createdTime?: string; targetTime?: string; id?: string };

/** 显式稳定 id 只认插件自己生成的格式(kind:任意#数字),模型输出不走这里(keepId=false)。 */
function cleanExplicitId(v: unknown, kind: 'plan' | 'detail' | 'secret'): string | undefined {
  const id = typeof v === 'string' ? v.trim() : '';
  return id && id.startsWith(`${kind}:`) && /#\d+$/.test(id) ? id : undefined;
}

function cleanPlanAdd(raw: unknown, keepId = false): PlanAdd | null {
  if (!isRecord(raw)) {
    const content = scalarText(raw);
    return content ? { kind: 'plan', content } : null;
  }
  const content = namedText(raw, ['content', 'text', 'name']);
  if (!content) return null;
  const out: PlanAdd = {
    kind: raw.kind === 'suspense' ? 'suspense' : 'plan',
    content,
    createdTime: optText(raw.createdTime),
    targetTime: optText(raw.targetTime),
  };
  const id = keepId ? cleanExplicitId(raw.id, 'plan') : undefined;
  if (id) out.id = id;
  return out;
}

function cleanPlanAddList(v: unknown, keepId = false): PlanAdd[] {
  return arr(v).map(x => cleanPlanAdd(x, keepId)).filter((x): x is PlanAdd => !!x);
}

function cleanPlanUpdateList(v: unknown): PlanUpdate[] {
  return arr(v).flatMap(raw => {
    if (!isRecord(raw) || typeof raw.id !== 'string' || !raw.id.trim() ||
      typeof raw.content !== 'string' || !raw.content.trim() ||
      ('targetTime' in raw && raw.targetTime !== null && typeof raw.targetTime !== 'string')) return [];
    const update: PlanUpdate = { id: raw.id.trim(), content: raw.content.trim() };
    if (typeof raw.targetTime === 'string') update.targetTime = raw.targetTime.trim();
    else if (raw.targetTime === null) update.targetTime = ''; // 模型常用 null 表示没有期限:与空字符串一样,撤销旧期限
    return [update];
  });
}

function cleanStoredPlanResolve(raw: unknown): PlanResolveItem | null {
  const id = namedText(raw, ['id', 'planId', 'ref']);
  if (!id) return null;
  if (!isRecord(raw)) return id;
  const out: Exclude<PlanResolveItem, string> = { id };
  if (raw.outcome === 'done' || raw.outcome === 'cancelled' || raw.outcome === 'failed') out.outcome = raw.outcome;
  const reason = optText(raw.reason);
  if (reason) out.reason = reason;
  return out;
}

function cleanStoredPlanResolveList(v: unknown): PlanResolveItem[] {
  return arr(v).map(cleanStoredPlanResolve).filter((x): x is PlanResolveItem => !!x);
}

function cleanStoredDelta(raw: StoredDelta): StoredDelta {
  if (!isRecord(raw)) return {};
  const out: StoredDelta = {};
  const time = optText(raw.time);
  const location = optText(raw.location);
  const locationPath = cleanPath(raw.locationPath);
  if (time) out.time = time;
  if (location) out.location = location;
  if (raw.locationPath !== undefined) out.locationPath = locationPath;
  const sceneFocus = cleanSceneFocus(raw.sceneFocus);
  if (sceneFocus !== undefined) out.sceneFocus = sceneFocus;
  const protagonist = cleanProtagonistDelta(raw.protagonist, true);
  if (protagonist) out.protagonist = protagonist;

  if (isRecord(raw.items)) {
    const items: NonNullable<StoredDelta['items']> = {};
    const add = cleanItemList(raw.items.add);
    const update = cleanItemList(raw.items.update);
    const remove = cleanTextList(raw.items.remove, ['name', 'item', 'id']);
    if (add.length) items.add = add;
    if (update.length) items.update = update;
    if (remove.length) items.remove = remove;
    if (Object.keys(items).length) out.items = items;
  }

  if (isRecord(raw.scenes)) {
    const scenes: NonNullable<StoredDelta['scenes']> = {};
    const add = cleanSceneList(raw.scenes.add, 'add');
    const update = cleanSceneList(raw.scenes.update, 'update');
    const reparent = cleanSceneReparentList(raw.scenes.reparent);
    const remove = arr(raw.scenes.remove).map(cleanPath).filter(p => p.length);
    const ops = cleanSceneOpList(raw.scenes.ops);
    if (add.length) scenes.add = add;
    if (update.length) scenes.update = update;
    if (reparent.length) scenes.reparent = reparent;
    if (remove.length) scenes.remove = remove;
    if (ops.length) scenes.ops = ops;
    if (Object.keys(scenes).length) out.scenes = scenes;
  }

  if (isRecord(raw.npcs)) {
    const npcs: NonNullable<StoredDelta['npcs']> = {};
    const add = cleanNpcList(raw.npcs.add, true);
    const update = cleanNpcList(raw.npcs.update, true);
    const rename = cleanNpcRenameList(raw.npcs.rename);
    const remove = cleanTextList(raw.npcs.remove, ['name', 'npc', 'id']);
    if (add.length) npcs.add = add;
    if (update.length) npcs.update = update;
    if (rename.length) npcs.rename = rename;
    if (remove.length) npcs.remove = remove;
    if (Object.keys(npcs).length) out.npcs = npcs;
  }

  if (isRecord(raw.plans)) {
    const plans: NonNullable<StoredDelta['plans']> = {};
    const add = cleanPlanAddList(raw.plans.add, true);
    const update = cleanPlanUpdateList(raw.plans.update);
    const resolve = cleanStoredPlanResolveList(raw.plans.resolve);
    const remove = cleanTextList(raw.plans.remove, ['id', 'planId']);
    const reopen = cleanTextList(raw.plans.reopen, ['id', 'planId']);
    if (add.length) plans.add = add;
    if (update.length) plans.update = update;
    if (resolve.length) plans.resolve = resolve;
    if (remove.length) plans.remove = remove;
    if (reopen.length) plans.reopen = reopen;
    if (Object.keys(plans).length) out.plans = plans;
  }

  if (isRecord(raw.lifeDetails)) {
    const lifeDetails: NonNullable<StoredDelta['lifeDetails']> = {};
    const add = cleanLifeDetailAddList(raw.lifeDetails.add, true);
    const update = cleanLifeDetailUpdateList(raw.lifeDetails.update);
    const archive = cleanTextList(raw.lifeDetails.archive, ['id', 'ref', 'detailId']);
    const remove = cleanTextList(raw.lifeDetails.remove, ['id', 'ref', 'detailId']);
    if (add.length) lifeDetails.add = add;
    if (update.length) lifeDetails.update = update;
    if (archive.length) lifeDetails.archive = archive;
    if (remove.length) lifeDetails.remove = remove;
    if (Object.keys(lifeDetails).length) out.lifeDetails = lifeDetails;
  }

  if (isRecord(raw.secrets)) {
    const secrets: NonNullable<StoredDelta['secrets']> = {};
    const add = cleanSecretAddList(raw.secrets.add, true);
    const update = cleanSecretUpdateList(raw.secrets.update);
    const resolve = cleanTextList(raw.secrets.resolve, ['id', 'secretId']);
    const remove = cleanTextList(raw.secrets.remove, ['id', 'secretId']);
    const reopen = cleanTextList(raw.secrets.reopen, ['id', 'secretId']);
    if (add.length) secrets.add = add;
    if (update.length) secrets.update = update;
    if (resolve.length) secrets.resolve = resolve;
    if (remove.length) secrets.remove = remove;
    if (reopen.length) secrets.reopen = reopen;
    if (Object.keys(secrets).length) out.secrets = secrets;
  }

  const knowledge = cleanKnowledgeOps(raw.knowledge);
  if (knowledge.length) out.knowledge = knowledge;

  const varOps = finalizeVarOps(raw.varOps);
  if (varOps.length) out.varOps = varOps;
  return out;
}

/**
 * V2 转换保守验收：复用正式重放清洗器，不能给会被静默丢弃的旧状态盖上 V1 标记。
 * 普通扩展元数据留在摘要节点上保留；delta 内的未知字段属于未确认的状态语义。
 */
export function legacyDeltaIssue(raw: unknown): string | null {
  if (!isRecord(raw)) return '状态变化不是对象';
  const known = new Set(['time', 'location', 'locationPath', 'sceneFocus', 'protagonist', 'items', 'scenes', 'npcs', 'plans', 'lifeDetails', 'secrets', 'varOps']);
  for (const key of Object.keys(raw)) if (!known.has(key)) return '未识别的状态字段：' + key;
  for (const key of ['items', 'scenes', 'npcs', 'plans', 'lifeDetails', 'secrets', 'protagonist']) {
    if (raw[key] !== undefined && !isRecord(raw[key])) return '状态字段结构不明确：' + key;
  }
  const operations: Record<string, string[]> = {
    items: ['add', 'update', 'remove'], scenes: ['add', 'update', 'reparent', 'remove', 'ops'],
    npcs: ['add', 'update', 'rename', 'remove'], plans: ['add', 'update', 'resolve', 'remove', 'reopen'],
    lifeDetails: ['add', 'update', 'archive', 'remove'], secrets: ['add', 'update', 'resolve', 'remove', 'reopen'],
  };
  for (const [key, names] of Object.entries(operations)) {
    const group = raw[key];
    if (isRecord(group)) for (const op of Object.keys(group)) {
      if (!names.includes(op)) return '未识别的状态操作：' + key + '.' + op;
    }
  }
  const cleaned = cleanStoredDelta(raw as StoredDelta);
  const empty = (value: unknown): boolean => value === undefined || value === '' ||
    (Array.isArray(value) && value.length === 0) || (isRecord(value) && Object.keys(value).length === 0);
  const dropped = (source: unknown, target: unknown, where: string): string | null => {
    if (empty(source) && target === undefined) return null; // 明确的空操作不改变状态
    if (Array.isArray(source)) {
      if (!Array.isArray(target) || source.length !== target.length) return where;
      for (let i = 0; i < source.length; i++) { const bad = dropped(source[i], target[i], where + '[' + i + ']'); if (bad) return bad; }
      return null;
    }
    if (isRecord(source)) {
      if (!isRecord(target)) return where;
      for (const key of Object.keys(source)) { const bad = dropped(source[key], target[key], where + '.' + key); if (bad) return bad; }
      return null;
    }
    if (source === target) return null;
    if (source != null && target != null && String(source).trim() === String(target).trim()) return null;
    return where;
  };
  const lost = dropped(raw, cleaned, 'delta');
  return lost ? '该状态不能完整重放：' + lost : null;
}

/* ============ 确定性 id ============ */

/** 物品 id:按规范化名,故重放幂等、手动 op 可稳定引用 */
export function itemId(name: string): string {
  return `item:${norm(name)}`;
}
/** NPC id:按规范化名,故重放幂等、手动 op 可稳定引用 */
export function npcId(name: string): string {
  return `npc:${norm(name)}`;
}
/** 计划 id:产生它的叶子 id + 在该叶子 add 数组里的序号 */
export function planId(leafId: string, addIndex: number): string {
  return `plan:${leafId}#${addIndex}`;
}

/** 生活细节 id:产生它的叶子 id + 在该叶子 add 数组里的序号(与 planId 同构) */
export function detailId(leafId: string, addIndex: number): string {
  return `detail:${leafId}#${addIndex}`;
}

/** 信息差 id:产生它的叶子 id + 在该叶子 add 数组里的序号(与 planId 同构) */
export function secretId(leafId: string, addIndex: number): string {
  return `secret:${leafId}#${addIndex}`;
}

/**
 * 同一叶子上三部分新增条目的 id 序号分段,避免互相撞号:
 * delta(模型结果)从 0 起;migratedDelta(Horae 迁移)从 MIGRATED_ADD_BASE 起;
 * manualOps(手动修改)写入时分配显式 id,序号从 MANUAL_ADD_BASE 起,叶子移动后 id 不变。
 */
export const MIGRATED_ADD_BASE = 5000;
export const MANUAL_ADD_BASE = 10000;

/** 从一条 resolve 指令取稳定 plan id(兼容裸字符串旧数据) */
export function resolveEntryId(r: PlanResolveItem): string {
  return typeof r === 'string' ? r : r.id;
}

/** 规范化场景路径:逐段 trim,丢弃空段。返回干净的原文路径(保留大小写,仅去首尾空白) */
export function normScenePath(path: string[] | undefined): string[] {
  if (!Array.isArray(path)) return [];
  return path.map(s => String(s ?? '').trim()).filter(Boolean);
}
/** 场景 id:按规范化路径(小写、'/'分隔),故重放幂等、手动 op 可稳定引用 */
export function sceneId(path: string[]): string {
  return `scene:${normScenePath(path).map(norm).join('/')}`;
}

/** Index used to resolve item storage text against the scene tree. */
export interface SceneLocationIndex {
  byId: Map<string, MemScene>;
  byParent: Map<string, MemScene[]>;
  byName: Map<string, MemScene[]>;
}

function sceneLocationKey(s: string | undefined): string {
  return (s ?? '').replace(/[\uFE0E\uFE0F]/g, '').trim().toLowerCase();
}

function sortLocationCandidates(arr: MemScene[]): MemScene[] {
  return arr.sort((a, b) =>
    sceneLocationKey(b.name).length - sceneLocationKey(a.name).length
    || b.path.length - a.path.length
    || a.createdAt - b.createdAt,
  );
}

export function buildSceneLocationIndex(scenes: MemScene[]): SceneLocationIndex {
  const byId = new Map<string, MemScene>();
  const byParent = new Map<string, MemScene[]>();
  const byName = new Map<string, MemScene[]>();

  for (const s of scenes) {
    byId.set(s.id, s);

    const siblings = byParent.get(s.parentId) ?? [];
    siblings.push(s);
    byParent.set(s.parentId, siblings);

    const nameKey = sceneLocationKey(s.name);
    if (nameKey) {
      const sameName = byName.get(nameKey) ?? [];
      sameName.push(s);
      byName.set(nameKey, sameName);
    }
  }

  for (const arr of byParent.values()) sortLocationCandidates(arr);
  for (const arr of byName.values()) sortLocationCandidates(arr);
  return { byId, byParent, byName };
}

function sceneNameInLocation(locationKey: string, sceneName: string): boolean {
  const nameKey = sceneLocationKey(sceneName);
  return !!nameKey && locationKey.includes(nameKey);
}

function bestMatchedChild(children: MemScene[], locationKey: string): MemScene | null {
  const hits = children.filter(s => sceneNameInLocation(locationKey, s.name));
  if (!hits.length) return null;
  const bestLen = sceneLocationKey(hits[0].name).length;
  const tied = hits.filter(s => sceneLocationKey(s.name).length === bestLen);
  return tied.length === 1 ? tied[0] : null;
}

/**
 * Resolve a free-form item location into the deepest scene node it names.
 *
 * The walk is deliberately top-down: match a root scene name first, then only
 * inspect that root's children, repeating until no deeper direct child matches.
 * This avoids treating a child location as if it also belonged to every ancestor
 * or sibling whose name appears in the full text.
 */
export function resolveSceneLocationId(
  scenes: MemScene[],
  location: string | undefined,
  index: SceneLocationIndex = buildSceneLocationIndex(scenes),
): string {
  const locationKey = sceneLocationKey(location);
  if (!locationKey || !scenes.length) return '';

  let cur = bestMatchedChild(index.byParent.get('') ?? [], locationKey);
  if (cur) {
    for (;;) {
      const next = bestMatchedChild(index.byParent.get(cur.id) ?? [], locationKey);
      if (!next) break;
      cur = next;
    }
    return cur.id;
  }

  const candidates: MemScene[] = [];
  for (const list of index.byName.values()) {
    for (const s of list) {
      if (sceneNameInLocation(locationKey, s.name)) candidates.push(s);
    }
  }
  sortLocationCandidates(candidates);
  if (!candidates.length) return '';
  const bestLen = sceneLocationKey(candidates[0].name).length;
  const tied = candidates.filter(s => sceneLocationKey(s.name).length === bestLen);
  return tied.length === 1 ? tied[0].id : '';
}

function scenePathStartsWith(path: string[], prefix: string[]): boolean {
  return prefix.length > 0
    && prefix.length <= path.length
    && prefix.every((seg, i) => norm(seg) === norm(path[i]));
}

export function itemReachableAtScene(
  scenes: MemScene[],
  itemLoc: string | undefined,
  current: MemScene | null,
  here = '',
  index: SceneLocationIndex = buildSceneLocationIndex(scenes),
  locationPath?: string[],
): boolean {
  if (locationPath?.length === 0) return sameFreeLocation(itemLoc, here);
  if (!current) return sceneNameReachable(itemLoc, here);
  const itemSceneId = resolveSceneLocationId(scenes, itemLoc, index);
  const itemScene = itemSceneId ? index.byId.get(itemSceneId) : null;
  if (!itemScene) return false;
  return scenePathStartsWith(current.path, itemScene.path);
}

/**
 * 场景树的定位器:把「地点文字或路径 → 场景节点」要用到的东西各整理一次,在同一棵树上反复定位时共用;
 * 每一项都到第一次用到时才整理。匹配规则和先后取舍见 findCurrentSceneId。
 */
interface SceneLocator {
  locate(here: string, locationPath?: string[]): string;
  /** 按 id 取节点;id 重复时取靠前的一个,没有返回 null。 */
  node(id: string): MemScene | null;
}

function sceneLocator(scenes: MemScene[]): SceneLocator {
  let byId: Map<string, MemScene> | undefined;
  let named: Array<{ id: string; depth: number; name: string; joined: string }> | undefined;
  const byText = new Map<string, string>();
  const nodes = (): Map<string, MemScene> => {
    if (!byId) {
      byId = new Map();
      for (const s of scenes) if (!byId.has(s.id)) byId.set(s.id, s);
    }
    return byId;
  };
  // 收紧模糊匹配(兜底):只看本级名 + 完整路径串,取最深;一样深的取靠前的
  const matchText = (h: string): string => {
    const known = byText.get(h);
    if (known !== undefined) return known;
    named ??= scenes.map(s => ({ id: s.id, depth: s.path.length, name: (s.name ?? '').trim(), joined: s.path.join('').trim() }));
    let id = '';
    let depth = -1;
    for (const s of named) {
      if (s.depth <= depth) continue;
      if ((s.name && (s.name.includes(h) || h.includes(s.name))) || (s.joined && (s.joined.includes(h) || h.includes(s.joined)))) {
        id = s.id ?? '';
        depth = s.depth;
      }
    }
    byText.set(h, id);
    return id;
  };
  return {
    locate(here, locationPath) {
      // [] 明确表示当前没有树节点锚点，不能再用目的地子串猜位置。缺省保留旧数据兼容。
      if (locationPath?.length === 0) return '';
      // 1) 权威路径:精确 → 最长存在前缀
      const lp = normScenePath(locationPath);
      if (lp.length) {
        const known = nodes();
        for (let depth = lp.length; depth >= 1; depth--) {
          const id = sceneId(lp.slice(0, depth));
          if (known.has(id)) return id;
        }
      }
      // 2) 模糊匹配
      const h = (here ?? '').trim();
      return h ? matchText(h) : '';
    },
    node: id => nodes().get(id) ?? null,
  };
}

/**
 * 当前地点 ↔ 场景树的「权威定位」:返回当前所在节点 id(找不到返回 '')。
 * 注入端与场景页**共用此函数**,杜绝两处分叉导致页面/提示词不一致。
 */
export function findCurrentSceneId(scenes: MemScene[], here: string, locationPath?: string[]): string {
  return sceneLocator(scenes).locate(here, locationPath);
}

/**
 * 两个场景节点路径的相对关系,以 pPath(主角当前节点)为基准。供 NPC 在场分档用:
 *  - 'same':同一节点。
 *  - 'near':N 是 P 的直接父(上一级)/ N 是 P 的后代(向下不封顶)/ 旁支且共享直接父。
 *  - 'far' :N 是 P 更上级祖先(≥2 级)/ 旁支且公共祖先更远。
 * 「同区域」= near:抬头最多一级就能找到与主角共同的地点(向上封顶一级,挡住街区/城镇;向下不封顶)。
 */
export type SceneRel = 'same' | 'near' | 'far';
export function sceneRelation(pPath: string[], nPath: string[]): SceneRel {
  let common = 0;
  const min = Math.min(pPath.length, nPath.length);
  while (common < min && norm(pPath[common]) === norm(nPath[common])) common++;
  const p = pPath.length;
  const q = nPath.length;
  if (common === p && common === q) return 'same';       // 同一节点
  if (common === q) return p - q === 1 ? 'near' : 'far';  // N 是 P 的祖先:仅上一级算近
  if (common === p) return 'near';                        // N 是 P 的后代:向下不封顶
  return p - common === 1 ? 'near' : 'far';               // 旁支:共享直接父才算近
}

/**
 * NPC 在场分档的**唯一权威**:注入端(inject.ts)与 NPC 页(pages/npcs)都调它,杜绝两套逻辑漂移
 * (NPC 页曾复刻旧逻辑、又没用 locationPath,把主角误定位到同名旁支节点、错判在场——正是本函数要根治的)。
 *  - 'present':随行,或所在地=主角当前节点(含解析并入当前节点的更细子地点)。
 *  - 'nearby' :抬头最多一级就与主角共处(上一级祖先 / 后代 / 旁支共享直接父)。
 *  - 'absent' :更上级祖先(街区/校区)或更远旁支。
 * 显式空路径只认自由地点完全相同，否则 unknown；历史缺省路径保留双向包含兜底。
 * 对同一份场景和主角位置逐个判断很多角色时用 scenePresence,场景树只整理一次。
 */
export function classifyNpcPresence(
  npc: MemNpc,
  scenes: MemScene[],
  here: string,
  locationPath?: string[],
): NpcPresence {
  return scenePresence(scenes, here, locationPath).classify(npc);
}

/** 主角在某个位置时,各个角色的在场情况。 */
export interface ScenePresence {
  /** 在场分档,规则见 classifyNpcPresence */
  classify(npc: MemNpc): NpcPresence;
  /** 位置已过期的角色最后确认的地点与主角所在处的关系,规则见 staleLastSeenRelation */
  lastSeen(npc: MemNpc): 'same' | 'near' | null;
}

/**
 * 按同一份场景和主角位置判断很多角色时共用:主角所在节点只定位一次,场景树只整理一次,同一个地点文字只解析一次。
 * 逐个角色各扫一遍全部地点时,耗时随「角色数 × 地点数」增长,长聊天上是状态注入里最重的一项。
 */
export function scenePresence(scenes: MemScene[], here: string, locationPath?: string[]): ScenePresence {
  const locator = sceneLocator(scenes);
  // 主角当前节点:优先 locationPath 精确定位,再模糊兜底
  let cur: MemScene | null | undefined;
  const byPlace = new Map<string, NpcPresence>();
  /** 没有随行、位置有效的角色按所在地判断;place 已去掉首尾空白。 */
  const at = (place: string): NpcPresence => {
    const known = byPlace.get(place);
    if (known) return known;
    if (cur === undefined) cur = locator.node(locator.locate(here, locationPath));
    let presence: NpcPresence;
    if (!cur && locationPath?.length === 0) presence = sameFreeLocation(place, here) ? 'present' : 'unknown';
    else if (!cur) presence = sceneNameReachable(place, here) ? 'present' : 'absent';
    else {
      // NPC 所在地同样解析成节点后比路径
      const n = locator.node(locator.locate(place));
      if (!n) presence = sceneNameReachable(place, here) ? 'present' : 'absent';
      else {
        const rel = sceneRelation(cur.path, n.path);
        presence = rel === 'same' ? 'present' : rel === 'near' ? 'nearby' : 'absent';
      }
    }
    byPlace.set(place, presence);
    return presence;
  };
  return {
    classify(npc) {
      if (npc.follow === true) return 'present';
      if (npc.locationStale) return 'unknown';
      const place = npc.location?.trim();
      return place ? at(place) : 'unknown';
    },
    lastSeen(npc) {
      if (npc.follow === true || !npc.locationStale) return null;
      const place = npc.location?.trim();
      if (!place) return null;
      const p = at(place);
      return p === 'present' ? 'same' : p === 'nearby' ? 'near' : null;
    },
  };
}

/** 无树锚点时只认完全相同的非空自由地点，不从先后或包含关系推断同处。 */
function sameFreeLocation(a: string | undefined, b: string): boolean {
  const x = (a ?? '').trim();
  return !!x && x === b.trim();
}

/**
 * 位置已过期的角色(主角换了场景或过了一天,之后没有新的位置记录),其最后确认的地点与主角当前所在的关系:
 * 'same' 就是这里,'near' 在附近,否则 null。用于提醒正文模型「最后记录在此处」,
 * 不改变在场分档本身(仍按位置未确认处理)。去向已明确不明(location 被清空)的不算。
 */
export function staleLastSeenRelation(npc: MemNpc, scenes: MemScene[], here: string, locationPath?: string[]): 'same' | 'near' | null {
  return scenePresence(scenes, here, locationPath).lastSeen(npc);
}

/** 包含式双向匹配(地名命名粗细不一时的兜底);空串不匹配。 */
function sceneNameReachable(a: string | undefined, b: string): boolean {
  const x = (a ?? '').trim();
  const y = b.trim();
  if (!x || !y) return false;
  return x.includes(y) || y.includes(x);
}

/** 叶子 id:不绑索引、不绑内容,写入即固定 */
export function makeLeafId(): string {
  const rand = Math.floor(Math.random() * 36 ** 6).toString(36).padStart(6, '0');
  return `leaf_${nowMs().toString(36)}_${rand}`;
}

/* ============ 陈旧识别 ============ */

// 正文清洗已统一到 timeTag.ts 的 cleanBody / clampToTimeTags(整块删噪声标签,不再「裸删标签留内容」)。

/** 取消息上的叶子(不校验有效性) */
export function getLeaf(m: STMessage | undefined): LeafExtra | undefined {
  return m?.extra?.bbs_leaf as LeafExtra | undefined;
}

/** 叶子结构是否完整(有 id + delta)。不校验页码归属;供 pruneBrokenComps 判「叶子是否物理存在」。 */
export function leafIntact(m: STMessage | undefined): boolean {
  const leaf = getLeaf(m);
  return !!(leaf && leaf.id && leaf.delta);
}

type AddKind = 'plans' | 'lifeDetails' | 'secrets';
type AddEntry<K extends AddKind> = NonNullable<NonNullable<StoredDelta[K]>['add']>[number];
type LeafPart = 'delta' | 'migratedDelta' | 'manualOps';

/**
 * 找到产生某个稳定 id 的新增条目:手动条目按显式 id 在各叶子的 manualOps 里找(叶子移动后也找得到);
 * 其余按 id 里的叶子 id 和序号,在 delta(0 起)或 migratedDelta(MIGRATED_ADD_BASE 起)里找。
 * 只看 end 之前的楼层;validOnly 时只看参与重放的叶子。
 */
function findAddEntry<K extends AddKind>(
  chat: STMessage[], kind: K, id: string, end = chat.length, validOnly = false,
): { index: number; leaf: LeafExtra; part: LeafPart; entry: AddEntry<K> } | null {
  const prefix = kind === 'plans' ? 'plan' : kind === 'lifeDetails' ? 'detail' : 'secret';
  const m = id.match(new RegExp(`^${prefix}:(.+)#(\\d+)$`));
  if (!m) return null;
  const leafId = m[1];
  const n = Number(m[2]);
  const adds = (d: StoredDelta | undefined): AddEntry<K>[] => ((d?.[kind] as { add?: AddEntry<K>[] } | undefined)?.add ?? []);
  for (let i = 0; i < Math.min(end, chat.length); i++) {
    const leaf = getLeaf(chat[i]);
    if (!leaf || (validOnly && !leafReplayed(chat[i]))) continue;
    const manual = adds(leaf.manualOps).find(a => a.id === id);
    if (manual) return { index: i, leaf, part: 'manualOps', entry: manual };
    if (leaf.id !== leafId) continue;
    const [part, offset] = n >= MANUAL_ADD_BASE ? ['manualOps', MANUAL_ADD_BASE] as const
      : n >= MIGRATED_ADD_BASE ? ['migratedDelta', MIGRATED_ADD_BASE] as const : ['delta', 0] as const;
    const entry = adds(leaf[part])[n - offset];
    // 带显式 id 的手动条目只按 id 对应(上面已找过),不按序号
    if (entry && (part !== 'manualOps' || !entry.id)) return { index: i, leaf, part, entry };
  }
  return null;
}

/**
 * 把一个稳定 plan id(plan:${leafId}#${addIdx},手动条目为显式 id)反查成计划内容文本。
 * resolve/reopen/remove 只存 id、不存文本;楼内面板要显示「了结:找到妹妹」需据此回查产生它的叶子。
 * 找不到(叶子已删/id 非法)返回空串,调用方自行降级。
 */
export function planContentById(planIdStr: string, upToExclusive?: number): string {
  if (!/^plan:(.+)#(\d+)$/.test(planIdStr)) return '';
  const chat = getContext()?.chat;
  if (!chat) return '';
  const current = deriveMemory(chat, upToExclusive).plans.find(p => p.id === planIdStr);
  if (current) return current.content;
  // 已删除条目仍可回查来源；限于展示楼之前，不借后续调整改写历史标签。
  const found = findAddEntry(chat, 'plans', planIdStr, upToExclusive ?? chat.length);
  return found ? scalarText(found.entry.content) : '';
}

/**
 * 把稳定信息差 id(secret:${leafId}#${addIdx},手动条目为显式 id)反查成新增时的内容。只扫叶子、不重放,
 * 供楼层面板标签显示「结案:某事」;找不到返回空串。
 */
export function secretContentById(id: string, upToExclusive?: number): string {
  const chat = getContext()?.chat ?? [];
  const found = findAddEntry(chat, 'secrets', id, upToExclusive ?? chat.length);
  return found ? scalarText(found.entry.content) : '';
}

/**
 * 把了解清单的稳定 id(know:${leafId}#${add 序号},手动条目为显式 id)反查成新增时的角色和内容。只扫叶子、不重放,
 * 供楼层面板显示「改写:某事」;序号口径与重放相同(清洗后的日志里数 add)。找不到返回 null。
 */
export function knowledgeEntryById(id: string, upToExclusive?: number): { subject: string; text: string } | null {
  const m = id.match(/^know:(.+)#(\d+)$/);
  if (!m) return null;
  const chat = getContext()?.chat ?? [];
  const n = Number(m[2]);
  const adds = (d: StoredDelta | undefined) => cleanKnowledgeOps(d?.knowledge).filter((op): op is Extract<KnowledgeOp, { op: 'add' }> => op.op === 'add');
  for (let i = 0; i < Math.min(upToExclusive ?? chat.length, chat.length); i++) {
    const leaf = getLeaf(chat[i]);
    if (!leaf) continue;
    const manual = adds(leaf.manualOps).find(a => a.id === id);
    if (manual) return { subject: manual.subject, text: manual.text };
    if (leaf.id !== m[1]) continue;
    const [part, offset] = n >= MANUAL_ADD_BASE ? ['manualOps', MANUAL_ADD_BASE] as const
      : n >= MIGRATED_ADD_BASE ? ['migratedDelta', MIGRATED_ADD_BASE] as const : ['delta', 0] as const;
    const entry = adds(leaf[part])[n - offset];
    if (entry && (part !== 'manualOps' || !entry.id)) return { subject: entry.subject, text: entry.text };
  }
  return null;
}

/** 叶子记录的页码(缺省按第一页 0);消息当前页码同口径(swipe_id 缺省 0)。 */
function leafSwipe(leaf: LeafExtra): number {
  return typeof leaf.swipe === 'number' ? leaf.swipe : 0;
}
function msgSwipe(m: STMessage): number {
  return typeof m.swipe_id === 'number' ? m.swipe_id : 0;
}

/**
 * 叶子是否对「当前显示的这一页」有效:结构完整 + 页码归属当前 swipe。
 *
 * 页码校验解决多页串扰:ST 生成新 swipe 时 structuredClone 旧 extra,会把上一页的 bbs_leaf
 * 复制进新页;靠「叶子 swipe ≠ 当前 swipe_id」识别并失效——翻到没摘过的页正确显示「缺摘要」,
 * 翻回原页页码又匹配、摘要恢复。叶子数据始终留在各自 swipe 的 extra 里,不删除。
 *
 * ⚠️ 不比对正文哈希:改正文(错字/润色)不改 swipe_id,故不会因此失效——这正是用页码而非
 * srcHash 的好处。代价同前:编辑正文不自动重摘,沿用旧叶子;需要时手动删叶子再重摘。
 */
export function leafValid(m: STMessage | undefined): boolean {
  const leaf = getLeaf(m);
  // 派生器也接受仅含 delta 的内部操作记录；持久旧摘要的完整校验由加载边界负责。
  if (!leaf || !m || !leafIntact(m)) return false;
  if (leaf.v !== undefined && leaf.v !== 1) return false;
  if (leaf.swipe === undefined && msgSwipe(m) !== 0) return false;
  return leafSwipe(leaf) === msgSwipe(m);
}

/* ============ 重放引擎 ============ */

/**
 * 故事时间是否明确跨日(定点 NPC 的位置随之降为「未确认」)。只在两端日期可以可靠比较时判断:
 * 都是标准日期且年份写法一致(都有年份或都没有),或都是「故事第N天」;天数差不是 0 就算跨日
 * (无年份跨年按 timeRel 的规则返回 null,按没有跨日处理)。架空历法、只有时段、解析不出时不触发,不用楼数推时长。
 */
export function crossedStoryDay(oldTime: string, newTime: string): boolean {
  const from = oldTime?.trim();
  const to = newTime?.trim();
  if (!from || !to || from === to) return false;
  const a = parseStoryDate(from);
  const b = parseStoryDate(to);
  if (!a || !b) return false;
  const comparable = (a.type === 'relative' && b.type === 'relative')
    || (a.type === 'standard' && b.type === 'standard' && (a.year == null) === (b.year == null));
  if (!comparable) return false;
  const days = calculateRelativeDays(from, to);
  return days !== null && days !== 0;
}

/**
 * 把一条叶子的 StoredDelta 施加到派生记忆 mem 上。无副作用地 fold。
 * 施加顺序(同一叶子内):items(add→update→remove)→ plans(add→resolve→reopen→remove)。
 * 顺序保证「同叶子内先添加后操作」成立(如手动在最新叶子里删掉刚加的项)。
 *
 * 副作用:每条物品变动往 mem.itemLog 追加一条带「故事内时间」的记录(leaf.time)。
 * 按楼层序重放,故 itemLog 天然时序有序;deriveMemory 末尾再截最近若干条。
 */
/** 写成地点、其实是带在身上的说法:当作随身,不当成存放地。 */
const ON_PERSON_PLACE = /^(?:随身|随身携带|身上|带在身上|手上|手里|怀里)$/;

/**
 * 把 delta 里的随身/地点信息施加到物品上(仅在 delta 明确给了才覆盖,last-write-wins)。
 * - carried=true:随身,清掉 location(同时给的 location 只是当前所在,不是存放处)。
 * - carried=false:存放,采用给出的 location,没给则保留旧的。
 * - 只给 location:视为放在那里,不论之前是否明确记为随身(否则明确随身过的物品放下后仍显示随身)。
 * location 写成「随身」「身上」之类的,当作随身。
 */
function applyPlacement(it: { carried?: boolean; location?: string }, src: ItemDelta): void {
  const place = typeof src.location === 'string' ? src.location.trim() : '';
  const onPerson = ON_PERSON_PLACE.test(place);
  if (src.carried === true || (src.carried === undefined && onPerson)) {
    it.carried = true;
    it.location = undefined; // 拿在身上 → 无存放地
  } else if (src.carried === false || place) {
    it.carried = false;
    if (place && !onPerson) it.location = place;
  }
}

/**
 * 把 delta 里的随行/所在地信息施加到 NPC 上(仅在 delta 明确给了才覆盖,last-write-wins)。
 * follow=true 时清掉 location(随行 NPC 无固定所在地);follow=false 时保留/采用 location。
 * location 为空字符串时表示「所在不明」,只清掉旧地点让定点 NPC 不再判在场;
 * **绝不动 follow**——随行角色本就不需要 location,模型可能顺手写空串,
 * 是否离队只能由显式 follow 决定,否则会把随行同伴误判成离场(同时清空两样会大范围误伤)。
 * 与物品 applyPlacement 同构(carried↔follow)。
 */
function applyNpcPlacement(n: MemNpc, src: NpcDelta, evidence: { id: string; time: string }): void {
  if (typeof src.location === 'string') {
    const place = src.location.trim();
    if (place) n.lastKnownLocation = { place, time: evidence.time, leafId: evidence.id };
    n.locationStale = !place;
  }
  if (src.lastKnownLocation) n.lastKnownLocation = { ...src.lastKnownLocation };
  if (typeof src.locationStale === 'boolean') n.locationStale = src.locationStale;
  if (src.follow === true) n.locationStale = false;
  else if (src.follow === false && src.location === undefined && src.locationStale === undefined) n.locationStale = true;
  if (typeof src.follow === 'boolean') {
    n.follow = src.follow;
    if (src.follow) n.location = undefined; // 随行 → 无固定所在地
  }
  if (typeof src.location === 'string') {
    const loc = src.location.trim();
    if (loc) {
      n.location = loc;
      if (n.follow === undefined) n.follow = false; // 给了所在地即视为定点
    } else {
      // 空字符串=所在不明:清掉旧地点,避免继续判在场。
      // 不改 follow:模型认为「随行就不必填 location」而顺手写空串时,
      // 不能因此把随行同伴取消掉(要离队必须显式 follow:false)。
      n.location = undefined;
    }
  }
}

/** 伤情锚点所需的叶子信息:故事内时间与楼层(chat 索引)。 */
interface ConditionStamp {
  time: string;
  floor?: number;
}

/**
 * 伤情记录一有变化就盖派生锚点(时间取叶子的故事内时间,楼层取叶子所在楼层);清空则去掉锚点。
 * 锚点只由程序计算;src.conditionTime 只来自手动改名或带数据建新对话,用来沿用原记录时间。
 */
function stampCondition(
  n: { condition?: string; conditionTime?: string; conditionFloor?: number },
  before: string | undefined,
  src: { conditionTime?: string },
  stamp: ConditionStamp,
): void {
  if (n.condition === before) return;
  if (!n.condition) {
    delete n.conditionTime;
    delete n.conditionFloor;
    return;
  }
  const time = src.conditionTime?.trim() || stamp.time;
  if (time) n.conditionTime = time; else delete n.conditionTime;
  if (typeof stamp.floor === 'number') n.conditionFloor = stamp.floor; else delete n.conditionFloor;
}

/**
 * 把 delta 里的「即时层」状态(outfit/condition)与 important 施加到 NPC 上。
 * 与档案层(desc/title)不同:即时层一旦 delta 给了就**直接覆盖**(它本就是当前快照,
 * 不像 desc 那样「实质变化才动」);add 与 update 同样处理,确保换装/受伤能即时刷新。
 */
function applyNpcState(n: MemNpc, src: NpcDelta, stamp: ConditionStamp): void {
  const before = n.condition;
  if (typeof src.outfit === 'string') n.outfit = src.outfit.trim() || undefined;
  if (typeof src.condition === 'string') n.condition = src.condition.trim() || undefined;
  if (typeof src.important === 'boolean') n.important = src.important || undefined;
  stampCondition(n, before, src, stamp);
}

/**
 * 把 delta 里的年龄施加到 NPC/主角上。关键:**锚点由系统盖,AI 不填**——
 * delta 带 age 而无 ageTime 时,锚点取该叶子的故事内时间(storyTime),
 * 之后注入/展示按「锚点→当前时间」推算,时间跳跃自动长岁。
 * ageTime 单独出现时也采纳(手动 op / carryover 种子回填锚点用)。add 与 update 同样覆盖。
 */
function applyAge(n: { age?: string; ageTime?: string }, src: { age?: string; ageTime?: string }, storyTime: string): void {
  if (typeof src.age === 'string') {
    const a = src.age.trim();
    n.age = a || undefined;
    n.ageTime = a ? (src.ageTime?.trim() || storyTime || undefined) : undefined;
  } else if (typeof src.ageTime === 'string') {
    n.ageTime = src.ageTime.trim() || undefined;
  }
}

/** 主角档案是纯覆盖快照;空字符串表示清除旧值。年龄走锚点机制(applyAge),伤情记录变化时盖锚点。 */
function applyProtagonistState(target: BaibaiMemory['protagonist'], src: ProtagonistDelta, storyTime: string, floor?: number): void {
  const before = target.condition;
  for (const key of ['gender', 'identity', 'appearance', 'outfit', 'condition'] as const) {
    if (typeof src[key] === 'string') target[key] = src[key]!.trim() || undefined;
  }
  applyAge(target, src, storyTime);
  stampCondition(target, before, src, { time: storyTime, floor });
}

/** 把内部写入的曾用名并进角色记录:去重、按先后保留,不收录角色现在的名字。 */
function mergeFormerNames(n: MemNpc, names: string[] | undefined): void {
  if (!names?.length) return;
  const merged = [...(n.formerNames ?? [])];
  for (const raw of names) {
    const name = raw.trim();
    if (!name || norm(name) === norm(n.name) || merged.some(x => norm(x) === norm(name))) continue;
    merged.push(name);
  }
  if (merged.length) n.formerNames = merged;
}

/**
 * 改名接续:名册里的 from 换成 to,其余档案、伤情、位置、好感与派生锚点原样保留,旧名记进 formerNames。
 * 同步派生引用:生活小档案的所属人物、信息差的知情/不知情名单、了解清单的所属角色。to 已被别人占用或 from 不存在时跳过(不合并两条记录)。
 */
function renameNpcInMemory(mem: BaibaiMemory, r: NpcRename, t: number, floor?: number): void {
  const from = r.from.trim();
  const to = r.to.trim();
  if (!from || !to) return;
  const npc = mem.npcs.find(n => n.id === npcId(from));
  if (!npc) return;
  const toId = npcId(to);
  if (toId !== npc.id && mem.npcs.some(n => n.id === toId)) return;
  const oldName = npc.name;
  npc.id = toId;
  npc.name = to;
  if (norm(oldName) !== norm(to)) {
    npc.formerNames = [...(npc.formerNames ?? []).filter(n => norm(n) !== norm(oldName) && norm(n) !== norm(to)), oldName];
  }
  npc.updatedAt = t;
  if (typeof floor === 'number') npc.lastFloor = floor;
  const same = (name: string) => norm(name) === norm(oldName);
  for (const d of mem.lifeDetails) {
    const subject = lifeDetailSubject(d);
    if (subject !== 'user' && same(subject)) d.subject = to;
  }
  for (const s of mem.secrets) {
    s.knownBy = s.knownBy.map(name => (same(name) ? to : name));
    s.unaware = s.unaware.map(name => (same(name) ? to : name));
  }
  renameKnowledgeSubject(mem.knowledge, oldName, to);
}

/** 清洗叶子上的补档结果:名字非空、字段限定在可补字段内的非空字符串。 */
export function cleanEnrichment(v: unknown): NpcEnrichment[] {
  return arr(v).flatMap(raw => {
    if (!isRecord(raw)) return [];
    const name = scalarText(raw.name);
    if (!name || !isRecord(raw.fields)) return [];
    const fields: NpcEnrichment['fields'] = {};
    for (const key of NPC_ENRICH_FIELDS) {
      const value = scalarText(raw.fields[key]);
      if (value) fields[key] = value;
    }
    if (!Object.keys(fields).length) return [];
    return [{ name, fields, ...(raw.source === 'manual' || raw.source === 'auto' ? { source: raw.source } : {}) }];
  });
}

/**
 * 回看原文补档案:在叶子 delta 之后施加,只填该角色此刻为空的字段,不新建角色、不覆盖已有值。
 * 年龄同样只补空,锚点取该叶子的故事内时间。
 */
function applyEnrichment(mem: BaibaiMemory, raw: unknown, storyTime: string): void {
  for (const e of cleanEnrichment(raw)) {
    const npc = mem.npcs.find(n => n.id === npcId(e.name));
    if (!npc) continue;
    for (const key of NPC_ENRICH_FIELDS) {
      const value = e.fields[key];
      if (!value) continue;
      if (key === 'age') {
        if (!npc.age) applyAge(npc, { age: value }, storyTime);
      } else if (!npc[key]) {
        npc[key] = value;
      }
    }
  }
}

/**
 * 逐级 upsert 一条场景路径到派生场景树。
 * 遍历 path 的每个前缀确保每级节点存在(缺则创建,父 id 由上一级前缀算出);
 * 仅**最末级**节点采用 desc(setDesc 为真=update 覆盖;否则 add 仅在原本无描述时补)。
 * 父子关系由确定性 id 隐式成立,无需 childIds。
 */
function upsertScenePath(mem: BaibaiMemory, path: string[], desc: string | undefined, setDesc: boolean, t: number): void {
  const clean = normScenePath(path);
  if (!clean.length) return;
  // 空描述只清除已存在节点的错误档案，不据此创造路径或删除后代。
  if (setDesc && typeof desc === 'string' && !desc.trim()) {
    const node = mem.scenes.find(s => s.id === sceneId(clean));
    if (node) { node.desc = undefined; node.updatedAt = t; }
    return;
  }
  for (let depth = 1; depth <= clean.length; depth++) {
    const prefix = clean.slice(0, depth);
    const id = sceneId(prefix);
    const parentId = depth > 1 ? sceneId(clean.slice(0, depth - 1)) : '';
    const isLeafLevel = depth === clean.length;
    const node = mem.scenes.find(s => s.id === id);
    if (!node) {
      mem.scenes.push({
        id,
        name: prefix[prefix.length - 1],
        path: prefix,
        parentId,
        desc: isLeafLevel ? desc?.trim() || undefined : undefined,
        createdAt: t,
        updatedAt: t,
      });
    } else if (isLeafLevel && desc?.trim()) {
      if (setDesc || !node.desc) node.desc = desc.trim(); // update 覆盖;add 仅补空
      node.updatedAt = t;
    }
  }
}

/** 移除一条场景路径及其所有后代(按 id 前缀匹配) */
function removeScenePath(mem: BaibaiMemory, path: string[]): void {
  const clean = normScenePath(path);
  if (!clean.length) return;
  const id = sceneId(clean);
  const childPrefix = `${id}/`; // 后代的 id 形如 `${id}/子级…`
  mem.scenes = mem.scenes.filter(s => s.id !== id && !s.id.startsWith(childPrefix));
}

/**
 * 重设父级:把 node(及其整棵子树)平移到 newPath。覆盖「加父 / 插中间节点 / 换父」三情形。
 *  - 先沿 newPath 的祖先逐级补建父级(带 descs 描述);
 *  - 再把 node 子树每个节点的 path/id/parentId 整体由 旧前缀 改写成 新前缀。
 * 防御:① node 不存在则跳过(可能已被前面的楼移过,幂等);
 *       ② newPath 穿过 node 自身(把父挂到自己子树下)会成环 → 跳过,保护树结构。
 */
function reparentScenePath(mem: BaibaiMemory, r: SceneReparent, t: number): void {
  const from = normScenePath(r.node);
  const to = normScenePath(r.newPath);
  if (!from.length || !to.length) return;
  const fromId = sceneId(from);
  const node = mem.scenes.find(s => s.id === fromId);
  if (!node) return; // 幂等:目标节点不存在

  const newId = sceneId(to);
  if (newId === fromId) return; // 原地不动
  // 环检测:新路径不能落在被移动子树之内(newId 等于 fromId 或以 fromId/ 为前缀)
  if (newId.startsWith(`${fromId}/`)) return;

  // 补建 newPath 上「除末段外」的祖先层级(末段即 node 自身,稍后由平移产生)
  for (let depth = 1; depth < to.length; depth++) {
    const prefix = to.slice(0, depth);
    const id = sceneId(prefix);
    if (mem.scenes.some(s => s.id === id)) continue;
    const segName = prefix[prefix.length - 1];
    mem.scenes.push({
      id,
      name: segName,
      path: prefix,
      parentId: depth > 1 ? sceneId(to.slice(0, depth - 1)) : '',
      desc: r.descs?.[segName]?.trim() || undefined,
      createdAt: t,
      updatedAt: t,
    });
  }

  // 平移子树:旧路径前缀 from → 新路径前缀 to。
  // 历史版本会把同一叶子里的 add 全部排在 reparent 前执行：用户先改名、再在新名下添加子地点时，
  // add 会提前隐式建出目标节点，旧实现随后又把源节点直接改成相同 id，制造两个同 id 的场景。
  // 这里按目标 id 逐节点合并，既修复旧聊天的派生结果，也防止任何畸形 delta 再造重复 id。
  const childPrefix = `${fromId}/`;
  const moving = mem.scenes
    .filter(s => s.id === fromId || s.id.startsWith(childPrefix))
    .map(s => ({ scene: s, oldPath: [...s.path] }))
    .sort((a, b) => a.oldPath.length - b.oldPath.length);
  const movingSet = new Set(moving.map(x => x.scene));
  const claimed = new Map<string, MemScene>();
  const mergedAway = new Set<MemScene>();
  const rootDesc = r.descs?.[to[to.length - 1]]?.trim();

  for (const entry of moving) {
    const tail = entry.oldPath.slice(from.length);
    const targetPath = [...to, ...tail];
    const targetId = sceneId(targetPath);
    const existing = claimed.get(targetId)
      ?? mem.scenes.find(s => !movingSet.has(s) && s.id === targetId);

    if (existing) {
      // 目标已有节点：合并而非再造同 id。显式改名描述优先；否则只用源描述补目标空值。
      if (!tail.length && rootDesc) existing.desc = rootDesc;
      else if (!existing.desc && entry.scene.desc) existing.desc = entry.scene.desc;
      existing.createdAt = Math.min(existing.createdAt, entry.scene.createdAt);
      existing.updatedAt = t;
      claimed.set(targetId, existing);
      mergedAway.add(entry.scene);
      continue;
    }

    const s = entry.scene;
    s.id = targetId;
    s.path = targetPath;
    s.name = targetPath[targetPath.length - 1];
    s.parentId = targetPath.length > 1 ? sceneId(targetPath.slice(0, -1)) : '';
    if (!tail.length && rootDesc) s.desc = rootDesc;
    s.updatedAt = t;
    claimed.set(targetId, s);
  }

  if (mergedAway.size) mem.scenes = mem.scenes.filter(s => !mergedAway.has(s));
}

/* ============ 自定义变量:JSON 树 + 路径命令(仿 MVU) ============ */

function isPlainObj(v: unknown): v is Record<string, JsonValue> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** 深拷 JSON 值(避免多处共享引用被就地改)。 */
export function deepCloneJson<T extends JsonValue>(v: T): T {
  if (Array.isArray(v)) return v.map(x => deepCloneJson(x)) as T;
  if (isPlainObj(v)) {
    const o: Record<string, JsonValue> = {};
    for (const k of Object.keys(v)) o[k] = deepCloneJson(v[k]);
    return o as T;
  }
  return v;
}

/** 深合并:b 覆盖 a(仅对象递归;数组/标量整体取 b)。 */
function deepMerge(a: Record<string, JsonValue>, b: Record<string, JsonValue>): Record<string, JsonValue> {
  const out = deepCloneJson(a);
  for (const k of Object.keys(b)) {
    const bv = b[k];
    if (isPlainObj(bv) && isPlainObj(out[k])) out[k] = deepMerge(out[k] as Record<string, JsonValue>, bv);
    else out[k] = deepCloneJson(bv);
  }
  return out;
}

/** 合并三层模板成初始状态:global < char < chat(精确层覆盖)。 */
export function mergeTemplates(t: Record<VarTier, VarTemplate>): Record<string, JsonValue> {
  return deepMerge(deepMerge(deepCloneJson(t.global.json), t.char.json), t.chat.json);
}

/**
 * 在**重放起点(seed)**展开变量模板里的 ST 宏({{user}}/{{char}}/… 全套,走 substituteParams)。
 * 深走整棵 JSON:对象的**键**与所有**字符串值**都替换;数字/布尔/null 原样。
 *
 * 为何只在 seed 展开(而非注入时):宏只可能来自用户填的模板;AI 与手动命令产出的永远是真实值。
 * 故把「字面模板」在合并成初始状态的那一刻替换成真实名,之后 fold 各楼 VarOps 全程真实名、
 * 天然对齐——无需把 AI 输出的真实名反向映射回 {{user}}(那会因同名/群聊/改名而脆)。
 * 模板本身仍存字面宏(saveMemory 只存模板,mem.vars 是派生缓存不落盘),故全局变量跨角色可移植:
 * 切角色后重新 seed 即得新角色名。ST 未就绪 / 无 substituteParams 时原样返回(降级不炸)。
 */
export function expandVarMacros(json: Record<string, JsonValue>): Record<string, JsonValue> {
  const sub = getContext()?.substituteParams;
  if (typeof sub !== 'function') return json; // 降级:拿不到宏展开就用字面值
  const walk = (v: JsonValue): JsonValue => {
    if (typeof v === 'string') return sub(v);
    if (Array.isArray(v)) return v.map(walk);
    if (isPlainObj(v)) {
      const out: Record<string, JsonValue> = {};
      for (const k of Object.keys(v)) out[sub(k)] = walk(v[k]); // 键也展开
      return out;
    }
    return v;
  };
  return walk(json) as Record<string, JsonValue>;
}

/** 解析路径成段:"势力.魔法议会[0].声望" → ['势力','魔法议会',0,'声望'];''→[]。 */
function parsePath(path: string): (string | number)[] {
  const segs: (string | number)[] = [];
  for (const part of String(path ?? '').split('.')) {
    if (part === '') continue;
    const m = part.match(/^([^[\]]*)((?:\[\d+\])*)$/);
    if (!m) { segs.push(part); continue; }
    if (m[1]) segs.push(m[1]);
    const idxs = m[2].match(/\d+/g);
    if (idxs) for (const i of idxs) segs.push(Number(i));
  }
  return segs;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function getChild(parent: any, key: string | number): any {
  return Array.isArray(parent) ? parent[Number(key)] : parent[String(key)];
}
function setChild(parent: any, key: string | number, value: JsonValue): void {
  if (Array.isArray(parent)) parent[Number(key)] = value;
  else parent[String(key)] = value;
}
function removeChild(parent: any, key: string | number): void {
  if (Array.isArray(parent)) parent.splice(Number(key), 1);
  else delete parent[String(key)];
}

/** 定位 path 的父容器与末段键;create=true 自动创建缺失中间层(下一段是数字→数组,否则对象)。 */
function locate(root: Record<string, JsonValue>, segs: (string | number)[], create: boolean): { parent: any; last: string | number } | null {
  let cur: any = root;
  for (let i = 0; i < segs.length - 1; i++) {
    const s = segs[i];
    if (cur == null || typeof cur !== 'object') return null;
    if (getChild(cur, s) === undefined || getChild(cur, s) === null) {
      if (!create) return null;
      setChild(cur, s, typeof segs[i + 1] === 'number' ? [] : {});
    }
    cur = getChild(cur, s);
  }
  if (cur == null || typeof cur !== 'object') return null;
  return { parent: cur, last: segs[segs.length - 1] };
}

/** 施加一条路径命令到 JSON 根(就地改)。坏命令由调用方 try/catch 兜住。 */
function applyVarOp(root: Record<string, JsonValue>, op: VarOp): void {
  const segs = parsePath(op.path);

  // 根(path=''):set 用 value 整体替换根内容;assign/remove 按 key 操作根对象
  if (segs.length === 0) {
    if (op.op === 'set' && isPlainObj(op.value)) {
      for (const k of Object.keys(root)) delete root[k];
      Object.assign(root, deepCloneJson(op.value));
    } else if (op.op === 'assign' && op.key !== undefined) {
      root[String(op.key)] = deepCloneJson(op.value ?? null);
    } else if (op.op === 'remove' && op.key !== undefined) {
      delete root[String(op.key)];
    }
    return;
  }

  const create = op.op === 'set' || op.op === 'assign' || op.op === 'add';
  const loc = locate(root, segs, create);
  if (!loc) return;
  const { parent, last } = loc;

  switch (op.op) {
    case 'set':
      setChild(parent, last, deepCloneJson(op.value ?? null));
      break;
    case 'add': {
      const cur = getChild(parent, last);
      const d = typeof op.delta === 'number' ? op.delta : 0;
      setChild(parent, last, (typeof cur === 'number' ? cur : 0) + d);
      break;
    }
    case 'assign': {
      let container = getChild(parent, last);
      if (op.key !== undefined) {
        if (container == null || typeof container !== 'object') { container = typeof op.key === 'number' ? [] : {}; setChild(parent, last, container); }
        setChild(container, op.key, deepCloneJson(op.value ?? null));
      } else {
        if (!Array.isArray(container)) { container = []; setChild(parent, last, container); }
        (container as JsonValue[]).push(deepCloneJson(op.value ?? null));
      }
      break;
    }
    case 'remove': {
      const container = getChild(parent, last);
      if (op.key === undefined) {
        removeChild(parent, last); // 删 path 本身
      } else if (Array.isArray(container)) {
        if (typeof op.key === 'number') container.splice(op.key, 1);
        else { const i = container.findIndex(x => x === op.key); if (i >= 0) container.splice(i, 1); }
      } else if (isPlainObj(container)) {
        delete container[String(op.key)];
      }
      break;
    }
  }
}
/* eslint-enable @typescript-eslint/no-explicit-any */

/** 依序施加一批命令;单条坏命令跳过不致命。 */
export function applyVarOps(root: Record<string, JsonValue>, ops: VarOp[] | undefined): void {
  if (!ops?.length) return;
  for (const op of ops) {
    try { applyVarOp(root, op); } catch { /* 坏命令跳过 */ }
  }
}

/** 变量值 → 紧凑单行串(对象/数组 JSON 化;折叠换行;超长截断)。供旁注/面板展示。 */
function fmtVarValue(v: JsonValue | undefined): string {
  if (v === undefined) return '';
  let s: string;
  if (typeof v === 'string') s = v;
  else { try { s = JSON.stringify(v); } catch { s = String(v); } }
  s = s.replace(/\s*[\r\n]+\s*/g, ' ').trim();
  return s.length > 80 ? `${s.slice(0, 77)}…` : s;
}

/**
 * 把一条变量命令描述成可读的「主文本 + 副文本」——楼层正文旁注与楼内面板**共用同一来源**,
 * 保证两处措辞一致。主文本=被改的路径(assign/remove 带 key 时拼到尾),副文本=值/增量。
 */
export function describeVarOp(op: VarOp): { text: string; sub?: string } {
  const path = op.path || '(根)';
  switch (op.op) {
    case 'set':
      return { text: path, sub: `设为 ${fmtVarValue(op.value)}` };
    case 'add': {
      const d = typeof op.delta === 'number' ? op.delta : 0;
      return { text: path, sub: `${d >= 0 ? '+' : ''}${d}` };
    }
    case 'assign': {
      const key = op.key !== undefined ? String(op.key) : '';
      const full = key ? (op.path ? `${op.path}.${key}` : key) : `${path}[追加]`;
      return { text: full, sub: `= ${fmtVarValue(op.value)}` };
    }
    case 'remove': {
      const key = op.key !== undefined ? String(op.key) : '';
      return { text: key ? (op.path ? `${op.path}.${key}` : key) : path };
    }
    default:
      return { text: path };
  }
}

/**
 * 把本楼变量命令渲染成 <bbs_vars> 旁注的多行文本(每行一条,带动词前缀)。
 * 与 fmtItemLogInline 同角色:让窗口内全文楼层的主模型看到「本楼已改过这些变量」,防重复改。
 * 空则返回空串(调用方据此不写块)。
 */
export function fmtVarOpsInline(ops: VarOp[] | undefined): string {
  if (!ops?.length) return '';
  const verb: Record<VarOp['op'], string> = { set: '设定', add: '变更', assign: '新增', remove: '删除' };
  return ops
    .map(op => {
      const { text, sub } = describeVarOp(op);
      return sub ? `${verb[op.op]} ${text} ${sub}` : `${verb[op.op]} ${text}`;
    })
    .join('\n');
}

/** 校验 AI 返回的命令数组 → 干净的 VarOp[](丢弃非法 op)。 */
export function finalizeVarOps(raw: unknown): VarOp[] {
  if (!Array.isArray(raw)) return [];
  const out: VarOp[] = [];
  for (const r of raw) {
    if (!r || typeof r !== 'object') continue;
    const o = r as Record<string, unknown>;
    const op = o.op;
    if (op !== 'set' && op !== 'assign' && op !== 'remove' && op !== 'add') continue;
    const vo: VarOp = { op, path: typeof o.path === 'string' ? o.path : '' };
    if (typeof o.key === 'string' || typeof o.key === 'number') vo.key = o.key;
    if ('value' in o) vo.value = o.value as JsonValue;
    if (op === 'add') vo.delta = Number(o.delta) || 0;
    out.push(vo);
  }
  return out;
}

/**
 * 重放一部分增量时用到的叶子信息。idBase 区分同一叶子上 delta / migratedDelta / manualOps 的新增序号;
 * explicitIds 只对手动修改为真:新增条目自带的显式 id 优先(其余部分一律按「叶子 id#序号」派生)。
 */
interface ReplayLeafInfo {
  id: string;
  createdAt: number;
  time: string;
  seed?: boolean;
  floor?: number;
  idBase?: number;
  explicitIds?: boolean;
}

function applyStoredDeltaTo(mem: BaibaiMemory, d: StoredDelta, leaf: ReplayLeafInfo): void {
  const t = leaf.createdAt;
  const logTime = leaf.time;
  const idBase = leaf.idBase ?? 0;
  const ownId = (add: { id?: string }): string | undefined => (leaf.explicitIds ? add.id : undefined);
  const log = (kind: ItemLogEntry['kind'], name: string, from?: number, to?: number): void => {
    mem.itemLog.push({ name, kind, from, to, time: logTime });
  };
  d = cleanStoredDelta(d);

  // 场景身份改变或明确跨日才使定点定位失去连续证据,不能用楼数当时长。
  const oldScene = JSON.stringify(mem.state.locationPath) + '|' + mem.state.location;
  const oldTime = mem.state.time;
  // 覆盖型:空串忽略
  if (typeof d.time === 'string' && d.time.trim()) mem.state.time = d.time.trim();
  if (typeof d.location === 'string' && d.location.trim()) {
    mem.state.location = d.location.trim();
    // location 一变,locationPath 跟随同一条 delta:AI 给了就采用,没给则清空(避免 path 比 location 旧)
    const lp = normScenePath(d.locationPath);
    mem.state.locationPath = Array.isArray(d.locationPath) ? lp : undefined;
  } else if (d.locationPath !== undefined) {
    // 少见:只更新 path 不动 location(手动场景);采用或清空
    const lp = normScenePath(d.locationPath);
    mem.state.locationPath = Array.isArray(d.locationPath) ? lp : undefined;
  }
  const newScene = JSON.stringify(mem.state.locationPath) + '|' + mem.state.location;
  if (oldScene !== newScene || crossedStoryDay(oldTime, mem.state.time)) {
    for (const npc of mem.npcs) if (!npc.follow) npc.locationStale = true;
  }
  if (d.protagonist) applyProtagonistState(mem.protagonist, d.protagonist, logTime || mem.state.time, leaf.floor);

  // 局势卡:undefined=不动;null=清空;对象=整卡覆盖,并盖上本叶子的故事内时间
  if (d.sceneFocus !== undefined) {
    mem.state.sceneFocus = d.sceneFocus
      ? { ...d.sceneFocus, updatedTime: logTime || mem.state.time || undefined }
      : null;
  }

  // 物品(一切计数:add 默认 +1,带符号累加,数量 ≤0 自动移除)
  if (d.items) {
    for (const add of d.items.add ?? []) {
      if (!add?.name?.trim()) continue;
      const id = itemId(add.name);
      const ex = mem.items.find(i => i.id === id);
      const step = typeof add.qty === 'number' ? add.qty : 1; // 缺数量默认 1
      if (ex) {
        const before = ex.qty;
        const next = (ex.qty ?? 1) + step; // 原不计数旧数据按 1 起算
        if (add.desc) ex.desc = add.desc;
        applyPlacement(ex, add); // 随身/地点(明确给了才覆盖)
        if (next <= 0) {
          mem.items.splice(mem.items.indexOf(ex), 1); // 减到 0 → 移除
          log('remove', ex.name, before, 0);
        } else {
          ex.qty = next;
          ex.updatedAt = t;
          log('add', ex.name, before, next);
        }
      } else if (step > 0) {
        const it: BaibaiMemory['items'][number] = {
          id,
          name: add.name.trim(),
          desc: add.desc?.trim() || undefined,
          qty: step,
          createdAt: t,
          updatedAt: t,
        };
        applyPlacement(it, add);
        mem.items.push(it);
        log('add', add.name.trim(), undefined, step);
      }
      // step ≤0 且物品不存在:无可减,忽略
    }
    for (const upd of d.items.update ?? []) {
      if (!upd?.name?.trim()) continue;
      const it = mem.items.find(i => i.id === itemId(upd.name));
      if (!it) continue; // 容错:更新不存在的项则忽略
      const before = it.qty;
      if (upd.desc) it.desc = upd.desc;
      applyPlacement(it, upd); // 随身/地点变更(移动物品)
      if (typeof upd.qty === 'number') {
        if (upd.qty <= 0) {
          mem.items.splice(mem.items.indexOf(it), 1); // 设为 ≤0 → 移除
          log('remove', it.name, before, 0);
          continue;
        }
        it.qty = upd.qty;
      }
      it.updatedAt = t;
      log('update', it.name, before, it.qty);
    }
    for (const name of d.items.remove ?? []) {
      if (!name?.trim()) continue;
      const idx = mem.items.findIndex(i => i.id === itemId(name));
      if (idx >= 0) {
        const [removed] = mem.items.splice(idx, 1);
        log('remove', removed.name, removed.qty, 0);
      }
    }
  }

  // 场景 / 地点。旧的 AI/历史分桶保持 add → update → reparent → remove，确保向后兼容；
  // 新版 UI 手动操作统一写入 ops，并在旧分桶之后严格按用户操作顺序重放。
  if (d.scenes) {
    for (const a of d.scenes.add ?? []) upsertScenePath(mem, a.path, a.desc, false, t);
    for (const u of d.scenes.update ?? []) upsertScenePath(mem, u.path, u.desc, true, t);
    for (const r of d.scenes.reparent ?? []) reparentScenePath(mem, r, t);
    for (const p of d.scenes.remove ?? []) removeScenePath(mem, p);
    for (const op of d.scenes.ops ?? []) {
      if (op.op === 'add') upsertScenePath(mem, op.path, op.desc, false, t);
      else if (op.op === 'update') upsertScenePath(mem, op.path, op.desc, true, t);
      else if (op.op === 'reparent') reparentScenePath(mem, op, t);
      else removeScenePath(mem, op.path);
    }
  }

  // NPC(指令型:rename 改名接续 / add 新登场 / update 改身份位置 / remove 退场)。施加序:rename → add → update → remove。
  // rename 先行:同一叶子里对改名角色的其他操作用的是新名字(解析时已校验)。
  // update 对不存在的名字按 upsert 创建,兼容迁移后名册为空、但后续摘要误产 update 的历史数据。
  if (d.npcs) {
    // 年龄锚点用「本叶子的故事内时间」;叶子无时间则退当前状态时间(delta.time 已在上方生效)
    const npcTime = logTime || mem.state.time;
    const stamp: ConditionStamp = { time: npcTime, floor: leaf.floor };
    const touch = (n: MemNpc): void => {
      n.updatedAt = t;
      if (typeof leaf.floor === 'number') n.lastFloor = leaf.floor;
    };
    const created = (n: MemNpc): MemNpc => {
      if (typeof leaf.floor === 'number') { n.firstFloor = leaf.floor; n.lastFloor = leaf.floor; }
      return n;
    };
    for (const r of d.npcs.rename ?? []) renameNpcInMemory(mem, r, t, leaf.floor);
    for (const add of d.npcs.add ?? []) {
      if (!add?.name?.trim()) continue;
      const id = npcId(add.name);
      const ex = mem.npcs.find(n => n.id === id);
      if (ex) {
        // 已存在:档案层(gender/title/desc/性格/关系)add 视作补全(仅填空,不覆盖既有);
        // 即时层(outfit/condition/important)仍直接覆盖(它本就是当前快照),再施加位置。
        // 年龄同为「仅填空」:重复 add 多是复述旧信息,若覆盖会把锚点错误刷新到当前时间(冻龄);
        // 真正的年龄变化(过生日/纠正)走 update。
        if (add.gender && !ex.gender) ex.gender = add.gender.trim();
        if (add.age && !ex.age) applyAge(ex, add, npcTime);
        if (add.relation && !ex.relation) ex.relation = add.relation.trim();
        if (add.ties && !ex.ties) ex.ties = add.ties.trim();
        if (add.intimacy && !ex.intimacy) ex.intimacy = add.intimacy.trim();
        if (add.title && !ex.title) ex.title = add.title.trim();
        if (add.desc && !ex.desc) ex.desc = add.desc.trim();
        if (add.personality && !ex.personality) ex.personality = add.personality.trim();
        applyNpcAffinity(ex, add, true);
        applyNpcState(ex, add, stamp);
        applyNpcPlacement(ex, add, leaf);
        mergeFormerNames(ex, add.formerNames);
        touch(ex);
      } else {
        const npc: BaibaiMemory['npcs'][number] = created({
          id,
          name: add.name.trim(),
          gender: add.gender?.trim() || undefined,
          relation: add.relation?.trim() || undefined,
          ties: add.ties?.trim() || undefined,
          intimacy: add.intimacy?.trim() || undefined,
          title: add.title?.trim() || undefined,
          desc: add.desc?.trim() || undefined,
          personality: add.personality?.trim() || undefined,
          createdAt: t,
          updatedAt: t,
        });
        applyNpcAffinity(npc, add);
        applyAge(npc, add, npcTime);
        applyNpcState(npc, add, stamp);
        applyNpcPlacement(npc, add, leaf);
        mergeFormerNames(npc, add.formerNames);
        mem.npcs.push(npc);
      }
    }
    for (const upd of d.npcs.update ?? []) {
      if (!upd?.name?.trim()) continue;
      const id = npcId(upd.name);
      let n = mem.npcs.find(x => x.id === id);
      if (!n) {
        n = created({
          id,
          name: upd.name.trim(),
          gender: upd.gender?.trim() || undefined,
          relation: upd.relation?.trim() || undefined,
          ties: upd.ties?.trim() || undefined,
          intimacy: upd.intimacy?.trim() || undefined,
          title: upd.title?.trim() || undefined,
          desc: upd.desc?.trim() || undefined,
          personality: upd.personality?.trim() || undefined,
          createdAt: t,
          updatedAt: t,
        });
        mem.npcs.push(n);
      }
      if (typeof upd.gender === 'string') n.gender = upd.gender.trim() || undefined;
      applyAge(n, upd, npcTime); // 年龄覆盖 + 锚点自动刷新(过生日/纠正)
      if (typeof upd.relation === 'string') n.relation = upd.relation.trim() || undefined;
      if (typeof upd.ties === 'string') n.ties = upd.ties.trim() || undefined;
      if (typeof upd.intimacy === 'string') n.intimacy = upd.intimacy.trim() || undefined;
      if (typeof upd.title === 'string') n.title = upd.title.trim() || undefined;
      if (typeof upd.desc === 'string') n.desc = upd.desc.trim() || undefined;
      if (typeof upd.personality === 'string') n.personality = upd.personality.trim() || undefined;
      applyNpcAffinity(n, upd); // 两侧独立覆盖,不做累加或自动联动
      applyNpcState(n, upd, stamp); // 即时层(着装/状态/重要性)覆盖刷新
      applyNpcPlacement(n, upd, leaf); // 随行/所在地变更(NPC 移动)
      mergeFormerNames(n, upd.formerNames);
      touch(n);
    }
    for (const name of d.npcs.remove ?? []) {
      if (!name?.trim()) continue;
      const idx = mem.npcs.findIndex(x => x.id === npcId(name));
      if (idx >= 0) mem.npcs.splice(idx, 1);
    }
  }

  // 计划 / 悬念
  if (d.plans) {
    (d.plans.add ?? []).forEach((add, addIdx) => {
      if (!add?.content?.trim()) return;
      const id = ownId(add) || planId(leaf.id, idBase + addIdx);
      if (mem.plans.some(p => p.id === id)) return; // 同叶子重放幂等
      const plan: MemPlan = {
        id,
        kind: add.kind === 'suspense' ? 'suspense' : 'plan',
        content: add.content.trim(),
        status: 'open',
        createdAt: t,
        createdTime: add.createdTime?.trim() || undefined,
        targetTime: add.targetTime?.trim() || undefined,
      };
      mem.plans.push(plan);
    });
    // 只更新既有未了结事项，不生成新ID，不重开或改写已结案历史。
    for (const update of d.plans.update ?? []) {
      const plan = mem.plans.find(p => p.id === update.id && p.status === 'open');
      if (!plan) continue;
      plan.content = update.content;
      if (update.targetTime !== undefined) plan.targetTime = update.targetTime || undefined;
    }
    for (const r of d.plans.resolve ?? []) {
      const p = mem.plans.find(x => x.id === resolveEntryId(r));
      if (p) {
        p.status = 'resolved';
        p.resolvedAt = t;
        // 携带「怎么了结/为什么」;裸字符串旧数据无此信息,保持不写
        if (typeof r !== 'string') {
          p.outcome = r.outcome;
          p.resolvedReason = r.reason?.trim() || undefined;
        }
      }
    }
    for (const pid of d.plans.reopen ?? []) {
      const p = mem.plans.find(x => x.id === pid);
      if (p) {
        p.status = 'open';
        p.resolvedAt = undefined;
        p.outcome = undefined; // 重开 → 清掉上次了结的结论
        p.resolvedReason = undefined;
      }
    }
    for (const pid of d.plans.remove ?? []) {
      const idx = mem.plans.findIndex(x => x.id === pid);
      if (idx >= 0) mem.plans.splice(idx, 1);
    }
  }

  // 生活小档案:add(去重)→ update → archive → remove。id 确定性:detail:${leafId}#序号(手动条目带显式 id),重放幂等
  if (d.lifeDetails) {
    (d.lifeDetails.add ?? []).forEach((add, i) => {
      const text = add.text?.trim();
      if (!text) return;
      // 同人物的同规范化文本已存在 → 不产生重复行;但把新带的 topics/anchors/until 合并进既有条(补充信息不丢)
      const dup = mem.lifeDetails.find(x => sameLifeDetail(x, add));
      if (dup) {
        if (add.topics?.length) dup.topics = add.topics.slice(0, 3);
        if (add.anchors?.length) dup.anchors = add.anchors.slice(0, 5);
        if (add.until?.trim()) dup.until = add.until.trim();
        dup.updatedAt = t;
        return;
      }
      mem.lifeDetails.push({
        id: ownId(add) || detailId(leaf.id, idBase + i),
        subject: lifeDetailSubject(add),
        text,
        topics: (add.topics ?? []).slice(0, 3),
        anchors: (add.anchors ?? []).slice(0, 5),
        tier: 'active',
        until: add.until?.trim() || undefined,
        createdTime: logTime || undefined,
        createdAt: t,
        updatedAt: t,
      });
    });
    for (const upd of d.lifeDetails.update ?? []) {
      const det = mem.lifeDetails.find(x => x.id === upd.id);
      if (!det) continue;
      if (upd.subject?.trim()) det.subject = upd.subject.trim();
      if (upd.text?.trim()) det.text = upd.text.trim();
      if (upd.topics) det.topics = upd.topics.slice(0, 3);
      if (upd.anchors) det.anchors = upd.anchors.slice(0, 5);
      if (upd.until !== undefined) det.until = upd.until.trim() || undefined; // 空串=清除时效
      if (upd.tier) det.tier = upd.tier;
      det.updatedAt = t;
    }
    for (const id of d.lifeDetails.archive ?? []) {
      const det = mem.lifeDetails.find(x => x.id === id);
      if (det) { det.tier = 'archive'; det.updatedAt = t; }
    }
    for (const id of d.lifeDetails.remove ?? []) {
      const idx = mem.lifeDetails.findIndex(x => x.id === id);
      if (idx >= 0) mem.lifeDetails.splice(idx, 1);
    }
  }

  // 信息差:add → update → resolve → reopen → remove。id 确定性:secret:${leafId}#序号(手动条目带显式 id),重放幂等
  if (d.secrets) {
    (d.secrets.add ?? []).forEach((add, i) => {
      const id = ownId(add) || secretId(leaf.id, idBase + i);
      if (mem.secrets.some(s => s.id === id)) return;
      mem.secrets.push({
        id,
        content: add.content,
        knownBy: [...(add.knownBy ?? [])],
        unaware: [...(add.unaware ?? [])],
        status: 'open',
        createdTime: logTime || undefined,
        createdAt: t,
      });
    });
    for (const upd of d.secrets.update ?? []) {
      const s = mem.secrets.find(x => x.id === upd.id);
      if (!s) continue;
      if (upd.content) s.content = upd.content;
      if (upd.knownBy) s.knownBy = [...upd.knownBy];
      if (upd.unaware) s.unaware = [...upd.unaware];
    }
    for (const id of d.secrets.resolve ?? []) {
      const s = mem.secrets.find(x => x.id === id);
      if (s) { s.status = 'resolved'; s.resolvedAt = t; }
    }
    for (const id of d.secrets.reopen ?? []) {
      const s = mem.secrets.find(x => x.id === id);
      if (s) { s.status = 'open'; s.resolvedAt = undefined; }
    }
    for (const id of d.secrets.remove ?? []) {
      const idx = mem.secrets.findIndex(x => x.id === id);
      if (idx >= 0) mem.secrets.splice(idx, 1);
    }
  }

  // 了解清单:有序日志按原顺序施加,id 规则同上(模型结果按 add 序号,手动条目带显式 id)
  if (d.knowledge?.length) {
    applyKnowledgeOps(mem.knowledge, d.knowledge, { id: leaf.id, createdAt: t, time: logTime, idBase, explicitIds: leaf.explicitIds });
  }

  // 自定义变量:按顺序把本楼路径命令施加到 JSON 状态
  if (d.varOps?.length) applyVarOps(mem.vars, d.varOps);
}

/** 叶子的故事内时间:结束时间优先(本段最后时刻),缺则起始,再缺旧 timeLabel,最后空串。 */
function leafStoryTime(leaf: LeafExtra): string {
  return optText(leaf.timeEnd) || optText(leaf.timeStart) || optText(leaf.timeLabel) || '';
}

/**
 * 补档结果与手动修改:补档先施加、手动修改在后(手动修改优先)。
 * 补档所指的角色此时还不存在、由同一叶子的手动修改新建时(角色页手动新增后又「从原文补全」,两者都记在最新一条叶子上),
 * 在手动修改之后再补这几条,不让补档落空;补档只填空字段,已存在的角色不重复处理,手动清空的字段不会被补回。
 */
function applyEnrichedAndManual(
  mem: BaibaiMemory,
  enriched: NpcEnrichment[] | undefined,
  manualOps: StoredDelta | undefined,
  storyTime: string,
  manualInfo: ReplayLeafInfo,
): void {
  const enrichTime = storyTime || mem.state.time;
  const late = enriched?.length && manualOps
    ? cleanEnrichment(enriched).filter(e => !mem.npcs.some(n => n.id === npcId(e.name)))
    : [];
  if (enriched) applyEnrichment(mem, enriched, enrichTime);
  if (!manualOps) return;
  applyStoredDeltaTo(mem, manualOps, manualInfo);
  if (late.length) applyEnrichment(mem, late, enrichTime);
}

/**
 * 重放一条叶子的各部分:delta(模型结果)→ migratedDelta(迁移状态)→ enriched(补档)→ manualOps(手动修改)。
 * withManual=false 时停在手动修改之前(合并新的手动操作时用来判断「此前已有」的条目)。
 */
function replayLeaf(mem: BaibaiMemory, leaf: LeafExtra, floor: number, withManual = true): void {
  const time = leafStoryTime(leaf);
  const info: ReplayLeafInfo = { id: leaf.id, createdAt: leaf.createdAt, time, seed: leaf.seed, floor };
  applyStoredDeltaTo(mem, leaf.delta, info);
  if (leaf.migratedDelta) applyStoredDeltaTo(mem, leaf.migratedDelta, { ...info, seed: false, idBase: MIGRATED_ADD_BASE });
  applyEnrichedAndManual(mem, leaf.enriched, withManual ? leaf.manualOps : undefined, time,
    { ...info, seed: false, idBase: MANUAL_ADD_BASE, explicitIds: true });
}

/** 这一楼的叶子是否参与重放(番外楼与失效叶子都不参与)。 */
function leafReplayed(m: STMessage | undefined): boolean {
  return !!m && !m.extra?.bbs_omit && leafValid(m);
}

/** 重放到 end 之前;stopBeforeManualAt 指定的那一楼只重放到手动修改之前。 */
function replayChat(chat: STMessage[] | null, end: number | undefined, stopBeforeManualAt?: number): BaibaiMemory {
  const mem = createEmptyMemory();
  // 变量从三层合并模板起算(无 chat 也返回初始状态);seed 时展开模板里的 ST 宏({{user}} 等)
  mem.vars = expandVarMacros(mergeTemplates(memory.varTemplates));
  if (!chat) return mem;
  const last = typeof end === 'number' ? Math.min(end, chat.length) : chat.length;
  for (let i = 0; i < last; i++) {
    if (!leafReplayed(chat[i])) continue; // 番外楼与失效叶子不参与派生重放
    replayLeaf(mem, getLeaf(chat[i])!, i, i !== stopBeforeManualAt);
  }
  // 只留最近若干条变动(注入/喂模型够用即可,省 token)
  if (mem.itemLog.length > ITEM_LOG_KEEP) mem.itemLog = mem.itemLog.slice(-ITEM_LOG_KEEP);
  return mem;
}

function derivedParts(mem: BaibaiMemory): Pick<BaibaiMemory, 'state' | 'protagonist' | 'items' | 'plans' | 'scenes' | 'npcs' | 'itemLog' | 'lifeDetails' | 'secrets' | 'knowledge' | 'vars'> {
  return { state: mem.state, protagonist: mem.protagonist, items: mem.items, plans: mem.plans, scenes: mem.scenes, npcs: mem.npcs, itemLog: mem.itemLog, lifeDetails: mem.lifeDetails, secrets: mem.secrets, knowledge: mem.knowledge, vars: mem.vars };
}

/**
 * 从 chat 重放出结构化状态。
 * 按**楼层物理顺序**扫 chat,对每条有效叶子依次施加 delta → migratedDelta → enriched → manualOps
 * (楼层序即叙事序,删消息后天然正确)。压缩节点只压文本、不带 delta、不参与重放。
 * @param upToExclusive 仅重放索引 < 该值的楼层(截断到被分析楼之前;省略=全部)。
 */
export function deriveMemory(
  chat: STMessage[] | null,
  upToExclusive?: number,
): Pick<BaibaiMemory, 'state' | 'protagonist' | 'items' | 'plans' | 'scenes' | 'npcs' | 'itemLog' | 'lifeDetails' | 'secrets' | 'knowledge' | 'vars'> {
  return derivedParts(replayChat(chat, upToExclusive));
}

/** 重放到 index 这一楼的手动修改之前(含该楼的 delta、迁移状态和补档)。 */
function deriveBeforeManualOps(chat: STMessage[], index: number): ReturnType<typeof deriveMemory> {
  return derivedParts(replayChat(chat, index + 1, index));
}

/** 变动日志保留的最近条数(注入与喂摘要共用)。 */
export const ITEM_LOG_KEEP = 8;

/**
 * 在「本楼之前的状态」上施加一份 delta(及迁移状态、补档结果、手动修改),得到本楼之后的状态;不读 chat、不改入参。
 * 施加顺序与 deriveMemory 相同:delta → migratedDelta → enriched → manualOps。
 * 供摘要落叶前判断哪些角色需要回看原文补档案(计划等稳定 id 不准确,只用于看角色)。
 */
export function deriveAfterDelta(
  before: ReturnType<typeof deriveMemory>,
  delta: StoredDelta,
  leaf: { time: string; floor?: number; enriched?: NpcEnrichment[]; migratedDelta?: StoredDelta; manualOps?: StoredDelta },
): ReturnType<typeof deriveMemory> {
  const mem = createEmptyMemory();
  Object.assign(mem, JSON.parse(JSON.stringify(before)));
  const info: ReplayLeafInfo = { id: 'projection', createdAt: 0, time: leaf.time, floor: leaf.floor };
  applyStoredDeltaTo(mem, delta, info);
  if (leaf.migratedDelta) applyStoredDeltaTo(mem, leaf.migratedDelta, { ...info, idBase: MIGRATED_ADD_BASE });
  applyEnrichedAndManual(mem, leaf.enriched, leaf.manualOps, leaf.time, { ...info, idBase: MANUAL_ADD_BASE, explicitIds: true });
  return derivedParts(mem);
}

/**
 * 算「单条 delta 相对给定先前物品状态」产生的物品变动条目(供写进该楼正文)。
 * 复用 applyStoredDeltaTo:用先前物品播种一个临时 mem,只施加这一条 delta,
 * 捕获其 itemLog 即本楼净变动(带 from→to)。time 由调用方传入(本楼故事结束时间)。
 */
export function itemChangesOf(
  delta: StoredDelta,
  priorItems: BaibaiMemory['items'],
  time: string,
): ItemLogEntry[] {
  const mem = createEmptyMemory();
  // 深拷贝先前物品作起点(避免污染调用方);只关心 items,plans/state 不影响 itemLog
  mem.items = priorItems.map(i => ({ ...i }));
  applyStoredDeltaTo(mem, { items: delta.items }, { id: 'tmp', createdAt: 0, time });
  return mem.itemLog;
}

/* ============ <bbs_items> 旁注 ↔ delta 反向同步(用户改正文) ============ */

/**
 * 解析 <bbs_items> 块的「动词式」多行文本 → 带符号物品增量。
 * 每行:`<动词> <名字> [数量]`。动词:获得=+,消耗/失去=-。缺数量默认 1。
 * 名字可含空格(取动词后、末尾可选数字前的全部);非法行忽略。
 * 返回 add 形式(qty 带符号,复用 applyStoredDeltaTo 的带符号累加 + ≤0 移除语义)。
 */
export function parseItemLogText(text: string): { name: string; qty: number }[] {
  const out: { name: string; qty: number }[] = [];
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(/^(获得|消耗|失去)\s+(.+?)(?:\s+(\d+))?$/);
    if (!m) continue;
    const sign = m[1] === '获得' ? 1 : -1;
    const name = m[2].trim();
    if (!name) continue;
    const n = m[3] ? Number(m[3]) : 1;
    if (!Number.isFinite(n) || n <= 0) continue;
    out.push({ name, qty: sign * n });
  }
  return out;
}

/**
 * 用户编辑了某楼正文后,把其中 <bbs_items> 旁注的改动反向同步回该楼叶子的 delta.items。
 *
 * 一致性判定走「同一渲染管线」:把叶子现有 delta 渲染成规范旁注,与正文里的旁注比对;
 * 相等 → 用户没动物品(只改了别处正文)→ 跳过,不碰 delta、不重写正文(避免误改/抖动)。
 * 不等 → 以正文为准:解析成带符号 add,**替换**该叶子 delta 的 items 部分(time/location/plans 保留),
 *        重算派生、删坏链,并把正文旁注重写成规范格式(顺手清掉用户的非规范写法),最后落盘。
 *
 * 注:旁注不承载描述/数量绝对值,反解析按「增量」表达;故用户改旁注会丢失原 delta 里的 desc(可接受,
 * 描述请走物品列表编辑)。无 <bbs_items> 块(用户删了整块)→ 视作清空该楼物品变动。
 * 返回是否发生了改写。
 */
export function syncItemLogFromMessage(index: number): boolean {
  assertMemoryWritable();
  const chat = getContext()?.chat;
  const leaf = getLeaf(chat?.[index]);
  if (!chat || !leaf || !leaf.delta) return false;

  // 该楼之前的物品状态(用于把 delta 渲染成与正文同口径的旁注做比对)
  const prior = deriveMemory(chat, index).items;
  const time = optText(leaf.timeEnd) || optText(leaf.timeStart) || optText(leaf.timeLabel) || '';
  const currentInline = fmtItemLogInline(itemChangesOf(leaf.delta, prior, time));

  const tagText = readItemsTagText(chat[index].mes); // null = 无块
  const editedInline = tagText === null ? '' : fmtItemLogInline(parsedToLog(parseItemLogText(tagText), prior));

  if (currentInline === editedInline) return false; // 物品旁注未变,跳过

  // 以正文为准:解析成带符号 add,替换 delta 的 items 部分。
  // 旁注不承载随身/地点,按物品名从旧 delta 的 add/update 里继承回来,避免改数量误清空间信息。
  const placeBefore = new Map<string, { carried?: boolean; location?: string }>();
  for (const e of [...(leaf.delta.items?.add ?? []), ...(leaf.delta.items?.update ?? [])]) {
    if (e.carried !== undefined || e.location !== undefined) {
      placeBefore.set(itemId(e.name), { carried: e.carried, location: e.location });
    }
  }
  const parsed = parseItemLogText(tagText ?? '');
  if (parsed.length) {
    leaf.delta.items = {
      add: parsed.map(p => {
        const place = placeBefore.get(itemId(p.name));
        return { name: p.name, qty: p.qty, ...(place ?? {}) };
      }),
    };
  } else delete leaf.delta.items;

  writeCurrentLeaf(chat[index], leaf);

  // 正文旁注重写成规范格式(用规范化后的 delta 重新渲染)
  if (!apiSettings.summaryOnlyMode) {
    const canonical = fmtItemLogInline(itemChangesOf(leaf.delta, prior, time));
    setMessageText(chat[index], writeItemLogTag(chat[index].mes, canonical));
  }

  recomputeDerived();
  pruneBrokenComps();
  scheduleLeafFlush();
  return true;
}

/** 把解析出的带符号增量套用到先前状态,得到 ItemLogEntry[](供渲染比对,与 itemChangesOf 同口径)。 */
function parsedToLog(parsed: { name: string; qty: number }[], prior: BaibaiMemory['items']): ItemLogEntry[] {
  if (!parsed.length) return [];
  return itemChangesOf({ items: { add: parsed.map(p => ({ name: p.name, qty: p.qty })) } }, prior, '');
}

/* ============ AI delta → 固化 StoredDelta ============ */

/** 解析 "p3" / "3" / "P3" -> 3 */
function parseShortRef(ref: string): number | null {
  const m = String(ref).trim().match(/^p?(\d+)$/i);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * 把 AI 返回的 SummaryDelta 固化成可持久化的 StoredDelta。
 * 关键:plans.update/resolve 的运行期短序号(p1/p2…)按 openPlansOrdered 翻译成**稳定 plan id**。
 * knowledge:了解清单功能开启时由调用方给出(提示词里展示的 k1/k2… 顺序、本楼之前的名册、主角名);
 * 不给 = 功能关闭,模型输出的 knowledge 一律不收。
 */
export function finalizeDelta(
  delta: SummaryDelta,
  openPlansOrdered: { id: string }[],
  lifeDetailsOrdered: { id: string }[] = [],
  openSecretsOrdered: { id: string }[] = [],
  knowledge?: KnowledgeFinalizeContext,
): StoredDelta {
  const out: StoredDelta = {};
  const time = optText(delta.time);
  const location = optText(delta.location);
  if (time) out.time = time;
  if (location) out.location = location;
  // 显式 [] 是清除树锚点的有效状态操作，必须保存。
  if (Array.isArray(delta.locationPath)) out.locationPath = cleanPath(delta.locationPath);
  const sceneFocus = cleanSceneFocus(delta.sceneFocus);
  if (sceneFocus !== undefined) out.sceneFocus = sceneFocus;
  const protagonist = cleanProtagonistDelta(delta.protagonist);
  if (protagonist) out.protagonist = protagonist;

  if (isRecord(delta.items)) {
    const items: NonNullable<StoredDelta['items']> = {};
    const add = cleanItemList(delta.items.add);
    const update = cleanItemList(delta.items.update);
    const remove = cleanTextList(delta.items.remove, ['name', 'item', 'id']);
    if (add.length) items.add = add;
    if (update.length) items.update = update;
    if (remove.length) items.remove = remove;
    if (Object.keys(items).length) out.items = items;
  }

  if (isRecord(delta.scenes)) {
    // 规范化路径；add 可不带描述(只建节点)，update 须带描述，显式空字符串清除错填描述。
    const scenes: NonNullable<StoredDelta['scenes']> = {};
    const add = cleanSceneList(delta.scenes.add, 'add');
    const update = cleanSceneList(delta.scenes.update, 'update');
    const reparent = cleanSceneReparentList(delta.scenes.reparent);
    if (add.length) scenes.add = add;
    if (update.length) scenes.update = update;
    if (reparent.length) scenes.reparent = reparent;
    if (Object.keys(scenes).length) out.scenes = scenes;
  }

  if (isRecord(delta.npcs)) {
    // 规范化:add/update 必须有名字才保留;rename 只留 from/to(证据在解析时已校验并移除)
    const npcs: NonNullable<StoredDelta['npcs']> = {};
    const add = cleanNpcList(delta.npcs.add);
    const update = cleanNpcList(delta.npcs.update);
    // 亲密记录关闭时,模型硬给也不收(与了解清单同口径);手动修改不经过这里,不受影响
    if (apiSettings.injection.intimacy !== true) for (const npc of [...add, ...update]) delete npc.intimacy;
    const rename = cleanNpcRenameList(delta.npcs.rename);
    const remove = cleanTextList(delta.npcs.remove, ['name', 'npc', 'id']);
    if (add.length) npcs.add = add;
    if (update.length) npcs.update = update;
    if (rename.length) npcs.rename = rename;
    if (remove.length) npcs.remove = remove;
    if (Object.keys(npcs).length) out.npcs = npcs;
  }

  if (isRecord(delta.plans)) {
    const plans: NonNullable<StoredDelta['plans']> = {};
    const add = cleanPlanAddList(delta.plans.add);
    if (add.length) plans.add = add;
    const update = cleanPlanUpdateList(delta.plans.update).flatMap(entry => {
      const n = parseShortRef(entry.id);
      const target = n === null ? undefined : openPlansOrdered[n - 1];
      return target ? [{ ...entry, id: target.id }] : [];
    });
    if (update.length) plans.update = update;
    if (arr(delta.plans.resolve).length) {
      const out: PlanResolveItem[] = [];
      for (const ref of arr(delta.plans.resolve)) {
        // 短序号可能是裸字符串 "p2" 或带结局的对象 { id:"p2", outcome, reason }
        const shortRef = namedText(ref, ['id', 'ref', 'planId']);
        const n = parseShortRef(shortRef);
        if (n === null) continue;
        const target = openPlansOrdered[n - 1];
        if (!target) continue;
        if (!isRecord(ref)) {
          out.push(target.id); // 旧格式:只翻译成稳定 id
        } else {
          const entry: PlanResolveItem = { id: target.id };
          if (ref.outcome === 'done' || ref.outcome === 'cancelled' || ref.outcome === 'failed') entry.outcome = ref.outcome;
          const reason = optText(ref.reason);
          if (reason) entry.reason = reason;
          out.push(entry);
        }
      }
      if (out.length) plans.resolve = out;
    }
    if (Object.keys(plans).length) out.plans = plans;
  }

  if (isRecord(delta.lifeDetails)) {
    // 短序号 d1/d2… 按「提示词里展示的当前档案顺序」翻译成稳定 id;已是 detail: 稳定 id 的原样保留
    const resolveDetailRef = (ref: unknown): string | null => {
      const t = namedText(ref, ['id', 'ref', 'detailId']);
      if (!t) return null;
      if (t.startsWith('detail:')) return t;
      const m = t.match(/^d(\d+)$/i);
      if (!m) return null;
      const target = lifeDetailsOrdered[Number(m[1]) - 1];
      return target?.id ?? null;
    };
    const lifeDetails: NonNullable<StoredDelta['lifeDetails']> = {};
    const add = cleanLifeDetailAddList(delta.lifeDetails.add);
    if (add.length) lifeDetails.add = add;
    const update = cleanLifeDetailUpdateList(delta.lifeDetails.update)
      .map(u => {
        const id = resolveDetailRef(u.id);
        // AI 路径剥离 tier:层级是手动投放控制,prompt 从未提供该字段;幻觉输出不得绕过「置顶手动专属」
        if (!id) return null;
        const { tier: _tier, ...rest } = u;
        return { ...rest, id };
      })
      .filter((u): u is LifeDetailUpdate & { tier?: 'pinned' | 'active' | 'archive' } => !!u);
    if (update.length) lifeDetails.update = update;
    const archive = arr(delta.lifeDetails.archive).map(resolveDetailRef).filter((x): x is string => !!x);
    if (archive.length) lifeDetails.archive = archive;
    const remove = arr(delta.lifeDetails.remove).map(resolveDetailRef).filter((x): x is string => !!x);
    if (remove.length) lifeDetails.remove = remove;
    if (Object.keys(lifeDetails).length) out.lifeDetails = lifeDetails;
  }

  if (isRecord(delta.secrets)) {
    // 短序号 s1/s2… 按「提示词里展示的未结案信息差顺序」翻译成稳定 id;找不到的条目丢弃
    const resolveSecretRef = (ref: unknown): string | null => {
      const t = namedText(ref, ['id', 'ref', 'secretId']);
      const m = t.match(/^s(\d+)$/i);
      if (!m) return null;
      return openSecretsOrdered[Number(m[1]) - 1]?.id ?? null;
    };
    const secrets: NonNullable<StoredDelta['secrets']> = {};
    const add = cleanSecretAddList(delta.secrets.add);
    if (add.length) secrets.add = add;
    const update = cleanSecretUpdateList(delta.secrets.update).flatMap(u => {
      const id = resolveSecretRef(u.id);
      return id ? [{ ...u, id }] : [];
    });
    if (update.length) secrets.update = update;
    const resolve = arr(delta.secrets.resolve).map(resolveSecretRef).filter((x): x is string => !!x);
    if (resolve.length) secrets.resolve = resolve;
    if (Object.keys(secrets).length) out.secrets = secrets;
  }

  if (knowledge && isRecord(delta.knowledge)) {
    // 本楼新登场、更新到的角色和改名后的新名字也算名册:初次见面当场得知的事要能记上
    const ops = finalizeKnowledge(delta.knowledge, { ...knowledgeNames(knowledge.roster, out.npcs), shown: knowledge.shown, userName: knowledge.userName });
    if (ops.length) out.knowledge = ops;
  }

  if (Array.isArray(delta.vars) && delta.vars.length) {
    const ops = finalizeVarOps(delta.vars);
    if (ops.length) out.varOps = ops;
  }
  return out;
}

/* ============ 写入压缩节点(森林) ============ */

/** 追加一条压缩节点(level≥1)。叶子不走这里(在消息 extra 上)。 */
export function addSummary(
  s: Omit<MemSummary, 'id' | 'createdAt'> & Partial<Pick<MemSummary, 'id' | 'createdAt'>>,
): MemSummary {
  assertMemoryWritable();
  const rec: MemSummary = {
    id: s.id ?? uid('sum'),
    text: s.text,
    level: s.level ?? 1,
    createdAt: s.createdAt ?? nowMs(),
    auto: s.auto ?? true,
    timeStart: s.timeStart,
    timeEnd: s.timeEnd,
    timeLabel: s.timeLabel,
    childIds: s.childIds ?? [],
    imported: s.imported,
    importedFloorStart: s.importedFloorStart,
    importedFloorEnd: s.importedFloorEnd,
  };
  memory.summaries.push(rec);
  saveMemory();
  return rec;
}

/* ============ 叶子(在消息 extra 上) ============ */

/** 最新一条参与重放的叶子(chat 里最后一条 leafValid 且不是番外楼的消息);无则 null */
export function latestLeaf(): { index: number; leaf: LeafExtra } | null {
  const chat = getContext()?.chat ?? [];
  for (let i = chat.length - 1; i >= 0; i--) {
    if (leafReplayed(chat[i])) return { index: i, leaf: getLeaf(chat[i])! };
  }
  return null;
}

/**
 * 把一段手动 op 合并进目标增量(叶子的 manualOps),规则与旧版写进 delta 时相同:
 *  - 同名物品 / NPC 在 add/update 与 remove 之间互斥(跨桶抵消),add 桶内保留累加;
 *  - 计划与信息差的 resolve/reopen 互斥,后一次覆盖前一次;生活小档案走 mergeLifeDetailsOp(删除后重加可复活原条目);
 *  - 主角档案按字段合并,局势卡整卡覆盖,地点、变量命令按先后追加。
 * 只改 target,返回是否有任何操作。existingLifeDetails:目标叶子手动修改之前已有的生活档案(用于复活被删条目)。
 */
function mergeManualOps(d: StoredDelta, op: StoredDelta, existingLifeDetails?: MemLifeDetail[]): boolean {
  let changed = false;

  if (typeof op.time === 'string' && op.time.trim()) { d.time = op.time; changed = true; }
  if (typeof op.location === 'string' && op.location.trim()) { d.location = op.location; changed = true; }
  if (op.locationPath !== undefined) { d.locationPath = [...op.locationPath]; changed = true; }
  if (op.protagonist) {
    d.protagonist = mergeProtagonistDelta(d.protagonist, op.protagonist);
    changed = true;
  }
  if (op.sceneFocus !== undefined) {
    d.sceneFocus = op.sceneFocus
      ? { ...op.sceneFocus, participants: [...op.sceneFocus.participants] }
      : null;
    changed = true;
  }
  if (op.items && (op.items.add?.length || op.items.update?.length || op.items.remove?.length)) {
    changed = true;
    // 关键:同名物品在 add/update 与 remove 之间必须互斥(跨桶抵消),否则改名(remove旧+add新)
    // 往返会让 remove 桶残留旧名,而重放固定按 add→update→remove 分组——最后的 remove 会把刚
    // add 回来的同名物品删掉(物品离奇消失)。add 桶内仍保留 push 累加,不动「手动+1」语义。
    const di = (d.items ??= {});
    for (const name of op.items.remove ?? []) {
      const id = itemId(name);
      // 删除压倒本叶子内对该名的 add/update;再登记待删(去重,prior 叶子的该物品靠它删除)
      if (di.add) di.add = di.add.filter(a => itemId(a.name) !== id);
      if (di.update) di.update = di.update.filter(u => itemId(u.name) !== id);
      di.remove = [...(di.remove ?? []).filter(n => itemId(n) !== id), name];
    }
    for (const a of op.items.add ?? []) {
      if (di.remove) di.remove = di.remove.filter(n => itemId(n) !== itemId(a.name)); // 撤销同名待删
      (di.add ??= []).push(a);
    }
    for (const u of op.items.update ?? []) {
      if (di.remove) di.remove = di.remove.filter(n => itemId(n) !== itemId(u.name));
      (di.update ??= []).push(u);
    }
    if (di.add && !di.add.length) delete di.add;
    if (di.update && !di.update.length) delete di.update;
    if (di.remove && !di.remove.length) delete di.remove;
    if (!Object.keys(di).length) delete d.items;
  }
  if (op.npcs && (op.npcs.add?.length || op.npcs.update?.length || op.npcs.remove?.length || op.npcs.rename?.length)) {
    changed = true;
    // 与物品同款跨桶互斥:同名 NPC 在 add/update 与 remove 之间不能并存,
    // 否则改名(remove旧+add新)往返会让 remove 桶残留旧名,重放按 add→update→remove 把刚 add 的删掉。
    const dn = (d.npcs ??= {});
    if (op.npcs.rename?.length) (dn.rename ??= []).push(...op.npcs.rename);
    for (const name of op.npcs.remove ?? []) {
      const id = npcId(name);
      if (dn.add) dn.add = dn.add.filter(a => npcId(a.name) !== id);
      if (dn.update) dn.update = dn.update.filter(u => npcId(u.name) !== id);
      dn.remove = [...(dn.remove ?? []).filter(n => npcId(n) !== id), name];
    }
    for (const a of op.npcs.add ?? []) {
      if (dn.remove) dn.remove = dn.remove.filter(n => npcId(n) !== npcId(a.name));
      (dn.add ??= []).push(a);
    }
    for (const u of op.npcs.update ?? []) {
      if (dn.remove) dn.remove = dn.remove.filter(n => npcId(n) !== npcId(u.name));
      (dn.update ??= []).push(u);
    }
    if (dn.add && !dn.add.length) delete dn.add;
    if (dn.update && !dn.update.length) delete dn.update;
    if (dn.remove && !dn.remove.length) delete dn.remove;
    if (!Object.keys(dn).length) delete d.npcs;
  }
  if (op.scenes && (
    op.scenes.add?.length
    || op.scenes.update?.length
    || op.scenes.reparent?.length
    || op.scenes.remove?.length
    || op.scenes.ops?.length
  )) {
    changed = true;
    const ds = (d.scenes ??= {});
    if (op.scenes.add?.length) (ds.add ??= []).push(...op.scenes.add);
    if (op.scenes.update?.length) (ds.update ??= []).push(...op.scenes.update);
    if (op.scenes.reparent?.length) (ds.reparent ??= []).push(...op.scenes.reparent);
    if (op.scenes.remove?.length) (ds.remove ??= []).push(...op.scenes.remove);
    if (op.scenes.ops?.length) (ds.ops ??= []).push(...op.scenes.ops);
  }
  if (op.plans && (op.plans.add?.length || op.plans.update?.length || op.plans.resolve?.length || op.plans.remove?.length || op.plans.reopen?.length)) {
    changed = true;
    const dp = (d.plans ??= {});
    if (op.plans.add?.length) (dp.add ??= []).push(...op.plans.add);
    if (op.plans.update?.length) (dp.update ??= []).push(...op.plans.update);
    for (const r of op.plans.resolve ?? []) {
      const rid = resolveEntryId(r);
      dp.reopen = (dp.reopen ?? []).filter(x => x !== rid); // 互斥
      dp.resolve = [...(dp.resolve ?? []).filter(x => resolveEntryId(x) !== rid), r];
    }
    for (const id of op.plans.reopen ?? []) {
      dp.resolve = (dp.resolve ?? []).filter(x => resolveEntryId(x) !== id); // 互斥
      dp.reopen = [...(dp.reopen ?? []).filter(x => x !== id), id];
    }
    for (const id of op.plans.remove ?? []) {
      (dp.remove ??= []).push(id);
    }
    if (dp.resolve && !dp.resolve.length) delete dp.resolve;
    if (dp.reopen && !dp.reopen.length) delete dp.reopen;
  }
  // 手动条目都带显式 id,只按 id 在本增量里找同批新增(不按叶子序号)
  if (mergeLifeDetailsOp(d, op.lifeDetails, { existingDetails: existingLifeDetails, explicitIds: true })) changed = true;
  if (op.secrets && (op.secrets.add?.length || op.secrets.update?.length || op.secrets.resolve?.length || op.secrets.reopen?.length || op.secrets.remove?.length)) {
    changed = true;
    // 结案与重开互斥(同 plans);新增、修改与删除按先后追加
    const dsec = (d.secrets ??= {});
    if (op.secrets.add?.length) (dsec.add ??= []).push(...op.secrets.add);
    if (op.secrets.update?.length) (dsec.update ??= []).push(...op.secrets.update);
    for (const id of op.secrets.resolve ?? []) {
      dsec.reopen = (dsec.reopen ?? []).filter(x => x !== id);
      dsec.resolve = [...(dsec.resolve ?? []).filter(x => x !== id), id];
    }
    for (const id of op.secrets.reopen ?? []) {
      dsec.resolve = (dsec.resolve ?? []).filter(x => x !== id);
      dsec.reopen = [...(dsec.reopen ?? []).filter(x => x !== id), id];
    }
    for (const id of op.secrets.remove ?? []) (dsec.remove ??= []).push(id);
    if (dsec.resolve && !dsec.resolve.length) delete dsec.resolve;
    if (dsec.reopen && !dsec.reopen.length) delete dsec.reopen;
    if (!Object.keys(dsec).length) delete d.secrets;
  }
  if (op.knowledge?.length) {
    // 有序日志直接追加:重放严格按先后施加,删了再加回、改名后再改写都不需要跨桶抵消
    (d.knowledge ??= []).push(...op.knowledge);
    changed = true;
  }
  if (op.varOps?.length) {
    // 追加本次命令(按顺序,后施加者覆盖前者)
    (d.varOps ??= []).push(...op.varOps);
    changed = true;
  }
  return changed;
}

/** 叶子各部分(含其他分页上的副本)里已经用过的显式条目 id。 */
function usedExplicitIds(chat: STMessage[]): Set<string> {
  const used = new Set<string>();
  const collect = (leaf: unknown): void => {
    if (!isRecord(leaf)) return;
    for (const part of [leaf.delta, leaf.migratedDelta, leaf.manualOps]) {
      if (!isRecord(part)) continue;
      for (const kind of ['plans', 'lifeDetails', 'secrets'] as const) {
        const group = part[kind];
        if (!isRecord(group)) continue;
        for (const add of arr(group.add)) if (isRecord(add) && typeof add.id === 'string') used.add(add.id);
      }
      for (const op of arr(part.knowledge)) if (isRecord(op) && op.op === 'add' && typeof op.id === 'string') used.add(op.id);
    }
  };
  for (const m of chat) {
    collect(m?.extra?.bbs_leaf);
    const pages = (m as unknown as Record<string, unknown> | undefined)?.swipe_info;
    if (Array.isArray(pages)) for (const page of pages) if (isRecord(page) && isRecord(page.extra)) collect(page.extra.bbs_leaf);
  }
  return used;
}

/**
 * 给手动新增的计划、生活档案、信息差、了解清单条目分配显式稳定 id:「类型:写入时的叶子 id#序号」,序号从 MANUAL_ADD_BASE 起取第一个没用过的。
 * 叶子失效、修改移到别的叶子后 id 不变,之后对它的结案、修改和删除仍然有效。
 */
function withManualIds(op: StoredDelta, leafId: string, used: Set<string>): StoredDelta {
  const next = (kind: 'plan' | 'detail' | 'secret' | 'know'): string => {
    let n = MANUAL_ADD_BASE;
    while (used.has(`${kind}:${leafId}#${n}`)) n++;
    const id = `${kind}:${leafId}#${n}`;
    used.add(id);
    return id;
  };
  const out: StoredDelta = { ...op };
  if (op.plans?.add?.length) out.plans = { ...op.plans, add: op.plans.add.map(a => (a.id ? a : { ...a, id: next('plan') })) };
  if (op.lifeDetails?.add?.length) out.lifeDetails = { ...op.lifeDetails, add: op.lifeDetails.add.map(a => (a.id ? a : { ...a, id: next('detail') })) };
  if (op.secrets?.add?.length) out.secrets = { ...op.secrets, add: op.secrets.add.map(a => (a.id ? a : { ...a, id: next('secret') })) };
  if (op.knowledge?.length) out.knowledge = op.knowledge.map(k => (k.op !== 'add' || k.id ? k : { ...k, id: next('know') }));
  return out;
}

/** 深拷贝一份增量(去掉 undefined 字段),合并时不与调用方或其他分页共用对象。 */
function cloneDelta(d: StoredDelta): StoredDelta {
  return JSON.parse(JSON.stringify(d ?? {})) as StoredDelta;
}

/**
 * 把一段手动 op 写进「最新一条参与重放的叶子」的 manualOps(不并入 delta),改内存 extra → 重算 + 落盘(chat 文件)。
 * 手动修改与模型结果分开保存:重新摘要、重抽替换这条叶子时由引擎沿用 manualOps;叶子失效时由 relocateManualOps
 * 移到之前最近一条有效叶子。合并规则见 mergeManualOps;新增条目分配显式稳定 id。
 * 无有效叶子时返回 false(页面据此禁用手动添加);没有任何操作时也返回 false。
 * 不改变叶子的结构与 swipe 归属,故不影响 leafValid。
 */
export function appendOpToLatestLeaf(op: StoredDelta): boolean {
  assertMemoryWritable();
  const found = latestLeaf();
  if (!found) return false;
  const { index, leaf } = found;
  const chat = getContext()!.chat;
  const target = leaf.manualOps ? cloneDelta(leaf.manualOps) : {};
  const incoming = withManualIds(cloneDelta(op), leaf.id, usedExplicitIds(chat));
  const existingLifeDetails = incoming.lifeDetails?.add?.length ? deriveBeforeManualOps(chat, index).lifeDetails : undefined;
  if (!mergeManualOps(target, incoming, existingLifeDetails)) return false;
  leaf.manualOps = target;

  // 重设 extra 引用以确保持久化带上改动
  writeCurrentLeaf(chat[index], leaf);

  recomputeDerived();
  pruneBrokenComps();
  scheduleLeafFlush();
  return true;
}

/**
 * 把多段手动 op 分别写进指定楼层的叶子,规则与 appendOpToLatestLeaf 相同(合并进 manualOps、新增条目分配显式 id)。
 * 该楼层没有参与重放的叶子时写到它之前最近的一条,再没有则写到最新一条;floor 为 null 时直接写到最新一条。
 * 全部写完后只重算、落盘一次。返回写入成功的段数(没有任何操作的段不计);无有效叶子时返回 0。
 */
export function appendOpsToFloorLeaves(entries: { floor: number | null; op: StoredDelta }[]): number {
  assertMemoryWritable();
  const latest = latestLeaf();
  if (!latest || !entries.length) return 0;
  const chat = getContext()!.chat;
  const used = usedExplicitIds(chat);
  let written = 0;
  for (const { floor, op } of entries) {
    let index = latest.index;
    if (floor !== null) {
      for (let i = Math.min(floor, chat.length - 1); i >= 0; i--) {
        if (leafReplayed(chat[i])) { index = i; break; }
      }
    }
    const leaf = getLeaf(chat[index])!;
    const target = leaf.manualOps ? cloneDelta(leaf.manualOps) : {};
    const incoming = withManualIds(cloneDelta(op), leaf.id, used);
    const existingLifeDetails = incoming.lifeDetails?.add?.length ? deriveBeforeManualOps(chat, index).lifeDetails : undefined;
    if (!mergeManualOps(target, incoming, existingLifeDetails)) continue;
    leaf.manualOps = target;
    writeCurrentLeaf(chat[index], leaf);
    written++;
  }
  if (!written) return 0;
  recomputeDerived();
  pruneBrokenComps();
  scheduleLeafFlush();
  return written;
}

/**
 * 增量里是否有任何操作。显式的 locationPath:[]、sceneFocus:null 和空字符串都算:
 * 手动修改里的空字符串表示清空(如清除主角伤情 protagonist.condition:''),同样要随叶子移动。
 */
function deltaHasOps(d: unknown): boolean {
  if (!isRecord(d)) return false;
  if (Array.isArray(d.locationPath)) return true;
  return Object.values(d).some(v => v === null || (Array.isArray(v) ? v.length > 0 : isRecord(v) ? deltaHasOps(v) : v !== undefined));
}

/** 一条消息的各分页(ST 的 swipe_info);没有时为空数组。 */
function swipePages(m: STMessage): unknown[] {
  const pages = (m as unknown as Record<string, unknown>).swipe_info;
  return Array.isArray(pages) ? pages : [];
}

/**
 * 叶子失效(重抽、翻页后不再属于当前显示的回复,或该楼被标为番外)时,把它上面的手动修改(manualOps)
 * 合并到它之前最近一条参与重放的叶子的 manualOps,并从原处移除(当前页和其他分页上的同一叶子副本都去掉,
 * 翻回原页时不会重复施加)。合并规则与手动写入相同(mergeManualOps),新增条目的显式 id 不变。
 * 找不到之前的有效叶子时保留原处。返回是否有改动;有改动时调用方负责 recomputeDerived 与落盘。
 * evictFloor:这一楼的当前叶子仍有效、但即将被替换(重新生成会删掉这条回复)时,也把它的手动修改先移走。
 */
export function relocateManualOps(chat: STMessage[], evictFloor?: number): boolean {
  if (!chat?.length || memoryWriteIssue()) return false;
  let changed = false;
  for (let i = 0; i < chat.length; i++) {
    const m = chat[i];
    if (!m) continue;
    const current = getLeaf(m);
    const live = leafReplayed(m) && i !== evictFloor ? current : undefined;
    // 同一叶子可能在当前页和其他分页各有一份副本:按叶子 id 归并,取操作最多的一份(手动操作只会追加)
    const moving = new Map<string, StoredDelta>();
    const consider = (leaf: unknown): void => {
      if (!isRecord(leaf) || typeof leaf.id !== 'string' || !deltaHasOps(leaf.manualOps)) return;
      if (live && leaf.id === live.id) return;
      const ops = leaf.manualOps as StoredDelta;
      const prev = moving.get(leaf.id);
      if (!prev || JSON.stringify(ops).length > JSON.stringify(prev).length) moving.set(leaf.id, ops);
    };
    if (current && !live) consider(current);
    const swipeId = typeof m.swipe_id === 'number' ? m.swipe_id : 0;
    swipePages(m).forEach((page, k) => {
      if (k !== swipeId && isRecord(page) && isRecord(page.extra)) consider(page.extra.bbs_leaf);
    });
    if (!moving.size) continue;
    let j = i - 1;
    while (j >= 0 && !leafReplayed(chat[j])) j--;
    if (j < 0) continue; // 找不到之前的有效叶子:保留原处
    const targetLeaf = getLeaf(chat[j])!;
    const target = targetLeaf.manualOps ? cloneDelta(targetLeaf.manualOps) : {};
    const existingLifeDetails = [...moving.values()].some(ops => ops.lifeDetails?.add?.length)
      ? deriveBeforeManualOps(chat, j).lifeDetails : undefined;
    for (const ops of moving.values()) mergeManualOps(target, cloneDelta(ops), existingLifeDetails);
    targetLeaf.manualOps = target;
    writeCurrentLeaf(chat[j], targetLeaf);
    // 从原处移除:当前页与各分页上同一叶子的副本
    const strip = (leaf: unknown): void => {
      if (isRecord(leaf) && typeof leaf.id === 'string' && moving.has(leaf.id) && 'manualOps' in leaf) delete leaf.manualOps;
    };
    if (current && moving.has(current.id)) {
      strip(current);
      writeCurrentLeaf(m, current);
    }
    for (const page of swipePages(m)) if (isRecord(page) && isRecord(page.extra)) strip(page.extra.bbs_leaf);
    changed = true;
  }
  return changed;
}

/**
 * 手动把整棵变量状态设为 newJson(派生数据,写回最新叶子的一条根 set 命令)。
 * 供变量页「编辑当前值(JSON)」用:用户直接编辑整份 JSON,存成 set('', newJson)。
 * 无有效叶子返回 false。
 */
export function setVarsRoot(newJson: Record<string, JsonValue>): boolean {
  return appendOpToLatestLeaf({ varOps: [{ op: 'set', path: '', value: newJson }] });
}

/** 手动覆盖主角当前档案。空字符串会清除对应旧值。 */
export function setProtagonist(patch: ProtagonistDelta): boolean {
  const clean = cleanProtagonistDelta(patch);
  return clean ? appendOpToLatestLeaf({ protagonist: clean }) : false;
}

/** 手动添加一条生活细节(挂在最新叶子;新条目进 active 层)。无有效叶子时返回 false。 */
export function addLifeDetail(input: LifeDetailAdd): boolean {
  const clean = cleanLifeDetailAdd(input);
  return clean ? appendOpToLatestLeaf({ lifeDetails: { add: [clean] } }) : false;
}

/** 手动更新一条生活细节(文案/标签/时效/层级)。置顶/沉降/恢复都走这里。无有效叶子时返回 false。 */
export function updateLifeDetail(id: string, patch: Omit<LifeDetailUpdate, 'id'> & { tier?: 'pinned' | 'active' | 'archive' }): boolean {
  const clean = cleanLifeDetailUpdate({ ...patch, id });
  return clean ? appendOpToLatestLeaf({ lifeDetails: { update: [clean] } }) : false;
}

/** 手动删除一条生活细节。无有效叶子时返回 false。 */
export function removeLifeDetail(id: string): boolean {
  return appendOpToLatestLeaf({ lifeDetails: { remove: [id] } });
}

/** 手动结案一条信息差(挂在最新叶子)。无有效叶子时返回 false。 */
export function resolveSecret(id: string): boolean {
  return appendOpToLatestLeaf({ secrets: { resolve: [id] } });
}

/** 手动重开一条已结案的信息差。无有效叶子时返回 false。 */
export function reopenSecret(id: string): boolean {
  return appendOpToLatestLeaf({ secrets: { reopen: [id] } });
}

/** 手动删除一条信息差。无有效叶子时返回 false。 */
export function removeSecret(id: string): boolean {
  return appendOpToLatestLeaf({ secrets: { remove: [id] } });
}

/** 手动给某角色添一条了解(早已知道的事、或写明不知道的事)。内容为空或无有效叶子时返回 false。 */
export function addKnowledge(subject: string, text: string): boolean {
  const s = subject.trim();
  const t = text.trim();
  return s && t ? appendOpToLatestLeaf({ knowledge: [{ op: 'add', subject: s, text: t }] }) : false;
}

/** 手动改写一条了解(纠正或揭穿后的认知)。内容为空或无有效叶子时返回 false。 */
export function updateKnowledge(id: string, text: string): boolean {
  const t = text.trim();
  return t ? appendOpToLatestLeaf({ knowledge: [{ op: 'update', id, text: t }] }) : false;
}

/** 手动删除一条了解。无有效叶子时返回 false。 */
export function removeKnowledge(id: string): boolean {
  return appendOpToLatestLeaf({ knowledge: [{ op: 'remove', id }] });
}

/**
 * 手动编辑一个物品(派生数据,写回最新叶子的 delta)。
 *  - 改名:物品 id 按规范化名确定,改名等于换 id → 用 remove(旧名) + add(新名,带 qty/desc/位置) 表达。
 *  - 仅改 qty/desc/位置:用 update(按原名匹配,设为新值)。
 * 两种都经 appendOpToLatestLeaf 落到最新叶子。无有效叶子时返回 false。
 *
 * 位置(carried/location):patch 未显式给时,改名场景从派生的旧物品继承——否则改个名字
 * 就把「在武器库」这类存放信息丢了(用 add 重建会丢非 add 字段)。
 */
export function editItem(
  oldName: string,
  patch: { name?: string; qty?: number; desc?: string; carried?: boolean; location?: string },
): boolean {
  const newName = patch.name?.trim() || oldName;
  const desc = patch.desc?.trim() || undefined;
  const qty = typeof patch.qty === 'number' && Number.isFinite(patch.qty) ? patch.qty : undefined;

  // 位置:patch 明确给了用 patch 的;否则从旧物品继承(改名不丢存放地)
  const prev = memory.items.find(i => i.id === itemId(oldName));
  const carried = patch.carried !== undefined ? patch.carried : prev?.carried;
  const location = patch.location !== undefined ? (patch.location.trim() || undefined) : prev?.location;

  if (norm(newName) !== norm(oldName)) {
    // 改名:删旧名 + 以新名重建。
    // add 是「累加」语义,只有当新名在所有叶子里都不存在时才等于「设为该值」;
    // 但改名往返(A→B→A)时,A 往往在更早的叶子里已被 add 过,remove 只作用于本次删的旧名,
    // 拦不住早期叶子对 A 的累加 —— 会把数量叠上去(3 改回后变 4)。
    // 故再补一条 update:重放序 add→update,add 先建身份/描述/位置(哪怕误累加),
    // update 把数量「设为绝对值」,与物品源自哪条叶子无关。qty 未给(留空=不计数)时不发 update。
    return appendOpToLatestLeaf({
      items: {
        remove: [oldName],
        add: [{ name: newName, qty, desc, carried, location }],
        ...(qty !== undefined ? { update: [{ name: newName, qty }] } : {}),
      },
    });
  }
  // 同名:更新数量/描述/位置(update 是「设为新值」)
  return appendOpToLatestLeaf({ items: { update: [{ name: newName, qty, desc, carried, location }] } });
}

/* ============ NPC 手动 op(写回最新叶子,与 editItem 同范式) ============ */

/** 手动新增一个 NPC。无有效叶子返回 false。 */
export function upsertNpc(
  fields: NpcAffinity & {
    name: string;
    gender?: string;
    age?: string;
    relation?: string;
    ties?: string;
    intimacy?: string;
    title?: string;
    desc?: string;
    personality?: string;
    outfit?: string;
    condition?: string;
    important?: boolean;
    follow?: boolean;
    location?: string;
  },
): boolean {
  const name = fields.name.trim();
  if (!name) return false;
  return appendOpToLatestLeaf({
    npcs: {
      add: [{
        name,
        gender: fields.gender?.trim() || undefined,
        age: fields.age?.trim() || undefined,
        relation: fields.relation?.trim() || undefined,
        affinityInner: cleanNpcAffinityLevel(fields.affinityInner),
        affinityOuter: cleanNpcAffinityLevel(fields.affinityOuter),
        affinityNote: fields.affinityNote?.trim(),
        ties: fields.ties?.trim() || undefined,
        intimacy: fields.intimacy?.trim() || undefined,
        title: fields.title?.trim() || undefined,
        desc: fields.desc?.trim() || undefined,
        personality: fields.personality?.trim() || undefined,
        outfit: fields.outfit?.trim() || undefined,
        condition: fields.condition?.trim() || undefined,
        important: fields.important,
        follow: fields.follow,
        location: fields.location?.trim() || undefined,
      }],
    },
  });
}

/**
 * 手动编辑一个 NPC(派生数据,写回最新叶子的 delta),与 editItem 同范式。
 *  - 改名:NPC id 按规范化名确定,改名等于换 id → remove(旧名) + add(新名,带全字段)。
 *  - 仅改字段:update(按原名匹配,设为新值)。
 * 随行/所在地(follow/location):patch 未显式给时,改名场景从派生的旧 NPC 继承(改名不丢位置)。
 * 无有效叶子返回 false。
 */
export function editNpc(
  oldName: string,
  patch: NpcAffinity & {
    name?: string;
    gender?: string;
    age?: string;
    relation?: string;
    ties?: string;
    intimacy?: string;
    title?: string;
    desc?: string;
    personality?: string;
    outfit?: string;
    condition?: string;
    important?: boolean;
    follow?: boolean;
    location?: string;
  },
): boolean {
  const newName = patch.name?.trim() || oldName;

  // 位置 / 即时层:patch 明确给了用 patch 的;否则从旧 NPC 继承(改名不丢所在地/随行/状态/重要性)。
  // location 保留空字符串(用户清空输入=所在不明),不能像旧逻辑那样被洗成 undefined 而清不掉。
  const prev = memory.npcs.find(n => n.id === npcId(oldName));
  // 各文本字段:输入框清空且原来有值时记成空字符串(重放时空字符串=清空),洗成 undefined 会被当成「不改」;
  // 原来就没有值则不记,免得空值钉在这条叶子上,重新摘要这一楼时把模型新写的内容清掉。
  const text = (input: string | undefined, before: string | undefined): string | undefined =>
    input === undefined ? before : (input.trim() || (before ? '' : undefined));
  const gender = text(patch.gender, prev?.gender);
  const relation = text(patch.relation, prev?.relation);
  const ties = text(patch.ties, prev?.ties);
  const intimacy = text(patch.intimacy, prev?.intimacy);
  const title = text(patch.title, prev?.title);
  const desc = text(patch.desc, prev?.desc);
  const personality = text(patch.personality, prev?.personality);
  const follow = patch.follow !== undefined ? patch.follow : prev?.follow;
  const location = patch.location !== undefined ? patch.location.trim() : (prev?.location ?? '');
  const outfit = text(patch.outfit, prev?.outfit);
  const condition = text(patch.condition, prev?.condition);
  const important = patch.important !== undefined ? patch.important : prev?.important;

  // 年龄:值没变(或未提供)时必须连旧锚点一起带上,否则重放会把锚点错误刷新到本叶子时间(等于冻龄);
  // 用户真改了年龄才留空 ageTime,让重放盖上当前故事时间作新锚点;清空时连锚点一起清掉。
  const age = text(patch.age, prev?.age);
  const ageTime = age && age === prev?.age ? prev?.ageTime : undefined;
  // 伤情锚点同理:伤情没改时沿用原记录时间,改名(删旧建新)也不重置伤势进展提醒;改了伤情才重新计时。
  const conditionTime = condition && condition === prev?.condition ? prev?.conditionTime : undefined;

  // 改名也保留两侧和说明;未传不动,显式 null/空串可恢复未知/清空说明。
  const affinity: NpcAffinity = {};
  if (prev && norm(newName) !== norm(oldName)) applyNpcAffinity(affinity, prev);
  applyNpcAffinity(affinity, patch);
  const evidence = patch.location === undefined && patch.follow === undefined
    ? { locationStale: prev?.locationStale, lastKnownLocation: prev?.lastKnownLocation } : {};
  const fields = { gender, age, ageTime, relation, ties, intimacy, title, desc, personality, outfit, condition, conditionTime, important, follow, location, ...affinity, ...evidence };
  if (norm(newName) !== norm(oldName)) {
    return appendOpToLatestLeaf({
      npcs: { remove: [oldName], add: [{ name: newName, ...fields }] },
      // 改名同步归属,不改正文或稳定 id;删除角色本身则保留其历史生活档案。
      lifeDetails: { update: memory.lifeDetails
        .filter(d => lifeDetailSubject(d) !== 'user' && norm(lifeDetailSubject(d)) === norm(oldName))
        .map(d => ({ id: d.id, subject: newName })) },
      // 了解清单同理:按名字挂在角色身上,改名后条目跟着走
      knowledge: knowledgeOf(memory.knowledge, oldName).map(k => ({ op: 'update' as const, id: k.id, subject: newName })),
    });
  }
  return appendOpToLatestLeaf({ npcs: { update: [{ name: newName, ...fields }] } });
}

/**
 * 切换某 NPC 的随行状态(同伴/取消同伴)。
 *  - follow=true:标记随行(applyNpcPlacement 会清掉 location)。
 *  - follow=false:取消随行;可选传入 location 指定「留在哪」,不传则保留原所在地。
 */
export function setNpcFollow(name: string, follow: boolean, location?: string): boolean {
  const nm = name.trim();
  if (!nm) return false;
  const loc = follow ? undefined : (location?.trim() || undefined);
  return appendOpToLatestLeaf({ npcs: { update: [{ name: nm, follow, location: loc }] } });
}

/** 切换某 NPC 的「主要角色」标记(升/降重要性);与 setNpcFollow 同范式,写回最新叶子。 */
export function setNpcImportant(name: string, important: boolean): boolean {
  const nm = name.trim();
  if (!nm) return false;
  return appendOpToLatestLeaf({ npcs: { update: [{ name: nm, important }] } });
}

/** 手动删除一个 NPC(退场)。 */
export function removeNpc(name: string): boolean {
  const nm = name.trim();
  if (!nm) return false;
  return appendOpToLatestLeaf({ npcs: { remove: [nm] } });
}

/**
 * 手动「从原文补全档案」的写入:挂在最新一条有效叶子的 enriched 上(与其他手动操作同一路径),
 * 重放时只填该角色此刻为空的字段。同名已有一条时合并字段,先写入的值保留。无有效叶子时返回 false。
 * 重新摘要该叶子时 enriched 随之沿用,不会像 delta 里的手动操作那样被新结果替换。
 */
export function appendEnrichmentToLatestLeaf(entry: NpcEnrichment): boolean {
  assertMemoryWritable();
  const clean = cleanEnrichment([entry])[0];
  if (!clean) return false;
  const found = latestLeaf();
  if (!found) return false;
  const { index, leaf } = found;
  const chat = getContext()!.chat;
  const list = cleanEnrichment(leaf.enriched);
  const same = list.find(e => norm(e.name) === norm(clean.name));
  if (same) {
    for (const key of NPC_ENRICH_FIELDS) if (clean.fields[key] && !same.fields[key]) same.fields[key] = clean.fields[key];
    if (clean.source === 'manual') same.source = 'manual';
  } else list.push(clean);
  leaf.enriched = list;
  writeCurrentLeaf(chat[index], leaf);
  recomputeDerived();
  scheduleLeafFlush();
  return true;
}

/* ============ 场景手动 op(写回最新叶子,与 editItem 同范式) ============ */

/** 手动新增/补全一个地点(逐级地理路径),描述可以留空。无有效叶子返回 false。 */
export function upsertScene(path: string[], desc?: string): boolean {
  const clean = normScenePath(path);
  if (!clean.length) return false;
  return appendOpToLatestLeaf({ scenes: { ops: [{ op: 'add', path: clean, desc: desc?.trim() || undefined }] } });
}

/** 手动更新一个地点的描述(覆盖);留空即清除描述,地点保留。 */
export function editSceneDesc(path: string[], desc: string): boolean {
  const clean = normScenePath(path);
  if (!clean.length) return false;
  return appendOpToLatestLeaf({ scenes: { ops: [{ op: 'update', path: clean, desc: desc.trim() }] } });
}

/**
 * 改某地点的名字(连子树一起改)。改名 = 同父下换末段名 = reparent 的一个情形:
 * newPath 保留原上级、只换末段,reparentScenePath 会把整棵子树平移到新名下,子节点不丢失。
 * 名字没变则只更新描述(若给了)。
 */
export function renameScene(oldPath: string[], newName: string, desc?: string): boolean {
  const clean = normScenePath(oldPath);
  const nm = newName.trim();
  if (!clean.length || !nm) return false;
  if (norm(nm) === norm(clean[clean.length - 1])) {
    return desc !== undefined ? editSceneDesc(clean, desc) : false; // 名没变,只改描述
  }
  const newPath = [...clean.slice(0, -1), nm];
  const descs = desc?.trim() ? { [nm]: desc.trim() } : undefined;
  return appendOpToLatestLeaf({ scenes: { ops: [{ op: 'reparent', node: clean, newPath, descs }] } });
}

/**
 * 手动重设父级 / 改名 / 插层(连子树平移),用一条 reparent 表达。
 *  - newPath:目标完整路径(末段可与原名不同 = 顺带改名;前缀即新上级,空前缀=顶级)。
 *  - descs:newPath 上各级的描述(键=该级地名),用于补建父级 + 更新被移动节点自身的描述;
 *    只认非空描述。被移动节点自己的描述给了空串时,移动后紧跟一条 update 清除原描述。
 * 复用与 AI 同一套 reparent 重放逻辑。
 */
export function reparentScene(nodePath: string[], newPath: string[], descs?: Record<string, string>): boolean {
  const node = normScenePath(nodePath);
  const to = normScenePath(newPath);
  if (!node.length || !to.length) return false;
  if (sceneId(to) === sceneId(node)) return false; // 路径没变
  const ops: SceneOp[] = [{ op: 'reparent', node, newPath: to, descs }];
  const own = descs?.[to[to.length - 1]];
  if (own !== undefined && !own.trim() && memory.scenes.find(s => s.id === sceneId(node))?.desc) {
    ops.push({ op: 'update', path: to, desc: '' });
  }
  return appendOpToLatestLeaf({ scenes: { ops } });
}

/** 手动删除一个地点(连带其后代)。 */
export function removeScene(path: string[]): boolean {
  const clean = normScenePath(path);
  if (!clean.length) return false;
  return appendOpToLatestLeaf({ scenes: { ops: [{ op: 'remove', path: clean }] } });
}

/** 手动删改后，缓存和已经交给宿主的旧文字都不能再用。 */
function invalidateEditedRecall(): void {
  invalidateRecallCache();
  dropRecallInjection();
}

/** 删除某条消息上的叶子(清 extra),然后级联删坏链 + 重算 + 落盘 */
export function deleteLeafAt(index: number): boolean {
  assertMemoryWritable();
  const chat = getContext()?.chat;
  if (!chat || !chat[index]?.extra?.bbs_leaf) return false;
  writeCurrentLeaf(chat[index], undefined);
  recomputeDerived();
  pruneBrokenComps();
  scheduleLeafFlush();
  invalidateEditedRecall(); // 叶子没了 → 召回不该再命中含它的旧结果
  scheduleVectorIndex(); // 叶子没了 → 对账删掉它的向量,免得被继续召回
  return true;
}

/**
 * 手动编辑某条消息上的叶子:摘要正文 + 故事内起止时间。
 * 摘要字段不是 leafValid 的判据,编辑后叶子仍有效。
 * timeEnd 同步写进 delta.time(覆盖型当前状态,重放即生效);编辑后清掉旧的 timeLabel(已被起止取代)。
 */
export function editLeafAt(index: number, text: string, timeStart: string, timeEnd: string): boolean {
  assertMemoryWritable();
  const chat = getContext()?.chat;
  const leaf = getLeaf(chat?.[index]);
  if (!chat || !leaf) return false;
  leaf.text = text.trim();
  const s = timeStart.trim();
  const e = timeEnd.trim();
  leaf.timeStart = s || undefined;
  leaf.timeEnd = e || undefined;
  leaf.timeLabel = undefined; // 起止已是权威,旧合并串作废
  leaf.delta = leaf.delta ?? {};
  // 覆盖型当前时间取结束时间;两端皆空才清除
  if (e) leaf.delta.time = e;
  else if (s) leaf.delta.time = s;
  else delete leaf.delta.time;
  writeCurrentLeaf(chat[index], leaf);
  recomputeDerived();
  scheduleLeafFlush();
  invalidateEditedRecall(); // 摘要变了 → 召回结果会变,先失效再重算
  scheduleVectorIndex(); // 正文变了 → docHash 变,防抖重 embed,召回及时用上新内容
  return true;
}

/**
 * 楼内面板专用:整体编辑某楼叶子(摘要正文 + 起止时间 + 结构化 delta)。
 * 与 editLeafAt 的区别:连 delta 一起替换,一次重放。供楼内面板「改关键字段 / 删条目」用。
 * delta 由调用方在克隆上改好后整体传入(只改现有条目值 / 删条目,不涉及跨桶抵消逻辑,故直接替换即可)。
 * 时间处理与 editLeafAt 一致:timeEnd(缺则 timeStart)覆盖写进 delta.time;两端皆空则清除。
 */
export function editLeafFull(
  index: number,
  patch: { text: string; timeStart: string; timeEnd: string; delta: StoredDelta },
): boolean {
  assertMemoryWritable();
  const chat = getContext()?.chat;
  const leaf = getLeaf(chat?.[index]);
  if (!chat || !leaf) return false;
  leaf.text = patch.text.trim();
  const s = patch.timeStart.trim();
  const e = patch.timeEnd.trim();
  leaf.timeStart = s || undefined;
  leaf.timeEnd = e || undefined;
  leaf.timeLabel = undefined; // 起止已是权威,旧合并串作废
  const delta: StoredDelta = { ...patch.delta };
  // 覆盖型当前时间取结束时间;两端皆空才清除(与 editLeafAt 同口径)
  if (e) delta.time = e;
  else if (s) delta.time = s;
  else delete delta.time;
  leaf.delta = delta;
  writeCurrentLeaf(chat[index], leaf);
  // 编辑改了 delta → 同步重写该楼正文的 <bbs_items>/<bbs_vars> 旁注(否则旁注停留在上次摘要的旧值),
  // 与 applyLeafForFloor 落叶时同口径:物品净变动以「本楼之前状态」为基准算 from→to,变量直接渲染命令。
  rewriteFloorTags(chat, index, delta);
  recomputeDerived();
  scheduleLeafFlush();
  invalidateEditedRecall(); // 摘要正文/时间变了 → 失效旧召回
  scheduleVectorIndex(); // 正文变了 → docHash 变,防抖重 embed
  return true;
}

/**
 * 用叶子当前 delta 重写该楼正文的 <bbs_items>/<bbs_vars> 旁注(供楼内编辑后同步正文)。
 * 基准物品状态 = 本楼之前(deriveMemory 到 index,不含本楼),与摘要落叶时一致。
 */
function rewriteFloorTags(chat: STMessage[], index: number, delta: StoredDelta): void {
  if (apiSettings.summaryOnlyMode) return;

  const leaf = getLeaf(chat[index]);
  const time = optText(leaf?.timeEnd) || optText(leaf?.timeStart) || '';
  const priorItems = deriveMemory(chat, index).items;
  let mes = writeItemLogTag(chat[index].mes, fmtItemLogInline(itemChangesOf(delta, priorItems, time)));
  mes = writeVarLogTag(mes, fmtVarOpsInline(delta.varOps));
  setMessageText(chat[index], mes);
}

/**
 * 编辑一条计划/悬念:改 content / createdTime / targetTime。
 * 按稳定 id 找到产生它的新增条目(模型结果、迁移状态或手动修改里的都可以)。
 *  - createdTime 属于最初设立事件:改在产生它的条目上。
 *  - 未了结的计划改内容或期限:作为手动修改(plans.update)单独保存在最新一条叶子上,排在模型结果之后,
 *    重新摘要或重抽来源楼层后仍然生效;期限填空字符串表示撤销旧期限。
 *  - 已了结的条目:沿用原做法,改在「最后生效的那次调整」上,不改源头后又被后面的调整覆盖。
 * 改完重算派生 + 落盘。
 */
export function editPlan(
  planIdStr: string,
  patch: { content?: string; createdTime?: string; targetTime?: string },
): boolean {
  assertMemoryWritable();
  const chat = getContext()?.chat;
  if (!chat) return false;
  const src = findAddEntry(chat, 'plans', planIdStr, chat.length, true);
  if (!src) return false;
  const add = src.entry;

  if (typeof patch.content === 'string' && !patch.content.trim()) return false;
  if (patch.createdTime !== undefined) {
    add.createdTime = patch.createdTime.trim() || undefined;
    writeCurrentLeaf(chat[src.index], src.leaf);
  }
  const plan = deriveMemory(chat).plans.find(p => p.id === planIdStr);
  const content = typeof patch.content === 'string' ? patch.content.trim() : undefined;
  const targetTime = patch.targetTime !== undefined ? patch.targetTime.trim() : undefined;
  const changed = (content !== undefined && content !== plan?.content) || (targetTime !== undefined && targetTime !== (plan?.targetTime ?? ''));
  if (plan?.status === 'open' && changed) {
    const update: PlanUpdate = { id: planIdStr, content: content ?? plan.content };
    if (targetTime !== undefined) update.targetTime = targetTime;
    if (appendOpToLatestLeaf({ plans: { update: [update] } })) return true;
  }
  if (changed) {
    // 已了结的条目:按重放顺序(楼层先后;同一楼 delta → migratedDelta → manualOps)找设立之后、了结之前最后生效的调整。
    let current: typeof add | PlanUpdate = add;
    let currentIndex = src.index;
    const mem = replayChat(chat, src.index);
    let started = false;
    for (let i = src.index; i < chat.length; i++) {
      if (!leafReplayed(chat[i])) continue;
      const lf = getLeaf(chat[i])!;
      const info: ReplayLeafInfo = { id: lf.id, createdAt: lf.createdAt, time: leafStoryTime(lf), seed: lf.seed, floor: i };
      const parts: Array<[LeafPart, StoredDelta | undefined, number]> = [['delta', lf.delta, 0], ['migratedDelta', lf.migratedDelta, MIGRATED_ADD_BASE], ['manualOps', lf.manualOps, MANUAL_ADD_BASE]];
      for (const [part, d, idBase] of parts) {
        if (!d) continue;
        if (started) {
          const updates = d.plans?.update?.filter(u => u.id === planIdStr);
          if (updates?.length && mem.plans.find(p => p.id === planIdStr)?.status === 'open') {
            current = updates[updates.length - 1];
            currentIndex = i;
          }
        }
        applyStoredDeltaTo(mem, d, { ...info, seed: part === 'delta' ? lf.seed : false, idBase, explicitIds: part === 'manualOps' });
        if (i === src.index && part === src.part) started = true;
      }
    }
    if (content !== undefined) current.content = content;
    // update 中的空字符串是清除期限，不能删键使旧期限复活。
    if (targetTime !== undefined) current.targetTime = current === add ? targetTime || undefined : targetTime;
    writeCurrentLeaf(chat[src.index], src.leaf);
    if (currentIndex !== src.index) writeCurrentLeaf(chat[currentIndex], getLeaf(chat[currentIndex])!);
  }
  recomputeDerived();
  scheduleLeafFlush();
  return true;
}

/**
 * 编辑一个压缩节点(总结)的正文。总结只压文本、不含结构化数据,
 * 故只改 text 字段即可,无需 recompute。
 */
export function editSummary(id: string, text: string): boolean {
  return editSummaryTexts(new Map([[id, text]]));
}

/** 一次提交明确改动过的总结。先确认所有目标都还在，再更新并保存一次。 */
export function editSummaryTexts(edits: ReadonlyMap<string, string>): boolean {
  assertMemoryWritable();
  if (!edits.size) return true;
  const targets = memory.summaries.filter(s => edits.has(s.id));
  if (targets.length !== edits.size) return false;
  for (const target of targets) target.text = edits.get(target.id)!.trim();
  saveMemory();
  invalidateEditedRecall();
  return true;
}

/* ============ 删除 / 拆封 ============ */

/**
 * 删除一个压缩节点。
 *  - 从所有父节点的 childIds 摘除本 id;
 *  - 数组删除本节点。其子节点因父引用断开,自动变回「散装根」。
 * 注意:删压缩节点不影响结构化数据(只压文本),无需 recompute,但要刷新注入。
 */
export function deleteSummary(id: string): boolean {
  assertMemoryWritable();
  const idx = memory.summaries.findIndex(s => s.id === id);
  if (idx < 0) return false;
  for (const p of memory.summaries) {
    if (p.childIds.includes(id)) p.childIds = p.childIds.filter(c => c !== id);
  }
  memory.summaries.splice(idx, 1);
  saveMemory();
  return true;
}

export interface DeleteSummarySubtreesResult {
  /** 实际删除的逐楼叶子摘要数。 */
  leaves: number;
  /** 实际删除的总结节点数(含因子节点消失而一并失效的祖先)。 */
  summaries: number;
  /** 被删除的导入历史数;大于 0 时调用方需同步正文隐藏状态。 */
  imported: number;
}

/**
 * 批量删除若干森林子树。
 *
 * 摘要页的多选只展示「代表一段历史的根节点」；若根是总结，仅删根本身会把下层摘要
 * 重新展开，无法实现「全选 → 一次清空」。因此批量删除把每个选中节点及其全部后代
 * 视作一个删除范围：压缩节点从 metadata 移除，叶子从对应消息 extra 移除。
 *
 * 与 deleteLeafAt 一样，删叶子后会按剩余叶子重算结构化状态、清理失效祖先并防抖落盘。
 */
export function deleteSummarySubtrees(rootIds: string[]): DeleteSummarySubtreesResult {
  assertMemoryWritable();
  const roots = new Set(rootIds.filter(Boolean));
  if (!roots.size) return { leaves: 0, summaries: 0, imported: 0 };

  const summariesById = new Map(memory.summaries.map(summary => [summary.id, summary]));
  const summaryIds = new Set<string>();
  const leafIds = new Set<string>();
  const visited = new Set<string>();
  let imported = 0;

  const collect = (id: string): void => {
    if (visited.has(id)) return;
    visited.add(id);
    const summary = summariesById.get(id);
    if (!summary) {
      leafIds.add(id);
      return;
    }
    summaryIds.add(id);
    if (summary.imported) {
      imported++;
      return;
    }
    for (const childId of summary.childIds) collect(childId);
  };
  for (const id of roots) collect(id);

  const chat = getContext()?.chat;
  let leaves = 0;
  if (chat && leafIds.size) {
    for (const message of chat) {
      const leaf = getLeaf(message);
      if (!leaf || !leafIds.has(leaf.id)) continue;
      writeCurrentLeaf(message, undefined);
      leaves++;
    }
  }

  const summariesBefore = memory.summaries.length;
  if (summaryIds.size) {
    memory.summaries = memory.summaries.filter(summary => !summaryIds.has(summary.id));
  }
  if (leaves > 0) recomputeDerived();
  // 选中的节点通常是根；这里仍清理潜在失效祖先，兼容视图因坏链降级后选到子节点的情况。
  pruneBrokenComps();
  const summaries = summariesBefore - memory.summaries.length;

  if (summaries > 0) saveMemory();
  if (leaves > 0) scheduleLeafFlush();
  if (leaves > 0) invalidateEditedRecall(); // 叶子被删 → 失效召回缓存
  if (leaves > 0) scheduleVectorIndex();
  return { leaves, summaries, imported };
}

/** 由近到远列出直接及间接收纳了该节点的总结。按 id 去重，旧数据有环也能退出。 */
export function summaryAncestors(childId: string): MemSummary[] {
  if (!childId) return [];
  const parents = new Map<string, MemSummary[]>();
  for (const summary of memory.summaries) {
    for (const child of summary.childIds ?? []) {
      const group = parents.get(child) ?? [];
      group.push(summary);
      parents.set(child, group);
    }
  }
  const seen = new Set([childId]);
  const result: MemSummary[] = [];
  for (const id of seen) {
    for (const parent of parents.get(id) ?? []) {
      if (seen.has(parent.id)) continue;
      seen.add(parent.id);
      result.push(parent);
    }
  }
  return result;
}

/**
 * 删除递归包含某个子节点的全部祖先压缩节点。
 *
 * 叶子重新生成时会保留原 id,因此 pruneBrokenComps 无法识别上层总结文本已经过时。
 * 这里从 childId 向上找父节点并移除整条祖先链;未被任何总结收纳的叶子不会造成改动。
 */
export function invalidateSummaryAncestors(childId: string): number {
  assertMemoryWritable();
  if (!childId) return 0;
  const affected = new Set([childId, ...summaryAncestors(childId).map(s => s.id)]);
  const before = memory.summaries.length;
  memory.summaries = memory.summaries.filter(summary => !affected.has(summary.id));
  const removed = before - memory.summaries.length;
  if (removed > 0) saveMemory();
  return removed;
}

/**
 * 祖先链整删:某叶子 id 不再有效(被删/陈旧/换新 id)时,凡是(递归)包含它的压缩节点全删。
 * 判定:一个压缩节点「完好」⟺ 它的每个 child 要么是现存有效叶子 id、要么是完好的压缩节点;
 * 否则「损坏」,删除。memoized DFS。删除后 saveMemory(若有变化)。
 *
 * ⚠️ 这里用 leafIntact 而非 leafValid:叶子「存活」只看物理存在(id+delta),**不看页码归属**。
 * 翻页到没摘过的 swipe 时,被压缩进 L1 的叶子虽对当前页 leafValid=false,但它仍物理存在于
 * 自己那一页的 extra 里(翻回去就显示)——绝不能因「当前不在这页」就删掉它所属的压缩链。
 * TT 酒馆没载入的回复分页(见 coldPages.ts)同理:读出来的照样算存在;还有没读的、又有要删的总结时,
 * 这次先不删,读入后由引擎补做(见 store.ts 的 scheduleColdPageLoad)。
 */
export function pruneBrokenComps(): boolean {
  if (memoryWriteIssue()) return false;
  const chat = getContext()?.chat ?? null;
  const liveLeafIds = new Set<string>();
  const cold = chat ? coldPageInfo(chat) : null;
  if (chat) {
    for (const m of chat) {
      if (leafIntact(m)) liveLeafIds.add(getLeaf(m)!.id);
      const pages = (m as unknown as Record<string, unknown>).swipe_info;
      if (Array.isArray(pages)) for (const page of pages) {
        if (!isRecord(page) || !isRecord(page.extra)) continue;
        const leaf = page.extra.bbs_leaf;
        if (isRecord(leaf) && typeof leaf.id === 'string' && isRecord(leaf.delta)) liveLeafIds.add(leaf.id);
      }
    }
    for (const id of cold!.intact) liveLeafIds.add(id);
  }
  const byId = new Map(memory.summaries.map(s => [s.id, s]));
  const verdict = new Map<string, boolean>(); // id -> intact

  const isIntact = (id: string, stack: Set<string>): boolean => {
    if (verdict.has(id)) return verdict.get(id)!;
    const comp = byId.get(id);
    if (!comp) return liveLeafIds.has(id); // 不是压缩节点:看是不是现存有效叶子
    if (comp.imported) return true; // 导入历史是无 child 的原子节点,楼层范围直接代表其完整性
    if (stack.has(id)) return false; // 防环
    stack.add(id);
    let ok = comp.childIds.length > 0;
    for (const c of comp.childIds) {
      if (!isIntact(c, stack)) {
        ok = false;
        break;
      }
    }
    stack.delete(id);
    verdict.set(id, ok);
    return ok;
  };

  const before = memory.summaries.length;
  const kept = memory.summaries.filter(s => isIntact(s.id, new Set()));
  if (kept.length !== before && cold?.unchecked) {
    scheduleColdPageLoad();
    return false;
  }
  memory.summaries = kept;
  const changed = kept.length !== before;
  if (changed) saveMemory();
  return changed;
}

/** 测试辅助:重置 id 序列 */
export function __resetIdSeq(): void {
  idSeq = 0;
}
