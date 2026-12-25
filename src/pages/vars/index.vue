<script setup lang="ts">
/**
 * 自定义变量页(MVU 式:一个 JSON 状态树 + 路径命令)。三块:
 *  ① 当前状态:AI 在剧情里用命令建/改出来的 JSON(派生,只读展示;可手动编辑整份 → 作为手动修改单独保存在最新叶子上)。
 *  ② 初始模板与说明:三层(全局/角色/聊天)各一份初始结构 + 给 AI 的说明,合并作为重放起点。
 *  ③ 导入/导出:分享变量结构(模板+说明,不含值)。
 * 值永远每聊天独立(从各聊天叶子的 varOps 重放);改模板不需摘要,改「当前值」需要有摘要(写最新叶子)。
 */
import Icon from '@/components/Icon.vue';
import EmptyState from '@/components/EmptyState.vue';
import InfoTip from '@/components/InfoTip.vue';
import SegmentedControl from '@/components/SegmentedControl.vue';
import PageHeader from '@/components/PageHeader.vue';
import ModalShell from '@/components/ModalShell.vue';
import StatRow from '@/components/StatRow.vue';
import JsonTreeEditor from '@/components/JsonTreeEditor.vue';
import { currentCharKey } from '@/api/settings';
import { mergeTemplates, setVarsRoot } from '@/memory/apply';
import { refreshInjection } from '@/memory/inject';
import { derivedMeta, memory, replaceVarsTemplate } from '@/memory/store';
import type { JsonValue, VarTier } from '@/memory/types';
import { toast } from '@/st/toast';
import { computed, ref, watch } from 'vue';

const hasLeaf = computed(() => derivedMeta.hasLeaf);
// rev 每次重算派生(含切聊天/切角色)自增,借它让「是否有角色」「当前状态」随之刷新
const charAvailable = computed(() => { void derivedMeta.rev; return currentCharKey() !== null; });
const TIER_LABEL: Record<VarTier, string> = { global: '全局', char: '角色', chat: '聊天' };
const TIER_ORDER: VarTier[] = ['global', 'char', 'chat'];
/** 作用范围选项：角色层在群聊或未进入角色时不可选。 */
const tierOptions = computed(() => TIER_ORDER.map(t => ({ value: t, label: TIER_LABEL[t], disabled: t === 'char' && !charAvailable.value })));
const TEMPLATE_TIP = '变量的初始结构和给 AI 的说明，AI 在剧情中增删改。\n「全局」由所有聊天共享，「角色」由当前角色的所有聊天共享，「聊天」只用于当前聊天；三层按「聊天 > 角色 > 全局」合并。修改初始值会影响整条聊天的当前值。';
const MODE_OPTIONS: { value: 'tree' | 'source'; label: string }[] = [
  { value: 'tree', label: '结构' },
  { value: 'source', label: '源码' },
];

/** 解析成 JSON 对象(根须是对象);失败返回 null。 */
function parseObj(text: string): Record<string, JsonValue> | null {
  try {
    const o = JSON.parse(text || '{}');
    return o && typeof o === 'object' && !Array.isArray(o) ? o : null;
  } catch {
    return null;
  }
}

/* ============ 当前状态 ============ */
const stateJson = computed(() => {
  void derivedMeta.rev;
  try {
    return JSON.stringify(memory.vars, null, 2);
  } catch {
    return '{}';
  }
});
const hasState = computed(() => Object.keys(memory.vars).length > 0);

const templateSection = ref<HTMLElement | null>(null);
const editStateOpen = ref(false);
const stateEdit = ref('');
const stateEditErr = ref('');
function openEditState() {
  if (!hasLeaf.value) return;
  stateEdit.value = stateJson.value;
  stateEditErr.value = '';
  editStateOpen.value = true;
}
function saveState() {
  const json = parseObj(stateEdit.value);
  if (!json) { stateEditErr.value = 'JSON 无效或根不是对象 {…}'; return; }
  if (!setVarsRoot(json)) { stateEditErr.value = '保存失败：需先有摘要才能写入。'; return; }
  refreshInjection();
  editStateOpen.value = false;
}

/* ============ 初始模板与说明(三层) ============ */
const defaultEditorTier = (): VarTier => (charAvailable.value ? 'char' : 'chat');
const editorTier = ref<VarTier>(defaultEditorTier());
const editorMode = ref<'tree' | 'source'>('tree'); // 结构编辑器(默认)/ 源码
const editorTree = ref<Record<string, JsonValue>>({}); // 树形模式的工作副本
const editorJson = ref(''); // 源码模式文本
const editorMeaning = ref(''); // 含义:各字段是什么(主/副API都拿)
const editorRule = ref('');    // 变化规则:何时怎么改/可否新建(仅副API)
const jsonError = ref('');

function loadTier(t: VarTier) {
  const tpl = memory.varTemplates[t];
  editorTree.value = JSON.parse(JSON.stringify(tpl.json ?? {}));
  editorJson.value = Object.keys(tpl.json).length ? JSON.stringify(tpl.json, null, 2) : '{\n\n}';
  editorMeaning.value = tpl.meaning;
  editorRule.value = tpl.rule;
  jsonError.value = '';
}
function switchTier(t: VarTier) {
  if (t === 'char' && !charAvailable.value) return;
  editorTier.value = t;
  loadTier(t);
}
loadTier(editorTier.value); // 初始优先载入角色层;群聊/未进入时回退聊天层

// 树形编辑改动 → 同步一份到源码文本(切到源码时不落后)
watch(editorTree, v => { editorJson.value = JSON.stringify(v, null, 2); }, { deep: true });

// 切模式:进树形时用源码文本重解析(接住用户在源码里的编辑);进源码时用树重渲染
function switchMode(m: 'tree' | 'source') {
  if (m === editorMode.value) return;
  if (m === 'tree') {
    const obj = parseObj(editorJson.value);
    if (!obj) { jsonError.value = '源码 JSON 无效，修正后才能切换到结构视图。'; return; }
    editorTree.value = obj;
    jsonError.value = '';
  } else {
    editorJson.value = JSON.stringify(editorTree.value, null, 2);
  }
  editorMode.value = m;
}

/** 取当前编辑中的 json(按模式来源);无效返回 null。 */
function currentEditorJson(): Record<string, JsonValue> | null {
  return editorMode.value === 'tree' ? editorTree.value : parseObj(editorJson.value);
}

function saveTemplate() {
  const t = editorTier.value;
  if (t === 'char' && !charAvailable.value) return;
  const json = currentEditorJson();
  if (!json) { jsonError.value = 'JSON 无效或根不是对象 {…}'; return; }
  jsonError.value = '';
  replaceVarsTemplate(t, { json, meaning: editorMeaning.value, rule: editorRule.value });
  refreshInjection();
  toast(`已保存${TIER_LABEL[t]}模板，当前值已重新计算`, 'success');
}

/* ============ 导入 / 导出(模板+说明,不含值) ============ */
const exportOpen = ref(false);
const importOpen = ref(false);
const importText = ref('');
const importTier = ref<VarTier>('chat');

const exportText = computed(() => {
  const json = mergeTemplates(memory.varTemplates);
  const meaning = TIER_ORDER.map(t => memory.varTemplates[t].meaning.trim()).filter(Boolean).join('\n\n');
  const rule = TIER_ORDER.map(t => memory.varTemplates[t].rule.trim()).filter(Boolean).join('\n\n');
  return JSON.stringify({ app: 'ST-BaiBai-Book', kind: 'vars', version: 3, json, meaning, rule }, null, 2);
});
const hasAnyTemplate = computed(() => {
  void derivedMeta.rev;
  return TIER_ORDER.some(t => Object.keys(memory.varTemplates[t].json).length || memory.varTemplates[t].meaning.trim() || memory.varTemplates[t].rule.trim());
});

function openExport() {
  if (!hasAnyTemplate.value) return;
  exportOpen.value = true;
}
function openImport() {
  importText.value = '';
  importTier.value = 'chat';
  importOpen.value = true;
}
async function copyExport() {
  try {
    await navigator.clipboard.writeText(exportText.value);
    toast('已复制到剪贴板', 'success');
  } catch {
    toast('复制失败，请在文本框中手动选中并复制。', 'error');
  }
}
function downloadExport() {
  const blob = new Blob([exportText.value], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'baibai-vars.json';
  a.click();
  URL.revokeObjectURL(url);
}
function onImportFile(e: Event) {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (!f) return;
  const reader = new FileReader();
  reader.onload = () => { importText.value = String(reader.result ?? ''); };
  reader.readAsText(f);
}
function applyImport() {
  let parsed: unknown;
  try { parsed = JSON.parse(importText.value); } catch { toast('JSON 格式有误，解析失败，请检查。', 'error'); return; }
  // 接受 {json,meaning,rule} 包裹(兼容旧 guide → 并入 rule),或裸对象(当作 json)
  let json: Record<string, JsonValue> = {};
  let meaning = '';
  let rule = '';
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const o = parsed as Record<string, unknown>;
    if (o.json && typeof o.json === 'object' && !Array.isArray(o.json)) {
      json = o.json as Record<string, JsonValue>;
      meaning = typeof o.meaning === 'string' ? o.meaning : '';
      rule = typeof o.rule === 'string' ? o.rule : '';
      if (!meaning && !rule && typeof o.guide === 'string') rule = o.guide; // 兼容旧单一说明
    } else if (!o.kind) {
      json = o as Record<string, JsonValue>; // 裸对象
    }
  }
  if (!Object.keys(json).length && !meaning.trim() && !rule.trim()) { toast('未解析到可导入的结构', 'error'); return; }
  let tier = importTier.value;
  if (tier === 'char' && !charAvailable.value) tier = 'chat';
  const cur = memory.varTemplates[tier];
  const mergedJson = { ...cur.json, ...json }; // 顶层浅合并(同名整体覆盖)
  const mergedMeaning = [cur.meaning.trim(), meaning.trim()].filter(Boolean).join('\n\n');
  const mergedRule = [cur.rule.trim(), rule.trim()].filter(Boolean).join('\n\n');
  replaceVarsTemplate(tier, { json: mergedJson, meaning: mergedMeaning, rule: mergedRule });
  refreshInjection();
  if (editorTier.value === tier) loadTier(tier); // 正在编辑该层则刷新编辑器
  importOpen.value = false;
  toast(`已导入到${TIER_LABEL[tier]}模板`, 'success');
}
</script>

<template>
  <section class="bbs-page bbs-ledger">
    <PageHeader title="变量" tip="AI 在剧情中记录和修改的自定义数据，如好感度、势力。当前值按聊天分别保存。">
      <template #actions>
        <button class="bbs-btn" type="button" :disabled="!hasAnyTemplate" title="导出模板（分享）" @click="openExport"><Icon name="upload" />导出模板</button>
        <button class="bbs-btn" type="button" title="导入模板" @click="openImport"><Icon name="download" />导入模板</button>
      </template>
    </PageHeader>
    <StatRow label="变量概览" :items="[{ value: Object.keys(memory.vars).length, label: '个顶层字段' }]" />

    <!-- 当前状态：读取面板与模板编辑明确分区。 -->
    <section class="bbs-var-state" aria-labelledby="bbs-vars-state-heading">
    <div class="bbs-var-blockhead">
      <div class="bbs-var-section-title"><h2 id="bbs-vars-state-heading" class="bbs-var-sub">当前状态</h2><InfoTip v-if="!hasLeaf" label="当前状态" text="现在是初始模板的值，生成第一条摘要后才能在这里修改。" /></div>
      <button class="bbs-btn bbs-btn-sm" type="button" :disabled="!hasLeaf" :title="hasLeaf ? '手动编辑整份 JSON' : '生成第一条摘要后才能修改当前值'" @click="openEditState">
        <Icon name="edit" />编辑
      </button>
    </div>
    <pre v-if="hasState" class="bbs-json-view" tabindex="0" aria-label="当前变量 JSON 状态">{{ stateJson }}</pre>
    <EmptyState v-else compact title="暂无变量">
      <button class="bbs-btn bbs-btn-sm" type="button" @click="templateSection?.scrollIntoView({ block: 'start' })">填写初始模板</button>
    </EmptyState>
    </section>

    <!-- 初始模板与说明 -->
    <section ref="templateSection" class="bbs-var-template" aria-labelledby="bbs-vars-template-heading">
    <div class="bbs-var-blockhead bbs-var-tmplhead">
      <div class="bbs-var-section-title"><h2 id="bbs-vars-template-heading" class="bbs-var-sub">初始模板</h2><InfoTip label="初始模板" :text="TEMPLATE_TIP" /></div>
    </div>

    <SegmentedControl class="bbs-var-tierpick" :model-value="editorTier" :options="tierOptions" label="选择模板作用范围" block @update:model-value="switchTier" />
    <span v-if="editorTier === 'char' && !charAvailable" class="bbs-modal-hint">没有进入单个角色，暂不能编辑角色层。</span>

    <div class="bbs-modal-field">
      <div class="bbs-jte-fieldhead">
        <span class="bbs-modal-label">初始结构<InfoTip label="初始结构" text="需要追踪的字段和初始值。可以留空，由 AI 在剧情中创建。" /></span>
        <SegmentedControl :model-value="editorMode" :options="MODE_OPTIONS" label="模板编辑模式" @update:model-value="switchMode" />
      </div>
      <div v-if="editorMode === 'tree'" class="bbs-jte-wrap">
        <JsonTreeEditor v-model="editorTree" />
      </div>
      <textarea v-else v-model="editorJson" class="bbs-input bbs-json-edit" aria-label="初始结构 JSON 源码" spellcheck="false" rows="7"></textarea>
      <span v-if="jsonError" class="bbs-json-err">{{ jsonError }}</span>
    </div>
    <div class="bbs-var-guide-grid">
    <label class="bbs-modal-field">
      <span class="bbs-modal-label">含义<InfoTip label="含义" text="各字段是什么。正文 AI 和摘要 AI 都会看到，用来理解当前值。" /></span>
      <textarea
        v-model="editorMeaning"
        aria-label="含义"
        class="bbs-input bbs-modal-textarea"
        rows="5"
        placeholder="如：xxx好感度指的是该角色对{{user}}的好感度，角色好感度的不同，行为表现也会不同。"
      ></textarea>
    </label>
    <label class="bbs-modal-field">
      <span class="bbs-modal-label">变化规则<InfoTip label="变化规则" text="何时修改、能否新建字段。只发给摘要 AI，不进入正文，避免正文复述变量。" /></span>
      <textarea
        v-model="editorRule"
        aria-label="变化规则"
        class="bbs-input bbs-modal-textarea"
        rows="5"
        placeholder="如：角色每次和{{user}}触发事件时，好感度都会变化，但每次浮动不得超过5"
      ></textarea>
    </label>
    </div>
    <div class="bbs-modal-foot bbs-var-savefoot">
      <button
        class="bbs-btn bbs-btn-primary"
        type="button"
        :disabled="editorTier === 'char' && !charAvailable"
        @click="saveTemplate"
      >
        <Icon name="check" />保存{{ TIER_LABEL[editorTier] }}模板
      </button>
    </div>

    </section>

    <!-- 编辑当前值 -->
    <ModalShell :open="editStateOpen" title="编辑当前值" tip="修改单独保存，重新摘要或重抽后仍然保留。" @close="editStateOpen = false">
      <textarea v-model="stateEdit" aria-label="编辑当前变量 JSON" class="bbs-input bbs-json-edit bbs-io-area" spellcheck="false"></textarea>
      <span v-if="stateEditErr" class="bbs-json-err">{{ stateEditErr }}</span>
      <template #footer>
        <button class="bbs-btn" type="button" @click="editStateOpen = false">取消</button>
        <button class="bbs-btn bbs-btn-primary" type="button" @click="saveState">保存</button>
      </template>
    </ModalShell>

    <!-- 导出 -->
    <ModalShell :open="exportOpen" title="导出变量模板" tip="三层合并后的初始结构与说明，不含当前值。" @close="exportOpen = false">
      <textarea class="bbs-input bbs-json-edit bbs-io-area" aria-label="导出的变量模板 JSON" readonly :value="exportText"></textarea>
      <template #footer>
        <button class="bbs-btn" type="button" @click="downloadExport"><Icon name="download" />下载文件</button>
        <button class="bbs-btn bbs-btn-primary" type="button" @click="copyExport"><Icon name="copy" />复制</button>
      </template>
    </ModalShell>

    <!-- 导入 -->
    <ModalShell :open="importOpen" title="导入变量模板" @close="importOpen = false">
      <label class="bbs-modal-field">
        <span class="bbs-modal-label">粘贴模板 JSON</span>
        <textarea v-model="importText" class="bbs-input bbs-json-edit bbs-io-area" spellcheck="false" placeholder="粘贴分享的变量模板 JSON"></textarea>
      </label>
      <label class="bbs-modal-field">
        <span class="bbs-modal-label">或从文件导入</span>
        <input class="bbs-input" type="file" accept="application/json,.json" @change="onImportFile" />
      </label>
      <div class="bbs-modal-field">
        <span class="bbs-modal-label">导入到哪一层<InfoTip label="导入到哪一层" text="合并到这一层的模板：顶层同名字段会被覆盖，说明追加在原有说明之后。" /></span>
        <SegmentedControl v-model="importTier" :options="tierOptions" label="导入到哪一层" block />
      </div>
      <template #footer>
        <button class="bbs-btn" type="button" @click="importOpen = false">取消</button>
        <button class="bbs-btn bbs-btn-primary" type="button" :disabled="!importText.trim()" @click="applyImport">导入</button>
      </template>
    </ModalShell>
  </section>
</template>

<style scoped>
/* 页面外壳（统计行、搜索、筛选、图标按钮、空状态）在 base.css 的 .bbs-ledger 中统一定义。 */

.bbs-var-state, .bbs-var-template { min-width: 0; }
.bbs-var-blockhead { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 14px; }
.bbs-var-section-title { display: flex; align-items: center; min-width: 0; }
.bbs-var-sub { margin: 0; font-size: 22px; font-weight: 700; line-height: 1.5; color: var(--bbs-ink); }
/* 只读的值：一块纸面，按内容撑高，太长时在里面滚 */
.bbs-json-view { width: 100%; min-width: 0; max-height: 50vh; margin: 0; padding: 18px 20px; overflow: auto; border-radius: 16px; background: var(--bbs-surface); color: var(--bbs-ink-soft); font: 13px/1.85 var(--bbs-font-mono); tab-size: 2; white-space: pre-wrap; overflow-wrap: anywhere; }
.bbs-json-view:focus-visible { outline: 2px solid var(--bbs-accent); outline-offset: 3px; }
.bbs-var-template { margin-top: 34px; padding-top: 26px; border-top: .5px solid var(--bbs-line); }
.bbs-modal-hint { display: block; font-size: 13px; line-height: 1.75; color: var(--bbs-ink-muted); overflow-wrap: anywhere; }
.bbs-var-tierpick { margin-bottom: 10px; }
.bbs-var-template > .bbs-modal-field { margin-top: 18px; }
.bbs-jte-fieldhead { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; }
.bbs-jte-wrap { min-width: 0; max-width: 100%; padding: 14px; border-radius: 16px; background: var(--bbs-surface); }
.bbs-json-edit { display: block; min-height: 150px; font: 13px/1.75 var(--bbs-font-mono); white-space: pre-wrap; overflow-wrap: anywhere; }
.bbs-json-err { display: block; padding: 8px 14px; border-radius: var(--bbs-radius-sm); background: var(--bbs-danger-soft); font-size: 13px; line-height: 1.7; color: var(--bbs-danger); overflow-wrap: anywhere; }
.bbs-var-guide-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 18px; margin-top: 18px; }
.bbs-var-guide-grid .bbs-modal-field { min-width: 0; }
.bbs-var-guide-grid .bbs-modal-label { flex: 1; line-height: 1.8; }
.bbs-var-guide-grid textarea { min-height: 140px; }
.bbs-var-savefoot { margin-top: 20px; }
.bbs-var-savefoot .bbs-btn { flex-shrink: 0; }
.bbs-io-area { min-height: 220px; }
/* 只作用于本页的结构编辑器，不改共享组件；窄屏把字段名、类型和值拆成两行。 */
.bbs-jte-wrap :deep(.bbs-jte), .bbs-jte-wrap :deep(.bbs-jte-field) { min-width: 0; }
.bbs-jte-wrap :deep(.bbs-jte-row) { flex-wrap: wrap; }
.bbs-jte-wrap :deep(.bbs-jte-add), .bbs-jte-wrap :deep(.bbs-jte-del) { min-height: 36px; }
@media (max-width: 640px) { .bbs-var-guide-grid { grid-template-columns: minmax(0, 1fr); } }
@media (max-width: 480px) {
  .bbs-json-view { padding: 14px 16px; font-size: 12.5px; }
  .bbs-jte-wrap { padding: 12px; }
  .bbs-jte-wrap :deep(.bbs-jte-row) { display: grid; grid-template-columns: minmax(0, 1fr) 84px 36px; gap: 6px; }
  .bbs-jte-wrap :deep(.bbs-jte-key), .bbs-jte-wrap :deep(.bbs-jte-idx) { grid-column: 1; min-width: 0; width: 100%; }
  .bbs-jte-wrap :deep(.bbs-jte-type) { grid-column: 2; width: 100%; min-width: 0; }
  .bbs-jte-wrap :deep(.bbs-jte-del) { grid-column: 3; grid-row: 1; width: 36px; height: 40px; }
  .bbs-jte-wrap :deep(.bbs-jte-val), .bbs-jte-wrap :deep(.bbs-jte-bool), .bbs-jte-wrap :deep(.bbs-jte-containertag) { grid-column: 1 / -1; grid-row: 2; width: 100%; min-height: 36px; }
  .bbs-jte-wrap :deep(.bbs-jte-nest) { margin-left: 0; padding-left: 8px; }
  .bbs-jte-wrap :deep(.bbs-jte-nest .bbs-jte-nest .bbs-jte-nest) { padding-left: 0; border-left: 0; }
  .bbs-var-savefoot .bbs-btn { width: 100%; }
}
</style>
