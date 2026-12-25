<script setup lang="ts">
/**
 * 摘要页：组合各区块——概览（含补摘、全部重新摘要入口）、旧记忆兼容、全部重新摘要未完成提示、未摘要楼层与批量补摘、
 * 当前局势与计划、创作规划、页脚；
 * 本文件负责「摘要与总结」列表：工具行、搜索、多选合并与删除、单条编辑与删除。
 * 页面级状态（只读保护、旧记忆转换、批量补摘、关闭弹窗与切聊天重置）在 pageCtx.ts。
 */
import ConfirmDialog from '@/components/ConfirmDialog.vue';
import EmptyState from '@/components/EmptyState.vue';
import Icon from '@/components/Icon.vue';
import InfoTip from '@/components/InfoTip.vue';
import { apiSettings, normalizeSummaryDelay } from '@/api/settings';
import { deleteLeafAt, deleteSummary, invalidateSummaryAncestors } from '@/memory/apply';
import { estimateTokens } from '@/memory/budget';
import { continuityNoteText } from '@/memory/continuity';
import { engineState, resummarizeNow, resummaryHold, syncHiddenNow } from '@/memory/engine';
import { estimateInjectionTokenBreakdown, refreshInjection, type ViewNode } from '@/memory/inject';
import { compatibilityState, derivedMeta, memory, recomputeDerived } from '@/memory/store';
import { summaryDiagnosticFor } from '@/memory/summaryDiagnostic';
import { recallDebug } from '@/memory/vector/debug';
import { buildConfirmedInjection } from '@/notes/service';
import { buildOutlineInjection } from '@/outline/service';
import { getContext } from '@/st/context';
import { toast } from '@/st/toast';
import { openPageSection } from '@/state/pageFocus';
import { computed, nextTick, onUnmounted, provide, ref, watch } from 'vue';
import BatchBackfillDialog from './BatchBackfillDialog.vue';
import CompatibilityNotice from './CompatibilityNotice.vue';
import FailureDiagnostic from './FailureDiagnostic.vue';
import OutlineSection from './OutlineSection.vue';
import PendingFloors from './PendingFloors.vue';
import RebuildDialog from './RebuildDialog.vue';
import RebuildNotice from './RebuildNotice.vue';
import SituationSection from './SituationSection.vue';
import SummaryCard from './SummaryCard.vue';
import SummaryEditDialog from './SummaryEditDialog.vue';
import SummaryFooter from './SummaryFooter.vue';
import SummaryNode from './SummaryNode.vue';
import SummaryOverview from './SummaryOverview.vue';
import SummaryPager from './SummaryPager.vue';
import SummarySelectBar from './SummarySelectBar.vue';
import { SUMMARY_CTX, type SummaryRow } from './ctx';
import { summaryErrorPresentation } from './errorPresentation';
import { floorLabel, levelLabel, rowRelative, rowTime } from './labels';
import { createSummaryPage, SUMMARY_PAGE } from './pageCtx';
import { useSummarySelection } from './selection';
import { arrayPage, createSummaryIndex, SUMMARY_PAGE_SIZE, treePage, walkExpanded } from './view';

const page = createSummaryPage();
provide(SUMMARY_PAGE, page);
const { editingBlocked, allowMemoryEdit, hasLeaf, isTouch, pendingGroups } = page;
const summaryFailure = computed(() => summaryErrorPresentation(engineState.lastError, engineState.lastFailure));
const summaryDiagnostic = computed(() => summaryDiagnosticFor(engineState.lastError));

/* ============ 立即总结 ============
 * 手动触发一次「检测是否达阈值 → 达到就总结(可连锁多层)」。结果用一句临时提示反馈。 */
const resummaryRunning = ref(false);
const resummaryHint = ref('');
let resummaryHintTimer: ReturnType<typeof setTimeout> | null = null;

// 总结节奏:每条 AI 回复都会摘要(与保留窗口无关);逐楼摘要攒够「每次总结数 + 保留摘要数」条时,合并最旧的「每次总结数」条。
// 每轮约 2 楼(用户 + AI),所以首次约在 (每次总结数 + 保留摘要数)×2 楼前后,之后约每 每次总结数×2 楼一次。
// 阈值关闭(<2)时不显示节奏句。
const resummaryFirst = computed(() => (apiSettings.leafBatchThreshold + Math.max(0, apiSettings.leafKeepRecent)) * 2);
const resummaryEvery = computed(() => apiSettings.leafBatchThreshold * 2);
const showCadence = computed(() => apiSettings.leafBatchThreshold >= 2);

// 估算涉及引擎的全量注入选择，仅在用户需要时计算，避免进入/滑动阅读页额外构造全树。
const showInjectionEstimate = ref(false);
// 纯前端估算当前实际注入量。derivedMeta.rev 补上 chat/is_system 这类非 Vue 响应式数据的刷新信号。
// 除摘要与状态外,召回(按上一次召回的内容)、札记安排、创作规划和连续性提醒各走自己的注入,分别列出。
const injectionTokenEstimate = computed(() => {
  void derivedMeta.rev;
  const estimate = estimateInjectionTokenBreakdown();
  const tokens = (text: string) => (text ? estimateTokens(text) : 0);
  const recall = tokens(recallDebug.injectedText);
  const notes = tokens(buildConfirmedInjection());
  const outline = tokens(buildOutlineInjection());
  const continuity = tokens(continuityNoteText());
  return {
    summary: estimate.summary.toLocaleString(),
    other: estimate.other.toLocaleString(),
    recall: recall.toLocaleString(),
    showRecall: apiSettings.vector.enabled || recall > 0,
    notes: notes ? notes.toLocaleString() : '',
    outline: outline ? outline.toLocaleString() : '',
    continuity: continuity ? continuity.toLocaleString() : '',
    total: (estimate.summary + estimate.other + recall + notes + outline + continuity).toLocaleString(),
  };
});

// 总结因截断等原因失败后暂停自动重发:只在当前聊天显示,与上方的失败提示重复时不再显示
const holdShown = computed(() => {
  void derivedMeta.rev; // 切换聊天后重新核对
  return resummaryHold.active
    && resummaryHold.chatId === (getContext()?.getCurrentChatId?.() ?? '')
    && engineState.lastError !== resummaryHold.message;
});

// 「摘要与总结」旁的 ⓘ：什么时候写摘要、什么时候合并，按当前设置写
const listTip = computed(() => {
  const delay = normalizeSummaryDelay(apiSettings.summaryDelayFloors);
  const timing = !apiSettings.autoSummaryEnabled
    ? '自动摘要已关闭，需要手动补摘。'
    : delay
      ? `每条 AI 回复延后 ${delay} 条回复再写摘要。`
      : apiSettings.summarizeOnReplyEnd
        ? '每条 AI 回复结束后写摘要。'
        : '每条 AI 回复的摘要，在发送下一条消息时写。';
  const merge = showCadence.value ? `摘要攒够数量后合并为总结：首次约在第 ${resummaryFirst.value} 楼前后，之后约每 ${resummaryEvery.value} 楼一次。` : '';
  return `${timing}${merge}被隐藏的旧楼层以摘要和总结注入正文。`;
});
const emptyTitle = computed(() => !editingBlocked.value ? '暂无摘要'
  : compatibilityState.mode === 'convert' ? '旧记忆转换后显示摘要' : '旧记忆处于只读保护，没有丢失');

async function doResummarize() {
  if (!allowMemoryEdit()) return;
  if (resummaryRunning.value || engineState.running) return;
  resummaryRunning.value = true;
  resummaryHint.value = '';
  try {
    const made = await resummarizeNow();
    // 有报错优先显示错误(如未指派总结渠道);否则按生成条数给反馈
    if (engineState.lastError) {
      resummaryHint.value = '';
    } else if (made > 0) {
      resummaryHint.value = `已生成 ${made} 条总结`;
    } else {
      // 未达阈值:补一句节奏,告诉用户大概什么时候合并
      const cadence = showCadence.value ? `：首次约在第 ${resummaryFirst.value} 楼前后，之后约每 ${resummaryEvery.value} 楼一次` : '';
      resummaryHint.value = `摘要数量还没有达到合并条件${cadence}。`;
    }
  } finally {
    resummaryRunning.value = false;
    if (resummaryHintTimer) clearTimeout(resummaryHintTimer);
    if (resummaryHint.value) resummaryHintTimer = setTimeout(() => (resummaryHint.value = ''), 4000);
  }
}

/* ============ 摘要列表(下方)============ */
/**
 * 平铺展示行:搜索(全森林命中平铺)与选择(根 + 复选框)两视图用。
 * 默认视图按展开结果平铺分页，由 SummaryNode 渲染单张卡片。
 */
interface DisplayRow extends SummaryRow {
  isChild: boolean; // 搜索命中的深层(已压缩)节点:只读,不给编辑/删除键
}

/**
 * 完整森林视图(byId):所有**有效**叶子(stale=false)+ 全部压缩节点。
 * ⚠️ 必须走 derivedMeta 而非直接扫 chat:chat 非 reactive,UI 要变更须经 derivedMeta。
 * 展开(取 comp 的 childIds)与搜索(遍历全部节点,含已压缩的深层)都从这里取。
 */
const byId = computed<Map<string, ViewNode>>(() => {
  const m = new Map<string, ViewNode>();
  for (const l of derivedMeta.leaves) {
    if (l.stale) continue;
    m.set(l.id, {
      id: l.id, kind: 'leaf', level: 0, text: l.text,
      timeStart: l.timeStart, timeEnd: l.timeEnd, timeLabel: l.timeLabel,
      createdAt: l.createdAt, childIds: [], msgIndex: l.msgIndex, active: l.active,
      ...(l.lite ? { lite: true } : {}),
    });
  }
  for (const s of memory.summaries) {
    m.set(s.id, {
      id: s.id, kind: 'comp', level: s.level, text: s.text,
      timeStart: s.timeStart, timeEnd: s.timeEnd, timeLabel: s.timeLabel,
      createdAt: s.createdAt, childIds: s.childIds ?? [],
      msgIndex: s.imported ? (s.importedFloorEnd ?? -1) : -1,
      active: s.imported === true,
      atomic: s.imported === true,
      floorStart: s.importedFloorStart,
      floorEnd: s.importedFloorEnd,
    });
  }
  return m;
});

// 楼层范围在数据变化时计算一次；搜索、排序、选择复用同一索引。
const summaryIndex = computed(() => createSummaryIndex(byId.value));
function nodeFloors(n: ViewNode, _map: Map<string, ViewNode>): [number, number] {
  return summaryIndex.value.floors(n);
}

/** ViewNode → 展示行核心字段(供卡片渲染) */
function toRow(n: ViewNode, map: Map<string, ViewNode>): SummaryRow {
  const [lo, hi] = nodeFloors(n, map);
  return {
    key: `${n.kind}:${n.id}`,
    id: n.id,
    kind: n.kind,
    level: n.level,
    text: n.text,
    timeStart: n.timeStart,
    timeEnd: n.timeEnd,
    timeLabel: n.timeLabel,
    floorLo: lo,
    floorHi: hi,
    msgIndex: n.kind === 'leaf' ? n.msgIndex : undefined,
    stale: false,
    imported: n.atomic === true,
    lite: n.lite === true,
  };
}

/** 根节点(倒序:楼层越靠后越在上面),供默认视图与选择视图。 */
const rootNodes = computed(() => summaryIndex.value.roots);

/* ---- 视图态:展开 / 搜索 / 选择(三者互斥,均为临时 UI 态,不持久化) ---- */
const expanded = ref<Set<string>>(new Set()); // 已展开的 comp id
const searchQuery = ref('');
// 搜索框默认收起,点工具行放大镜才展开——平时不占版面。收起即清空搜索词。
const searchOpen = ref(false);
const searchInput = ref<HTMLInputElement | null>(null);
const summaryPage = ref(1);
const summaryList = ref<HTMLElement | null>(null);
// 多选：勾选、合并、删除所选（进入多选时收起所有展开，只操作根）
const selection = useSummarySelection({ rootNodes, byId, nodeFloors, allowMemoryEdit, onEnter: () => { expanded.value = new Set(); } });
const { selectMode, selectedIds, enterSelectMode, exitSelectMode, toggleSelect } = selection;
const treeWindow = computed(() => treePage(summaryIndex.value, expanded.value, summaryPage.value));
watch([searchQuery, selectMode], () => { summaryPage.value = 1; });
function changeSummaryPage(page: number, id?: string) {
  summaryPage.value = page;
  // 指定了条目就停在那一条，否则停在列表开头
  void nextTick(() => {
    const target = id && [...(summaryList.value?.nextElementSibling?.children ?? [])].find(el => el.getAttribute('data-node') === id);
    (target || summaryList.value)?.scrollIntoView?.({ block: 'start' });
  });
}
function revealNode(id: string) {
  let position = 0;
  for (const row of walkExpanded(rootNodes.value, summaryIndex.value.children, expanded.value)) {
    if (row.node.id === id) { changeSummaryPage(Math.floor(position / SUMMARY_PAGE_SIZE) + 1, id); return; }
    position++;
  }
}

const searching = computed(() => searchQuery.value.trim().length > 0);

function openSearch() {
  searchOpen.value = true;
  // 非触屏自动聚焦;触屏不聚焦避免立刻弹输入法(与添加计划弹窗同款取舍)
  if (!isTouch) void nextTick(() => searchInput.value?.focus());
}
function closeSearch() {
  searchOpen.value = false;
  searchQuery.value = '';
}
function toggleSearch() {
  if (searchOpen.value) closeSearch();
  else openSearch();
}

function toggleExpand(id: string) {
  const next = new Set(expanded.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  expanded.value = next;
}

/** 搜索索引只随内容重建；关键词变更不再逐行转换时间/递归求范围。 */
const searchIndex = computed(() => [...byId.value.values()].map(node => ({
  node,
  text: (node.text + '\n' + rowTime(toRow(node, byId.value))).toLowerCase(),
})));
const searchNodes = computed(() => {
  if (!searching.value) return [];
  const query = searchQuery.value.trim().toLowerCase();
  const floor = /^#?\d+$/.test(query) ? Number(query.replace(/^#/, '')) : null;
  return searchIndex.value.filter(({ node, text }) => {
    if (text.includes(query)) return true;
    const [lo, hi] = summaryIndex.value.floors(node);
    return floor !== null && lo >= 0 && floor >= lo && floor <= hi;
  }).map(hit => hit.node).sort((a, b) => nodeFloors(b, byId.value)[1] - nodeFloors(a, byId.value)[1]);
});
const rootIds = computed(() => new Set(rootNodes.value.map(n => n.id)));
const flatWindow = computed(() => arrayPage(searching.value ? searchNodes.value : rootNodes.value, summaryPage.value));
const activeWindow = computed(() => searching.value || selectMode.value ? flatWindow.value : treeWindow.value);
watch(() => activeWindow.value.page, page => { summaryPage.value = page; });
/** 仅转换当前页；默认树视图不额外转换全量根列表。 */
const visibleRows = computed<DisplayRow[]>(() => {
  if (!searching.value && !selectMode.value) return [];
  return flatWindow.value.items.map(n => ({ ...toRow(n, byId.value), isChild: !rootIds.value.has(n.id) }));
});

/** 搜索命中文本切片:把 text 按命中词切成 [{t, hit}] 片段,模板用 span 渲染(不走 v-html,防 XSS)。 */
function highlightParts(text: string): Array<{ t: string; hit: boolean }> {
  const q = searchQuery.value.trim();
  if (!q || !searching.value) return [{ t: text, hit: false }];
  const lower = text.toLowerCase();
  const qLower = q.toLowerCase();
  const parts: Array<{ t: string; hit: boolean }> = [];
  let i = 0;
  while (i < text.length) {
    const idx = lower.indexOf(qLower, i);
    if (idx < 0) { parts.push({ t: text.slice(i), hit: false }); break; }
    if (idx > i) parts.push({ t: text.slice(i, idx), hit: false });
    parts.push({ t: text.slice(idx, idx + q.length), hit: true });
    i = idx + q.length;
  }
  return parts.length ? parts : [{ t: text, hit: false }];
}

/* 删除单条摘要/总结:先弹插件确认框(文案与原来的浏览器确认框相同),确认后按当时的数据删除。 */
const pendingDelete = ref<SummaryRow | null>(null);
const deleteRowCopy = computed(() => {
  const r = pendingDelete.value;
  if (!r) return { title: '', text: '' };
  if (r.kind === 'leaf') return { title: '删除摘要', text: '包含它的总结也会删除，物品、计划、时间地点等按剩下的摘要重新计算。原楼层保持隐藏。' };
  if (r.imported) return { title: '删除导入的旧总结', text: '它覆盖的楼层会重新显示，并变回待补摘。世界书不受影响。' };
  return { title: '删除总结', text: '它合并的摘要会重新显示，物品、计划等不受影响。' };
});
function onDelete(r: SummaryRow) {
  if (!allowMemoryEdit()) return;
  pendingDelete.value = r;
}
async function confirmDeleteRow() {
  const r = pendingDelete.value;
  pendingDelete.value = null;
  if (!r || !allowMemoryEdit()) return;
  if (r.kind === 'leaf') {
    // 确认框打开期间楼层可能变动:按摘要 id 找回它现在所在的楼层,找不到就不删。
    const leaf = derivedMeta.leaves.find(l => l.id === r.id && !l.stale);
    if (!leaf) { toast('这条摘要已不存在，未删除。', 'warning'); return; }
    deleteLeafAt(leaf.msgIndex);
  } else {
    if (!memory.summaries.some(s => s.id === r.id)) { toast('这条总结已不存在，未删除。', 'warning'); return; }
    if (r.imported) {
      invalidateSummaryAncestors(r.id);
      recomputeDerived();
      await syncHiddenNow(true);
      return;
    }
    deleteSummary(r.id);
  }
  refreshInjection();
}

/* 编辑单条摘要 / 总结：弹窗在 SummaryEditDialog，卡片的编辑键经 SUMMARY_CTX 调到这里。 */
const editDialog = ref<InstanceType<typeof SummaryEditDialog> | null>(null);
function openEdit(r: SummaryRow) {
  editDialog.value?.open(r);
}

// 注入单张卡片所需的状态、helper 与动作；SummaryNode 不再递归。
provide(SUMMARY_CTX, {
  byId, expanded, selectMode, searching, selectedIds,
  toggleExpand, toggleSelect, openEdit, onDelete, revealNode,
  childCount: n => summaryIndex.value.childCount(n),
  nodeFloors, toRow, levelLabel, floorLabel, rowTime, rowRelative, highlightParts,
});

// 只读保护开启或切换聊天时：关闭本列表的编辑弹窗、确认框和多选。
page.onCloseEditors(() => {
  pendingDelete.value = null;
  selection.closeAll();
});
// 切换聊天：重置展开、搜索、分页等临时视图态，避免上个聊天的残留带过来。
page.onReset(() => {
  resummaryHint.value = '';
  if (resummaryHintTimer) clearTimeout(resummaryHintTimer);
  expanded.value = new Set();
  searchQuery.value = '';
  searchOpen.value = false;
  summaryPage.value = 1;
  showInjectionEstimate.value = false;
  exitSelectMode();
});
onUnmounted(() => {
  if (resummaryHintTimer) clearTimeout(resummaryHintTimer);
});
</script>

<template>
  <section class="bbs-page bbs-summary-page">
    <SummaryOverview />
    <CompatibilityNotice />

    <div v-if="engineState.lastError" class="bbs-callout is-danger bbs-summary-failure" role="alert">
      <strong class="bbs-callout-title">{{ summaryFailure.title }}</strong>
      <span v-if="summaryFailure.help" class="bbs-callout-help">{{ summaryFailure.help }}</span>
      <details v-if="summaryFailure.details || summaryDiagnostic">
        <summary>{{ summaryFailure.detailsLabel || '查看诊断' }}</summary>
        <p v-if="summaryFailure.details">{{ summaryFailure.details }}</p>
        <FailureDiagnostic v-if="summaryDiagnostic" :diagnostic="summaryDiagnostic" />
      </details>
    </div>

    <fieldset class="bbs-memory-editors" :disabled="editingBlocked" aria-label="本聊天记忆编辑">
    <RebuildNotice />
    <PendingFloors />
    <BatchBackfillDialog />
    <RebuildDialog />
    <SituationSection />
    <OutlineSection />

    <!-- ===== 摘要 ===== -->
    <div class="bbs-section-head bbs-reading-head">
      <div class="bbs-summary-heading">
        <h2 class="bbs-title">摘要与总结<InfoTip label="摘要与总结" :text="listTip" /></h2>
        <button class="bbs-estimate-toggle" type="button" :aria-expanded="showInjectionEstimate" @click="showInjectionEstimate = !showInjectionEstimate">{{ showInjectionEstimate ? '收起估算' : '估算注入量' }}</button>
        <div v-if="showInjectionEstimate" class="bbs-token-estimate" title="按字数粗略估算，不请求接口">
          <span>摘要注入 ≈ {{ injectionTokenEstimate.summary }} tokens</span>
          <span>当前状态等 ≈ {{ injectionTokenEstimate.other }} tokens</span>
          <span v-if="injectionTokenEstimate.showRecall">上一次召回 ≈ {{ injectionTokenEstimate.recall }} tokens</span>
          <span v-if="injectionTokenEstimate.notes">札记安排 ≈ {{ injectionTokenEstimate.notes }} tokens</span>
          <span v-if="injectionTokenEstimate.outline">创作规划 ≈ {{ injectionTokenEstimate.outline }} tokens</span>
          <span v-if="injectionTokenEstimate.continuity">连续性提醒 ≈ {{ injectionTokenEstimate.continuity }} tokens</span>
          <span class="bbs-token-total">合计 ≈ {{ injectionTokenEstimate.total }} tokens</span>
        </div>
      </div>
      <div class="bbs-summary-tools" role="group" aria-label="摘要整理工具">
        <button
          v-if="!selectMode"
          class="bbs-btn bbs-btn-sm"
          type="button"
          :class="{ 'is-on': searchOpen }"
          :disabled="!rootNodes.length"
          :aria-expanded="searchOpen"
          :title="searchOpen ? '收起搜索' : '搜索摘要'"
          @click="toggleSearch"
        >
          <Icon name="search" /><span class="bbs-btn-label">搜索</span>
        </button>
        <button
          v-if="!selectMode"
          class="bbs-btn bbs-btn-sm"
          type="button"
          :disabled="!rootNodes.length || searching"
          title="勾选相邻的摘要，合并为一条总结"
          @click="enterSelectMode"
        >
          <Icon name="checklist" /><span class="bbs-btn-label">多选</span>
        </button>
        <button
          v-else
          class="bbs-btn bbs-btn-sm"
          type="button"
          title="退出多选"
          @click="exitSelectMode"
        >
          <Icon name="close" /><span class="bbs-btn-label">退出多选</span>
        </button>
        <button
          v-if="!selectMode"
          class="bbs-btn bbs-btn-sm bbs-btn-primary bbs-resummary-btn"
          type="button"
          :disabled="resummaryRunning || engineState.running || !hasLeaf"
          :title="hasLeaf ? '摘要达到数量时立即合并为总结' : '暂无摘要，无法总结'"
          @click="doResummarize"
        >
          <span v-if="resummaryRunning" class="bbs-spin"></span>
          <Icon v-else name="bolt" />
          <span class="bbs-btn-label">立即总结</span>
        </button>
      </div>
    </div>
    <p v-if="resummaryHint" class="bbs-resummary-hint">{{ resummaryHint }}</p>
    <div v-if="holdShown" class="bbs-callout is-warning bbs-resummary-hold" role="status">
      <strong class="bbs-callout-title">总结已暂停自动重试<InfoTip label="暂停自动重试" text="修改总结所用的渠道、模型、最大输出或提示词之前，不再自动重发同一批摘要，避免重复扣费；修改后照常自动总结。" /></strong>
      <span class="bbs-callout-help">{{ resummaryHold.message }}</span>
      <button class="bbs-btn bbs-btn-sm" type="button" :disabled="resummaryRunning || engineState.running" @click="doResummarize">重试总结</button>
    </div>

    <!-- 搜索框:点工具行放大镜才展开(选择模式下不显示,两态互斥)。搜全森林(含已压缩的深层节点) -->
    <div v-if="!selectMode && searchOpen && rootNodes.length" class="bbs-search">
      <Icon name="search" class="bbs-search-icon" />
      <input
        ref="searchInput"
        v-model="searchQuery"
        class="bbs-input bbs-search-input"
        type="text"
        aria-label="搜索摘要内容、时间或楼层号"
        placeholder="搜索内容、时间或 #楼层号"
        @keydown.esc.stop="closeSearch"
      />
      <button class="bbs-search-clear" type="button" :title="searching ? '清空' : '收起搜索'" :aria-label="searching ? '清空' : '收起搜索'" @click="searching ? (searchQuery = '') : closeSearch()">
        <Icon name="close" />
      </button>
    </div>

    <p v-if="searching" class="bbs-result-note" role="status">找到 {{ searchNodes.length }} 条</p>
    <p v-else-if="rootNodes.length" class="bbs-result-note">共 {{ rootNodes.length }} 条</p>
    <SummaryPager :page="activeWindow.page" :total="activeWindow.total" :size="SUMMARY_PAGE_SIZE" label="摘要" @update:page="changeSummaryPage" />
    <div ref="summaryList" class="bbs-summary-anchor" tabindex="-1"></div>
    <!-- 展开结果平铺后统一分页；整页最多 20 条，无递归组件/折叠 DOM。 -->
    <div v-if="!searching && !selectMode && rootNodes.length" class="bbs-summary-list">
      <SummaryNode
        v-for="(item, i) in treeWindow.items"
        :key="`${item.node.kind}:${item.node.id}`"
        :data-node="item.node.id"
        :item="item"
        :prev="treeWindow.items[i - 1]"
        :next="treeWindow.items[i + 1]"
      />
    </div>

    <!-- 搜索 / 多选:平铺列表(无逐层展开)。搜索命中含已压缩的深层节点 -->
    <div
      v-else-if="visibleRows.length"
      class="bbs-summary-list"
      :class="{ 'is-selecting': selectMode }"
    >
      <!-- 多选:点整条即可勾选,复选框只是样子(label 不包 input,避免双触发);不显示编辑、删除 -->
      <SummaryCard
        v-for="r in visibleRows"
        :key="r.key"
        :row="r"
        :child="r.isChild"
        :plain="selectMode"
        :class="{ 'is-selected': selectMode && selectedIds.has(r.id) }"
        :role="selectMode ? 'checkbox' : undefined"
        :aria-checked="selectMode ? selectedIds.has(r.id) : undefined"
        :tabindex="selectMode ? 0 : undefined"
        @click="selectMode && toggleSelect(r.id)"
        @keydown.enter.prevent="selectMode && toggleSelect(r.id)"
        @keydown.space.prevent="selectMode && toggleSelect(r.id)"
      >
        <template v-if="selectMode" #lead>
          <span class="bbs-summary-check" aria-hidden="true"><input type="checkbox" :checked="selectedIds.has(r.id)" tabindex="-1" @click.stop /></span>
        </template>
        <template #text>
          <template v-for="(seg, i) in highlightParts(r.text)" :key="i"><mark v-if="seg.hit" class="bbs-hit">{{ seg.t }}</mark><template v-else>{{ seg.t }}</template></template>
        </template>
      </SummaryCard>
    </div>
    <!-- 搜索无结果:与「还没有摘要」区分 -->
    <EmptyState v-else-if="searching" title="没有找到匹配的摘要">
      <button class="bbs-btn" type="button" @click="closeSearch">清除搜索</button>
    </EmptyState>
    <EmptyState v-else :title="emptyTitle">
      <template v-if="!editingBlocked">
        <button v-if="pendingGroups.ready.length" class="bbs-btn bbs-btn-primary" type="button" :disabled="engineState.running" @click="page.batch.openBatchConfirm()">补摘 {{ pendingGroups.ready.length }} 层</button>
        <button v-else class="bbs-btn" type="button" @click="openPageSection('settings', 'summary-settings')">摘要设置</button>
      </template>
    </EmptyState>

    <SummaryPager :page="activeWindow.page" :total="activeWindow.total" :size="SUMMARY_PAGE_SIZE" label="摘要" @update:page="changeSummaryPage" />

    <SummarySelectBar :sel="selection" :has-roots="rootNodes.length > 0" />

    <!-- 删除单条摘要/总结的确认 -->
    <ConfirmDialog
      v-if="!editingBlocked"
      :open="!!pendingDelete"
      :title="deleteRowCopy.title"
      confirm-text="删除"
      confirm-icon="trash"
      tone="danger"
      @update:open="v => { if (!v) pendingDelete = null; }"
      @confirm="confirmDeleteRow"
    >
      {{ deleteRowCopy.text }}
    </ConfirmDialog>

    <SummaryEditDialog ref="editDialog" />
    </fieldset>

    <SummaryFooter />
  </section>
</template>

<style scoped>
/* 细线和留白，不套卡片：正文是主角 */
.bbs-summary-page { display: flex; flex-direction: column; min-width: 0; min-height: 100%; color: var(--bbs-ink); overflow-wrap: anywhere; }
.bbs-memory-editors { flex: 1 0 auto; display: grid; grid-template-columns: minmax(0,1fr) minmax(0,1fr); align-content: start; column-gap: 40px; min-width: 0; margin: 0; padding: 0; border: 0; }
/* 子部件多半不止一个根节点，不带本页的 scoped 标记，用 :deep 才选得到 */
.bbs-memory-editors > :deep(*) { grid-column: 1 / -1; min-width: 0; }
/* 「当前局势与计划」「创作规划」两行并排；有一行展开时各占整行 */
.bbs-memory-editors > :deep(.bbs-reader-row) { grid-column: auto; }
.bbs-memory-editors > :deep(.bbs-reader-row[open]), .bbs-memory-editors > :deep(.bbs-reader-row[open] + .bbs-reader-row) { grid-column: 1 / -1; }
.bbs-memory-editors:has(> .bbs-reader-row[open]) > :deep(.bbs-reader-row) { grid-column: 1 / -1; }

.bbs-summary-failure { min-width: 0; margin-bottom: 18px; }

/* —— 摘要与总结：标题、估算、工具 —— */
.bbs-reading-head { flex-wrap: wrap; gap: 12px; margin: 40px 0 4px; }
.bbs-reading-head .bbs-title { display: inline-flex; align-items: center; font-size: 24px; font-weight: 700; }
.bbs-summary-heading { flex: 1; display: flex; flex-wrap: wrap; align-items: center; gap: 4px 14px; min-width: 0; }
.bbs-estimate-toggle { min-height: 34px; padding: 0 2px; border: 0; background: transparent; font-size: 13px; color: var(--bbs-ink-muted); cursor: pointer; }
.bbs-estimate-toggle:hover { color: var(--bbs-accent); }
.bbs-token-estimate { flex-basis: 100%; display: flex; flex-direction: column; gap: 1px; margin: 3px 0 0; font-size: 13px; font-variant-numeric: tabular-nums; color: var(--bbs-ink-muted); }
.bbs-token-total { font-weight: 600; color: var(--bbs-ink-soft); }
.bbs-summary-tools { flex: 0 0 auto; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.bbs-summary-tools .bbs-btn { min-height: var(--bbs-control-h); padding: 6px 16px; font-size: 13.5px; }
/* 正在搜索 */
.bbs-summary-tools .bbs-btn.is-on { background: var(--bbs-accent-soft); color: var(--bbs-accent); }
.bbs-resummary-btn .bbs-spin { width: 12px; height: 12px; }
.bbs-resummary-hint { margin: 10px 0 0; font-size: 13px; color: var(--bbs-ink-soft); }
/* 总结暂停自动重试:沿用共享提示条,按钮另起一行 */
.bbs-resummary-hold { margin-top: 10px; }
.bbs-resummary-hold .bbs-btn { margin-top: 8px; }
.bbs-result-note { margin: 0; font-size: 13px; color: var(--bbs-ink-muted); }

/* —— 搜索框:放大镜内嵌左侧,清空键在右 —— */
.bbs-search { position: relative; display: flex; align-items: center; margin: 12px 0 8px; }
.bbs-search-icon { position: absolute; left: 16px; font-size: 15px; color: var(--bbs-ink-muted); pointer-events: none; }
.bbs-search-input { padding: 8px 44px 8px 42px; border-radius: 21px; }
.bbs-search-clear { position: absolute; right: 6px; display: inline-flex; align-items: center; justify-content: center; width: 32px; height: 32px; padding: 0; border: 0; border-radius: 50%; background: transparent; color: var(--bbs-ink-muted); font-size: 13px; cursor: pointer; }
.bbs-search-clear:hover { background: var(--bbs-tint); color: var(--bbs-ink); }
.bbs-hit { padding: 0 1px; border-radius: 3px; background: var(--bbs-accent-soft); color: inherit; }

/* —— 列表 —— 条目的样子见 SummaryCard.vue */
.bbs-summary-anchor:focus { outline: none; }
.bbs-summary-list { margin-top: 8px; }
.bbs-summary-list > :deep(:first-child) { border-top-color: transparent; }

/* 多选：每条是一块圆角的行，选中时点亮 */
.bbs-summary-list.is-selecting { display: grid; gap: 4px; margin: 12px -16px 0; }
.bbs-summary-list.is-selecting > .bbs-summary-card { display: flex; align-items: flex-start; gap: 16px; padding: 18px 16px; border-top: 0; border-radius: var(--bbs-radius); cursor: pointer; }
.bbs-summary-list.is-selecting > .bbs-summary-card::before { content: none; }
.bbs-summary-list.is-selecting > .bbs-summary-card:hover { background: var(--bbs-tint); }
.bbs-summary-list.is-selecting > .bbs-summary-card.is-selected { background: var(--bbs-accent-soft); }
.bbs-summary-list.is-selecting > .bbs-summary-card:focus-visible { outline: 2px solid var(--bbs-accent); outline-offset: -2px; }
/* 不抢点击:整条已负责勾选,复选框仅视觉状态 */
.bbs-summary-check { flex: 0 0 auto; display: inline-flex; padding-top: 7px; pointer-events: none; }
.bbs-summary-check input { width: 18px; height: 18px; margin: 0; }

@media (max-width: 640px) {
  .bbs-memory-editors { grid-template-columns: minmax(0,1fr); }
  .bbs-reading-head { margin-top: 34px; }
  .bbs-summary-heading { flex-basis: 100%; justify-content: space-between; }
  .bbs-summary-tools { flex: 1 1 100%; }
  .bbs-summary-tools .bbs-btn { flex: 1 1 0; padding: 6px 4px; font-size: 14px; }
  .bbs-summary-list.is-selecting { margin: 8px -10px 0; }
  .bbs-summary-list.is-selecting > .bbs-summary-card { gap: 12px; padding: 14px 10px; }
}
</style>
