import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiSettings } from '@/api/settings';
import * as context from '@/st/context';
import type { STContext, STMessage } from '@/st/context';
import { classifyNpcPresence, findCurrentSceneId, normScenePath, sceneId, scenePresence, sceneRelation, staleLastSeenRelation, type ScenePresence } from './apply';
import { buildStateInjectionText, buildTravelDraft, fmtNpcContextBlocks, fmtSecretContext, knowledgeTargets } from './inject';
import { memory } from './store';
import { createEmptyMemory, type MemNpc, type MemScene, type NpcPresence } from './types';

// 在场判断改成「场景树只整理一次」以后,结果必须与原来逐个角色各扫一遍全部地点的写法完全相同,发给正文模型的文字逐字不变。
// 下面 ref 开头的几个函数是 1.4.19 的写法,原样留作对照;拼注入文字时可以切换成它们来算,和现在的写法比较全文。
const mode = vi.hoisted(() => ({ reference: null as null | ((scenes: any, here: any, locationPath?: any) => any) }));
vi.mock('./apply', async importOriginal => {
  const real = await importOriginal<typeof import('./apply')>();
  return {
    ...real,
    scenePresence: (...args: Parameters<typeof real.scenePresence>): ScenePresence => (mode.reference ? mode.reference(...args) : real.scenePresence(...args)),
  };
});

function refSceneNameReachable(a: string | undefined, b: string): boolean {
  const x = (a ?? '').trim();
  const y = b.trim();
  if (!x || !y) return false;
  return x.includes(y) || y.includes(x);
}
function refSameFreeLocation(a: string | undefined, b: string): boolean {
  const x = (a ?? '').trim();
  return !!x && x === b.trim();
}
function refFindCurrentSceneId(scenes: MemScene[], here: string, locationPath?: string[]): string {
  if (locationPath?.length === 0) return '';
  const byId = new Map(scenes.map(s => [s.id, s]));
  const lp = normScenePath(locationPath);
  if (lp.length) {
    for (let depth = lp.length; depth >= 1; depth--) {
      const id = sceneId(lp.slice(0, depth));
      if (byId.has(id)) return id;
    }
  }
  const h = (here ?? '').trim();
  if (!h) return '';
  let best: MemScene | null = null;
  for (const s of scenes) {
    const hit = refSceneNameReachable(s.name, h) || refSceneNameReachable(s.path.join(''), h);
    if (hit && (!best || s.path.length > best.path.length)) best = s;
  }
  return best?.id ?? '';
}
function refClassifyNpcPresence(npc: MemNpc, scenes: MemScene[], here: string, locationPath?: string[]): NpcPresence {
  if (npc.follow === true) return 'present';
  if (npc.locationStale || !npc.location?.trim()) return 'unknown';
  const curId = refFindCurrentSceneId(scenes, here, locationPath);
  const cur = scenes.find(s => s.id === curId) ?? null;
  if (!cur && locationPath?.length === 0) return refSameFreeLocation(npc.location, here) ? 'present' : 'unknown';
  if (!cur) return refSceneNameReachable(npc.location, here) ? 'present' : 'absent';
  const npcSceneId = refFindCurrentSceneId(scenes, npc.location ?? '');
  const n = scenes.find(s => s.id === npcSceneId) ?? null;
  if (!n) return refSceneNameReachable(npc.location, here) ? 'present' : 'absent';
  const rel = sceneRelation(cur.path, n.path);
  return rel === 'same' ? 'present' : rel === 'near' ? 'nearby' : 'absent';
}
function refStaleLastSeenRelation(npc: MemNpc, scenes: MemScene[], here: string, locationPath?: string[]): 'same' | 'near' | null {
  if (npc.follow === true || !npc.locationStale) return null;
  const place = npc.location?.trim();
  if (!place) return null;
  const p = refClassifyNpcPresence({ ...npc, location: place, locationStale: false }, scenes, here, locationPath);
  return p === 'present' ? 'same' : p === 'nearby' ? 'near' : null;
}
const refPresence = (scenes: MemScene[], here: string, locationPath?: string[]): ScenePresence => ({
  classify: npc => refClassifyNpcPresence(npc, scenes, here, locationPath),
  lastSeen: npc => refStaleLastSeenRelation(npc, scenes, here, locationPath),
});

/* ---------- 按固定种子随机造场景树、主角位置和角色 ---------- */
function random(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  return { next, int, pick: <T>(list: readonly T[]): T => list[int(list.length)], chance: (p: number) => next() < p };
}
type Rand = ReturnType<typeof random>;
// 名字互相包含、在不同分支重复出现、带大小写和首尾空白:模糊匹配和「取最深、一样深取靠前」都用得上
const NAMES = ['雾港', '灯塔', '灯塔酒馆', '酒馆', '酒馆二楼', '二楼', '北岸码头', '码头', '仓库', '旧仓库', '后院', '客栈', '归雁客栈',
  '城西', '城西区', '王都', '远洲', '驿站', '集市', '钟楼', 'Tavern', 'tavern cellar', '东门'];
function makeScenes(r: Rand, count: number): MemScene[] {
  const scenes: MemScene[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < count; i++) {
    const parent = scenes.length && r.chance(0.75) ? r.pick(scenes) : null;
    if (parent && parent.path.length >= 4) continue;
    const name = r.pick(NAMES);
    const path = [...(parent?.path ?? []), r.chance(0.1) ? ` ${name} ` : name];
    const id = sceneId(path);
    // 派生出来的场景 id 不会重复;这里偶尔放进一个重复的,核对两种写法都取靠前的那个
    if (seen.has(id) && !r.chance(0.05)) continue;
    seen.add(id);
    scenes.push({ id, name: path[path.length - 1], path, parentId: parent ? parent.id : '', desc: r.chance(0.5) ? `${name}的样子` : undefined, createdAt: i + 1, updatedAt: i + 1 });
  }
  return scenes;
}
function placeText(r: Rand, scenes: MemScene[]): string {
  const s = scenes.length ? r.pick(scenes) : null;
  const kind = r.int(10);
  if (!s || kind === 0) return r.pick(['', ' ', '不存在的地方', '山道上', '海上']);
  if (kind === 1) return ` ${s.name} `;
  if (kind === 2) return s.path.join('');
  if (kind === 3) return s.path.join('·');
  if (kind === 4) return `在${s.name}门口`;
  if (kind === 5) return r.pick(NAMES);
  if (kind === 6) return s.name + r.pick(scenes).name;
  if (kind === 7) return s.name.slice(0, Math.max(1, s.name.length - 1));
  return s.name;
}
function placePath(r: Rand, scenes: MemScene[]): string[] | undefined {
  const s = scenes.length ? r.pick(scenes) : null;
  const kind = r.int(9);
  if (!s || kind === 0) return undefined;
  if (kind === 1) return [];
  if (kind === 2) return [...s.path, '不存在的房间'];
  if (kind === 3) return ['不存在的城', ...s.path];
  if (kind === 4) return s.path.map(seg => ` ${seg.toUpperCase()} `);
  if (kind === 5) return ['', '  '];
  if (kind === 6) return s.path.slice(0, 1);
  return [...s.path];
}
let npcSeq = 0;
function makeNpc(r: Rand, scenes: MemScene[], fields: Partial<MemNpc> = {}): MemNpc {
  const n = ++npcSeq;
  return {
    id: `npc:${n}`, name: r.chance(0.2) ? `守卫${String.fromCharCode(65 + (n % 26))}` : `角色${n}`, createdAt: n, updatedAt: n,
    follow: r.pick([true, false, false, undefined]), locationStale: r.pick([true, true, false, undefined]),
    location: r.chance(0.1) ? undefined : placeText(r, scenes),
    ...fields,
  };
}

describe('在场判断：场景树只整理一次，结果与逐个扫描相同', () => {
  it('随机场景树、主角位置和角色：三个函数各自的结果、共用一份时的结果都与对照相同', () => {
    const r = random(20261124);
    const seenResults = new Set<string>();
    let compared = 0;
    for (let round = 0; round < 400; round++) {
      const scenes = makeScenes(r, 2 + r.int(40));
      const here = placeText(r, scenes);
      const locationPath = placePath(r, scenes);
      const npcs = Array.from({ length: 6 + r.int(14) }, () => makeNpc(r, scenes));
      const shared = scenePresence(scenes, here, locationPath);
      expect(findCurrentSceneId(scenes, here, locationPath)).toBe(refFindCurrentSceneId(scenes, here, locationPath));
      for (const npc of npcs) {
        const presence = refClassifyNpcPresence(npc, scenes, here, locationPath);
        const lastSeen = refStaleLastSeenRelation(npc, scenes, here, locationPath);
        expect(classifyNpcPresence(npc, scenes, here, locationPath)).toBe(presence);
        expect(staleLastSeenRelation(npc, scenes, here, locationPath)).toBe(lastSeen);
        expect(shared.classify(npc)).toBe(presence);
        expect(shared.lastSeen(npc)).toBe(lastSeen);
        expect(findCurrentSceneId(scenes, npc.location ?? '')).toBe(refFindCurrentSceneId(scenes, npc.location ?? ''));
        seenResults.add(`${presence}/${lastSeen}`);
        compared++;
      }
    }
    expect(compared).toBeGreaterThan(4000);
    // 各种结果都出现过,不是只比了一种情况
    for (const kind of ['present/null', 'nearby/null', 'absent/null', 'unknown/null', 'unknown/same', 'unknown/near']) expect([...seenResults]).toContain(kind);
  });

  it('id 重复的场景（派生数据里不会有，手工传入时）与对照一样取靠前的一个', () => {
    const scene = (id: string, path: string[]): MemScene => ({ id, name: path[path.length - 1], path, parentId: '', createdAt: 1, updatedAt: 1 });
    const scenes = [scene('scene:dup', ['雾港', '码头']), scene('scene:dup', ['远洲', '码头']), scene('scene:a', ['雾港', '酒馆']), scene('scene:b', ['远洲', '驿站'])];
    const npcs = [
      { id: 'npc:1', name: '甲', location: '酒馆', follow: false, createdAt: 1, updatedAt: 1 },
      { id: 'npc:2', name: '乙', location: '驿站', follow: false, locationStale: true, createdAt: 2, updatedAt: 2 },
      { id: 'npc:3', name: '丙', location: '码头', follow: false, createdAt: 3, updatedAt: 3 },
    ] as MemNpc[];
    const shared = scenePresence(scenes, '码头');
    expect(findCurrentSceneId(scenes, '码头')).toBe('scene:dup');
    expect(npcs.map(n => [shared.classify(n), shared.lastSeen(n)])).toEqual(npcs.map(n => [refClassifyNpcPresence(n, scenes, '码头'), refStaleLastSeenRelation(n, scenes, '码头')]));
    expect(npcs.map(n => shared.classify(n))).toEqual(['nearby', 'unknown', 'present']);
  });

  it('同一份查询里地点文字相同的角色共用一次解析，先后顺序不影响结果', () => {
    const r = random(7);
    const scenes = makeScenes(r, 30);
    const here = scenes[3].name;
    const npcs = Array.from({ length: 40 }, () => makeNpc(r, scenes, { follow: false }));
    const forward = scenePresence(scenes, here, scenes[3].path);
    const backward = scenePresence(scenes, here, scenes[3].path);
    const a = npcs.map(n => [forward.classify(n), forward.lastSeen(n)]);
    const b = [...npcs].reverse().map(n => [backward.lastSeen(n), backward.classify(n)]).reverse().map(([seen, at]) => [at, seen]);
    expect(a).toEqual(b);
    expect(a).toEqual(npcs.map(n => [refClassifyNpcPresence(n, scenes, here, scenes[3].path), refStaleLastSeenRelation(n, scenes, here, scenes[3].path)]));
  });
});

describe('发给正文模型的状态文字逐字不变', () => {
  const saved = JSON.stringify(apiSettings);
  const ai = (mes: string): STMessage => ({ name: '角色', is_user: false, is_system: false, mes, extra: {} });
  const user = (mes: string): STMessage => ({ name: '沈遥', is_user: true, is_system: false, mes, extra: {} });

  /** 造一份角色和地点都多的状态:主要角色、在场、同区域、最后确认在此处或附近、不在场(有名字和「职业+字母」)、有伤情的都有。 */
  function fillMemory(seed: number, npcCount: number, sceneCount: number): { scenes: MemScene[]; here: MemScene } {
    const r = random(seed);
    Object.assign(memory, createEmptyMemory());
    const scenes = makeScenes(r, sceneCount);
    // 主角所在的一小片固定街区:同一条街上的两间铺子、街本身、所在的城
    const fixed = (path: string[]): MemScene => ({ id: sceneId(path), name: path[path.length - 1], path, parentId: path.length > 1 ? sceneId(path.slice(0, -1)) : '', createdAt: 900 + path.length, updatedAt: 900 });
    const street = [fixed(['青石城']), fixed(['青石城', '柳条街']), fixed(['青石城', '柳条街', '甲字铺']), fixed(['青石城', '柳条街', '乙字铺'])];
    scenes.push(...street);
    const here = street[2];
    const npcs = Array.from({ length: npcCount }, (_, i) => makeNpc(r, scenes, {
      important: i % 17 === 0, gender: r.pick(['男', '女', undefined]), age: r.chance(0.4) ? String(18 + r.int(40)) : undefined, ageTime: '2031/5/1 10:00',
      title: r.chance(0.7) ? `${r.pick(NAMES)}的伙计` : undefined, relation: r.chance(0.5) ? '旧识,对主角客气' : undefined,
      desc: r.chance(0.6) ? '个子不高\n左手有疤' : undefined, personality: r.chance(0.5) ? '寡言' : undefined, outfit: r.chance(0.3) ? '灰色短褂' : undefined,
      condition: i % 9 === 0 ? '右臂划伤' : undefined, conditionTime: '2031/5/6 09:00', conditionFloor: 0,
      lastKnownLocation: r.chance(0.5) ? { place: placeText(r, scenes), time: '2031/5/7 18:00', leafId: 'l' } : undefined,
      lastFloor: r.int(200), formerNames: r.chance(0.1) ? ['旧名'] : undefined,
    }));
    // 保证几种分档各有人:就在这里、随行、同一条街的另一间铺子,以及位置过期但最后确认在此处或附近;
    // 只写了上级地名(街、城)的两个人用来走「按文字匹配、取最深的节点」这条路
    const seenAt = (place: string) => ({ follow: false, locationStale: true, location: place, lastKnownLocation: { place, time: '2031/5/7 21:00', leafId: 'l' } });
    npcs.push(
      makeNpc(r, scenes, { name: '在场的人', follow: false, locationStale: false, location: '甲字铺', desc: '高个' }),
      makeNpc(r, scenes, { name: '随行的人', follow: true, condition: '脚踝扭伤', conditionTime: '2031/5/6 09:00' }),
      makeNpc(r, scenes, { name: '隔壁的人', follow: false, locationStale: false, location: '乙字铺', condition: '咳嗽', conditionTime: '2031/5/6 09:00' }),
      makeNpc(r, scenes, { name: '街上的人', follow: false, locationStale: false, location: '柳条街' }),
      makeNpc(r, scenes, { name: '城里的人', follow: false, locationStale: false, location: '青石城' }),
      makeNpc(r, scenes, { name: '回来还在的人', ...seenAt('甲字铺'), condition: '发烧', conditionTime: '2031/5/6 09:00' }),
      makeNpc(r, scenes, { name: '昨天在隔壁的人', ...seenAt('乙字铺'), desc: '戴草帽' }),
      makeNpc(r, scenes, { name: '昨天在城里的人', ...seenAt('青石城') }),
    );
    memory.scenes.push(...scenes);
    memory.npcs.push(...npcs);
    Object.assign(memory.state, { time: '2031/5/8 20:00', location: here.name, locationPath: [...here.path] });
    Object.assign(memory.protagonist, { identity: '旅行者', condition: '左肩淤青', conditionTime: '2031/5/6 09:00' });
    memory.items.push(
      { id: 'item:地图', name: '地图', qty: 1, carried: true, createdAt: 1, updatedAt: 1 },
      { id: 'item:行李', name: '行李', qty: 2, carried: false, location: scenes[0].name, createdAt: 2, updatedAt: 2 },
    );
    memory.secrets.push(
      { id: 'secret:1', content: '地图是借来的', knownBy: ['沈遥'], unaware: ['在场的人', '随行的人'], status: 'open', createdAt: 1 },
      { id: 'secret:2', content: '船票已经退了', knownBy: ['在场的人'], unaware: ['沈遥', npcs[1].name], status: 'open', createdAt: 2 },
    );
    memory.knowledge.push({ id: 'know:1', subject: '在场的人', text: '认定主角是行商', createdAt: 1 }, { id: 'know:2', subject: npcs[0].name, text: '听说主角会医术', createdAt: 2 });
    return { scenes, here };
  }
  /** 同一份状态下,用对照写法和现在的写法各拼一遍。 */
  function both<T>(build: () => T): { now: T; before: T } {
    mode.reference = null;
    const now = build();
    mode.reference = refPresence;
    try { return { now, before: build() }; } finally { mode.reference = null; }
  }

  beforeEach(() => {
    mode.reference = null;
    Object.assign(apiSettings, JSON.parse(saved));
    apiSettings.summaryOnlyMode = false;
    apiSettings.memoryBudgetTokens = 0;
    Object.assign(apiSettings.injection, { scenes: true, npcs: true, items: true, protagonist: true, npcAffinity: true, injuryReminder: true, secrets: true, knowledge: true, sceneFocus: true, lifeDetails: true, intimacy: true });
    const chat = [ai('开场白。'), user('我们去哪？'), ai('角色3 说先等等。'), user('好。'), ai('天色暗了。')];
    vi.spyOn(context, 'getContext').mockReturnValue({ chat, chatMetadata: {}, name1: '沈遥', name2: '角色', getCurrentChatId: () => 'presence-text' } as unknown as STContext);
  });
  afterEach(() => { mode.reference = null; Object.assign(apiSettings, JSON.parse(saved)); Object.assign(memory, createEmptyMemory()); vi.restoreAllMocks(); });

  it.each([[1, 150, 160], [2, 60, 70], [3, 12, 6], [4, 40, 2]])('样本 %i（角色 %i、地点约 %i）：状态块全文相同', (seed, npcCount, sceneCount) => {
    fillMemory(seed, npcCount, sceneCount);
    const text = both(() => buildStateInjectionText());
    expect(text.now).toBe(text.before);
    // 各种分档都在,比的不是空文字
    for (const part of ['[主要角色]', '在场:\n', '同区域(', '最后确认在此处:', '最后确认在附近:', '[NPC名册·其他已知角色]', '[伤势进展提醒]', '[信息差·保持人物视角]', '地点记忆:']) expect(text.now).toContain(part);
    expect(text.now).toMatch(/在场:\n(?:  - .*\n)*  - 在场的人/);
    expect(text.now).toMatch(/同区域\(.*\n(?:  - .*\n)*  - 隔壁的人/);
    expect(text.now).toMatch(/  - 昨天在隔壁的人.*最后确认在附近:乙字铺/);
    expect(text.now).toMatch(/\[NPC名册·其他已知角色\][^\n]*\n  - /);
  });

  it('主角位置的几种给法（路径准确、没有路径、明确为空、文字对不上）下全文相同', () => {
    const { scenes, here } = fillMemory(5, 80, 90);
    const cases: Array<[string, string[] | undefined]> = [
      [here.name, [...here.path]], [here.name, undefined], [here.name, []], ['山道上', undefined], ['山道上', []],
      [`${here.name}门口`, undefined], [scenes[0].name, [...scenes[0].path, '不存在的房间']], ['', undefined],
    ];
    for (const [location, locationPath] of cases) {
      Object.assign(memory.state, { location, locationPath });
      const text = both(() => buildStateInjectionText());
      expect(text.now, `${location} / ${JSON.stringify(locationPath)}`).toBe(text.before);
    }
  });

  it('主角位置以路径为准：地点文字与别的分支的同名地点相同时，名册不按那个分支分档', () => {
    Object.assign(memory, createEmptyMemory());
    const scene = (path: string[]): MemScene => ({ id: sceneId(path), name: path[path.length - 1], path, parentId: path.length > 1 ? sceneId(path.slice(0, -1)) : '', createdAt: 1, updatedAt: 1 });
    // 两个分支各有一个「码头」;只按文字匹配会落到靠前的雾港码头
    memory.scenes.push(scene(['雾港']), scene(['雾港', '码头']), scene(['雾港', '酒馆']), scene(['远洲']), scene(['远洲', '码头']), scene(['远洲', '驿站']));
    const npc = (name: string, location: string, fields: Partial<MemNpc> = {}): MemNpc => ({ id: `npc:${name}`, name, location, follow: false, locationStale: false, desc: '路人', createdAt: 1, updatedAt: 1, lastFloor: 4, ...fields });
    memory.npcs.push(npc('驿站的人', '远洲驿站'), npc('酒馆的人', '雾港酒馆'), npc('昨天在驿站的人', '远洲驿站', { locationStale: true }), npc('昨天在酒馆的人', '雾港酒馆', { locationStale: true }));
    Object.assign(memory.state, { time: '2031/5/8 20:00', location: '码头', locationPath: ['远洲', '码头'] });
    const text = both(() => buildStateInjectionText());
    expect(text.now).toBe(text.before);
    expect(text.now).toMatch(/同区域\(.*\n(?:  - .*\n)*  - 驿站的人/);
    expect(text.now).not.toMatch(/同区域\(.*\n(?:  - .*\n)*  - 酒馆的人/);
    expect(text.now).toMatch(/  - 昨天在驿站的人.*最后确认在附近:远洲驿站/);
    expect(text.now).not.toMatch(/  - 昨天在酒馆的人.*最后确认在/);
  });

  it('填了注入预算、关掉部分注入项时全文相同', () => {
    fillMemory(6, 120, 100);
    for (const tokens of [0, 6000, 1500]) {
      for (const off of [[], ['knowledge'], ['secrets', 'injuryReminder'], ['npcs'], ['scenes']] as const) {
        apiSettings.memoryBudgetTokens = tokens;
        Object.assign(apiSettings.injection, { scenes: true, npcs: true, secrets: true, knowledge: true, injuryReminder: true });
        for (const key of off) apiSettings.injection[key] = false;
        const text = both(() => buildStateInjectionText());
        expect(text.now, `预算 ${tokens}，关闭 ${off.join('、') || '无'}`).toBe(text.before);
      }
    }
  });

  it('单独调用名册、信息差、了解清单和「前往」草稿时结果相同', () => {
    const { scenes, here } = fillMemory(8, 90, 80);
    const at = (): [string, string[]] => [here.name, [...here.path]];
    const blocks = both(() => fmtNpcContextBlocks(memory.npcs, memory.scenes, ...at(), memory.state.time, { mentionText: '角色3 说先等等。' }));
    expect(blocks.now).toEqual(blocks.before);
    const secrets = both(() => fmtSecretContext(memory.secrets, memory.npcs, memory.scenes, ...at(), null, '沈遥'));
    expect(secrets.now).toBe(secrets.before);
    expect(secrets.now).toContain('不知道');
    const targets = both(() => knowledgeTargets(...at()));
    expect(targets.now).toEqual(targets.before);
    for (const target of [scenes[0], scenes[scenes.length - 1], here]) {
      const draft = both(() => buildTravelDraft(target));
      expect(draft.now).toBe(draft.before);
    }
  });
});
