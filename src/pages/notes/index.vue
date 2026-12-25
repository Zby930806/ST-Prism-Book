<script setup lang="ts">
import { computed, nextTick, reactive, ref, watch } from 'vue';
import ConfirmDialog from '@/components/ConfirmDialog.vue';
import CustomRequestFields from '@/components/CustomRequestFields.vue';
import EmptyState from '@/components/EmptyState.vue';
import Icon from '@/components/Icon.vue';
import InfoTip from '@/components/InfoTip.vue';
import PageHeader from '@/components/PageHeader.vue';
import { notesSettings, saveNotesSettings, settingsIssue, NOTES_MEMORY_CHARS_BOUNDS } from '@/notes/settings';
import { notesRun, generateNotes, cancelNotes, confirmedInjectionPlan, NOTES_INJECTION_LIMIT } from '@/notes/service';
import {
  notesState, recordIsCurrent, confirmQuestion, rejectQuestion,
  setDecisionStatus, importLegacyNotes, deleteNote, decisionSourceChanged,
} from '@/notes/store';
import type { NoteRecord, NoteDecision } from '@/notes/types';
import { ORIGINAL_NOTES_PROMPT, TIDY_NOTES_PROMPT } from '@/notes/prompt';
import { useNotesModelCatalog } from '@/notes/modelCatalog';
import { customRequestIssue } from '@/api/customRequest';
import { getContext } from '@/st/context';
import { pageFocus, takePageFocus } from '@/state/pageFocus';
import { toast } from '@/st/toast';

const actionError = ref('');
const notice = ref('');
// 提示显示在触发它的那一块旁边：设置在页面底部、确认按钮在札记里，提示不该跑到看不见的顶部。
const feedbackAt = ref('panel');
const importResult = ref<number | null>(null);
const pendingAction = ref(false);
const startingRun = ref(false);
const locked = computed(() => pendingAction.value || startingRun.value || notesRun.busy);

/* —— 删除札记：确认后连同由它确认的安排一起删除 —— */
const deleting = ref(false);
const deleteTarget = ref<NoteRecord | null>(null);
const deleteOpen = computed({
  get: () => !!deleteTarget.value,
  set: (value: boolean) => { if (!value && !deleting.value) deleteTarget.value = null; },
});
const deleteMessage = computed(() => {
  const record = deleteTarget.value;
  if (!record) return '';
  const linked = notesState.decisions.filter(d => d.noteId === record.id);
  const active = linked.filter(isActive).length;
  const tail = linked.length ? `这份札记的 ${linked.length} 条安排会一起删除${active ? `，其中 ${active} 条正在注入正文` : ''}。` : '';
  return `删除第 ${record.floor} 楼的这份札记，删除后无法恢复。${tail}`;
});
function askDeleteRecord(record: NoteRecord) {
  if (locked.value || deleting.value) return;
  deleteTarget.value = record;
}
async function confirmDeleteRecord() {
  const record = deleteTarget.value;
  if (!record || deleting.value) return;
  deleting.value = true;
  try {
    await deleteNote(record.id);
    toast('札记已删除。', 'success');
  } catch (error) {
    toast(error instanceof Error ? error.message : '札记没有删除，请重试。', 'error');
  } finally {
    deleting.value = false;
    deleteTarget.value = null;
  }
}
const apiDraft = reactive({ ...notesSettings.channel });
const { models, loading: modelsLoading, message: modelsMessage, error: modelsError, pull: pullModels, cancel: cancelModels } = useNotesModelCatalog(apiDraft);
const modelSearch = ref('');
const matchingModels = computed(() => {
  const query = modelSearch.value.trim().toLowerCase();
  return query ? models.value.filter(model => model.toLowerCase().includes(query)) : models.value;
});
const visibleModels = computed(() => matchingModels.value.slice(0, 200));
watch(() => [apiDraft.url, apiDraft.key], () => { modelSearch.value = ''; });
function chooseModel(event: Event) {
  const value = (event.target as HTMLSelectElement).value;
  if (!value) return;
  apiDraft.model = value;
  apiDirty.value = true;
}
const apiDirty = ref(false);
const apiOpen = ref(false);
const apiPanel = ref<HTMLDetailsElement>();
function openApi() {
  apiOpen.value = true;
  void nextTick(() => apiPanel.value?.scrollIntoView?.({ block: 'start', behavior: 'smooth' }));
}
const recordsSection = ref<HTMLElement>();
/** 还没有确认过安排：展开最新一份札记并滚到那里 */
function openLatest() {
  page.value = 1;
  expandedRecords.add(orderedRecords.value[0].id);
  void nextTick(() => recordsSection.value?.scrollIntoView?.({ block: 'start', behavior: 'smooth' }));
}
// 从设置页「札记与规划 API」卡片跳转过来：展开「独立 API 设置」，滚动到位并把焦点放在标题上。
// 等页面切换时窗口回到顶部之后再滚动，否则会被盖掉。
watch(() => pageFocus.section, async () => {
  if (!takePageFocus('notes-api')) return;
  apiOpen.value = true;
  await nextTick();
  requestAnimationFrame(() => {
    apiPanel.value?.scrollIntoView?.({ block: 'start', behavior: 'auto' });
    apiPanel.value?.querySelector('summary')?.focus({ preventScroll: true });
  });
}, { immediate: true });
const page = ref(1);
const PAGE_SIZE = 5;
const orderedRecords = computed(() => [...notesState.records].sort((a, b) => b.createdAt - a.createdAt));
const pageCount = computed(() => Math.max(1, Math.ceil(orderedRecords.value.length / PAGE_SIZE)));
const visibleRecords = computed(() => orderedRecords.value.slice((page.value - 1) * PAGE_SIZE, page.value * PAGE_SIZE));
const expandedRecords = reactive(new Set<string>());
const recordExpansionScope = ref(0);
let expansionChat: NonNullable<ReturnType<typeof getContext>>['chat'] | undefined;
let expansionChatId: string | undefined;
// revision 同时覆盖切聊和同聊保存；只有聊天身份改变才清空手动展开状态。
watch(() => notesState.revision, () => {
  const context = getContext();
  const chatId = context?.getCurrentChatId();
  if (context?.chat === expansionChat && chatId === expansionChatId) return;
  expansionChat = context?.chat;
  expansionChatId = chatId;
  expandedRecords.clear();
  recordExpansionScope.value++;
}, { immediate: true, flush: 'sync' });
function toggleRecord(recordId: string, event: Event) {
  const details = event.currentTarget as HTMLDetailsElement;
  // 原生 toggle 延迟派发，旧聊天的事件不得写入新聊天的展开状态。
  if (details.dataset.expansionScope !== String(recordExpansionScope.value)) return;
  if (details.open) expandedRecords.add(recordId);
  else expandedRecords.delete(recordId);
}
const decisions = computed(() => [...notesState.decisions]
  .filter(decision => decision.status !== 'rejected')
  .sort((a, b) => b.createdAt - a.createdAt));
const decisionPage = ref(1);
const decisionPageCount = computed(() => Math.max(1, Math.ceil(decisions.value.length / 10)));
const visibleDecisions = computed(() => decisions.value.slice((decisionPage.value - 1) * 10, decisionPage.value * 10));
watch(decisionPageCount, count => { decisionPage.value = Math.min(decisionPage.value, count); });
const edits = reactive<Record<string, string>>({});
const statusLabels: Record<NoteDecision['status'], string> = {
  pending: '待兑现', in_progress: '进行中', completed: '已完成', cancelled: '已取消', rejected: '已搁置',
};
const decisionActions = [
  { status: 'pending', label: '待兑现' },
  { status: 'in_progress', label: '进行中' },
  { status: 'completed', label: '已完成' },
  { status: 'cancelled', label: '已取消' },
] as const;
const injecting = computed(() => notesSettings.enabled && notesSettings.injectConfirmed);
/** 实际注入正文的安排：条数按 buildConfirmedInjection 的结果，填写了记忆注入预算时可能有未注入的。 */
const injectionPlan = computed(() => { void notesState.revision; return confirmedInjectionPlan(); });
const injectBadge = computed(() => injecting.value && injectionPlan.value.injected ? `注入中 · ${injectionPlan.value.injected} 条` : '未注入');
const injectionTip = computed(() => (!notesSettings.enabled
  ? '双子札记没有启用，安排暂不注入正文。'
  : !notesSettings.injectConfirmed
    ? '「注入已确认安排」没有打开（在页面底部的「自动生成与注入」里），安排暂时只是记录。'
    : '待兑现和进行中的安排注入正文，标为已完成或已取消后停止注入。')
  + '\n在聊天里回复「Q1：……」只会让下一份札记读到，确认要在札记里进行。');
/** 依据的札记所在楼已被改写、重抽或删除，但仍是待兑现、进行中（仍在注入）的安排条数。 */
const staleActiveCount = computed(() => { void notesState.revision; return notesState.decisions.filter(d => isActive(d) && decisionSourceChanged(d)).length; });

function questionKey(noteId: string, questionId: string): string {
  return JSON.stringify([noteId, questionId]);
}
function questionDecision(noteId: string, questionId: string) {
  return notesState.decisions.find(decision => decision.noteId === noteId && decision.questionId === questionId);
}
function isCurrent(record: NoteRecord): boolean {
  // revision 变化时重算正文关联；是否失效的规则始终由 store 决定。
  void notesState.revision;
  return recordIsCurrent(record);
}
const isActive = (decision: NoteDecision) => decision.status === 'pending' || decision.status === 'in_progress';
function sourceChanged(decision: NoteDecision): boolean {
  // 已确认的安排与札记来源解绑：依据的正文改动后仍照常注入，这里只用于标出来，由用户决定是否取消。
  void notesState.revision;
  return decisionSourceChanged(decision);
}
function formatDate(timestamp: number): string {
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? '时间未知'
    : date.toLocaleString('zh-CN', { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
}
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error || '操作没有完成，请重试。');
}
function report(where: string) {
  feedbackAt.value = where;
  actionError.value = '';
  notice.value = '';
}

watch(pageCount, count => { page.value = Math.min(page.value, count); });
watch(() => notesSettings.channel, channel => {
  if (!apiDirty.value) Object.assign(apiDraft, channel);
}, { deep: true });
watch(visibleRecords, records => {
  const activeKeys = new Set<string>();
  for (const record of records) {
    for (const question of record.questions) {
      const key = questionKey(record.id, question.id);
      activeKeys.add(key);
      if (!(key in edits)) edits[key] = questionDecision(record.id, question.id)?.text ?? question.proposal;
    }
  }
  for (const key of Object.keys(edits)) if (!activeKeys.has(key)) delete edits[key];
}, { deep: true, immediate: true });

function channelIssue(channel: typeof apiDraft): string {
  if (!channel.url.trim() || !channel.model.trim()) return '还没有填写札记 API';
  try {
    const url = new URL(channel.url.trim());
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return 'API 地址要写完整的 http(s) 地址，不能带账号、? 参数或 #。';
  } catch { return 'API 地址不是有效的网址，要以 http:// 或 https:// 开头。'; }
  if (!Number.isFinite(channel.temperature) || channel.temperature < 0 || channel.temperature > 2) return '温度要在 0–2 之间。';
  if (!Number.isSafeInteger(channel.maxTokens) || channel.maxTokens < 256 || channel.maxTokens > 65535) return '最大输出要是 256–65535 之间的整数。';
  if (!Number.isSafeInteger(channel.timeoutSec) || channel.timeoutSec < 10 || channel.timeoutSec > 600) return '超时要是 10–600 之间的整数（秒）。';
  return customRequestIssue(channel);
}
const configurationIssue = computed(() => channelIssue(notesSettings.channel));
const canGenerate = computed(() => notesSettings.enabled && !configurationIssue.value && !locked.value);
const prefsSummary = computed(() => `自动生成${notesSettings.autoGenerate ? '开' : '关'} · 注入${notesSettings.injectConfirmed ? '开' : '关'} · 聊天中显示${notesSettings.showInChat ? '开' : '关'}`);

function saveApi() {
  report('api');
  const issue = channelIssue(apiDraft);
  if (issue) { actionError.value = issue; return; }
  const previous = { ...notesSettings.channel };
  try {
    Object.assign(notesSettings.channel, apiDraft, { url: apiDraft.url.trim(), model: apiDraft.model.trim() });
    saveNotesSettings();
    if (settingsIssue.value) throw new Error(settingsIssue.value);
    apiDirty.value = false;
    Object.assign(apiDraft, notesSettings.channel);
    notice.value = '札记 API 已保存。';
  } catch (error) {
    Object.assign(notesSettings.channel, previous);
    actionError.value = errorText(error);
  }
}
const flagNotices = {
  enabled: ['双子札记已启用。', '双子札记已关闭。'],
  autoGenerate: ['已打开自动生成。', '已关闭自动生成。'],
  injectConfirmed: ['已确认的安排将注入正文。', '已确认的安排不再注入正文。'],
  showInChat: ['札记卡片将显示在聊天中。', '札记卡片不再显示在聊天中。'],
} as const;
function setFlag(key: keyof typeof flagNotices, value: boolean) {
  const previous = notesSettings[key];
  report(key === 'enabled' ? 'panel' : 'prefs');
  try {
    notesSettings[key] = value;
    saveNotesSettings();
    if (settingsIssue.value) throw new Error(settingsIssue.value);
    notice.value = flagNotices[key][value ? 0 : 1];
  } catch (error) {
    notesSettings[key] = previous;
    actionError.value = errorText(error);
  }
}
function changeFlag(key: keyof typeof flagNotices, event: Event) {
  const input = event.target as HTMLInputElement;
  setFlag(key, input.checked);
  input.checked = notesSettings[key]; // 没存成时退回原来的开关
}
function changeLimit(key: 'recentFloors' | 'memoryChars', event: Event) {
  const input = event.target as HTMLInputElement;
  const value = Number(input.value);
  const previous = notesSettings[key];
  report('prefs');
  const [min, max] = key === 'recentFloors' ? [1, 40] : NOTES_MEMORY_CHARS_BOUNDS;
  // 摘要和状态的字数上限可以填 0，表示不限制
  const unlimited = key === 'memoryChars' && input.value.trim() !== '' && value === 0;
  if (!unlimited && (!input.value.trim() || !Number.isSafeInteger(value) || value < min || value > max)) {
    actionError.value = key === 'recentFloors' ? '参考楼层数要是 1–40 之间的整数。' : `字数上限要填 0（不限制）或 ${min}–${max} 之间的整数。`;
    input.value = String(previous);
    return;
  }
  try {
    notesSettings[key] = value;
    saveNotesSettings();
    if (settingsIssue.value) throw new Error(settingsIssue.value);
    notice.value = '已保存。';
  } catch (error) {
    notesSettings[key] = previous;
    input.value = String(previous);
    actionError.value = errorText(error);
  }
}
async function startGeneration(force = false) {
  if (!canGenerate.value) return;
  startingRun.value = true;
  report('panel');
  try { await generateNotes(force); page.value = 1; }
  catch (error) { actionError.value = errorText(error); }
  finally { startingRun.value = false; }
}
function stopGeneration() {
  report('panel');
  try { cancelNotes(); }
  catch (error) { actionError.value = errorText(error); }
}
async function runAction(where: string, action: () => Promise<void>) {
  if (locked.value) return;
  pendingAction.value = true;
  report(where);
  try { await action(); }
  catch (error) { actionError.value = errorText(error); }
  finally { pendingAction.value = false; }
}
function confirm(record: NoteRecord, questionId: string) {
  return runAction('q:' + questionKey(record.id, questionId), async () => {
    const current = notesState.records.find(item => item.id === record.id);
    if (!current || !isCurrent(current)) throw new Error('这份札记对应的正文已经变了，不能再确认。请为当前正文重新生成札记。');
    if (!current.questions.some(question => question.id === questionId)) throw new Error('这个问题已经不在了，请重新打开这份札记。');
    const text = edits[questionKey(record.id, questionId)]?.trim();
    if (!text || text.length > 4000) throw new Error('采用方案要写 1–4000 字。');
    await confirmQuestion(record.id, questionId, text);
    notice.value = '已确认，加进了下面的「已确认的安排」。';
  });
}
function reject(noteId: string, questionId: string) {
  return runAction('q:' + questionKey(noteId, questionId), async () => {
    await rejectQuestion(noteId, questionId);
    notice.value = '已搁置，不注入正文。';
  });
}
function updateDecision(decision: NoteDecision, status: typeof decisionActions[number]['status']) {
  return runAction('d:' + decision.id, async () => {
    await setDecisionStatus(decision.id, status);
    notice.value = `已标成「${statusLabels[status]}」。`;
  });
}
function importNotes() {
  return runAction('import', async () => {
    importResult.value = null;
    importResult.value = await importLegacyNotes();
    page.value = 1;
  });
}
</script>

<template>
  <div class="notes-page">
    <PageHeader title="双子札记" tip="根据最近的剧情，在故事之外提出问题。确认后的方案作为「安排」，可注入正文；没有确认的方案不会成为剧情。" />

    <section class="notes-panel" aria-label="札记生成">
      <div class="notes-toolbar">
        <label class="notes-switch">
          <input type="checkbox" class="bbs-switch" :checked="notesSettings.enabled" :disabled="locked" aria-label="启用双子札记" @change="changeFlag('enabled', $event)" />
          <span>启用双子札记<InfoTip label="启用双子札记" text="关闭后不生成新札记，已有的札记和安排仍可查看和整理。&#10;使用过原版札记时，请关闭悬浮球里的自动生成，以及预设中要求正文输出 aftertalk 的条目，以免每轮生成两份。" /></span>
        </label>
        <div class="notes-actions">
          <button v-if="notesRun.busy || startingRun" type="button" class="bbs-btn" @click="stopGeneration">取消生成</button>
          <button v-if="orderedRecords.length" type="button" class="bbs-btn" :disabled="!canGenerate" @click="startGeneration(true)"><Icon name="refresh" />重新生成</button>
          <button type="button" class="bbs-btn bbs-btn-primary" :disabled="!canGenerate" @click="startGeneration()"><Icon name="edit" />生成札记</button>
        </div>
      </div>
      <div v-if="notesSettings.enabled && configurationIssue && orderedRecords.length" class="bbs-callout is-warning notes-setup">
        <span>{{ configurationIssue }}</span>
        <button type="button" class="bbs-btn" @click="openApi">填写 API</button>
      </div>
      <p v-if="apiDirty" class="bbs-field-hint">API 设置还没有保存，生成时仍用上次保存的。</p>
    </section>

    <div class="notes-feedback" aria-live="polite" aria-atomic="true">
      <div v-if="notesRun.status && notesRun.errorDetail && !notesRun.error" class="bbs-callout is-warning" role="status">
        <p>{{ notesRun.status }}</p>
        <details><summary>技术细节</summary><p>{{ notesRun.errorDetail }}</p></details>
      </div>
      <p v-else-if="notesRun.status" class="notes-status" role="status">{{ notesRun.status }}</p>
      <p v-else-if="notesRun.busy || startingRun" class="notes-status" role="status">正在生成札记…</p>
      <p v-if="feedbackAt === 'panel' && notice" class="notes-status" role="status">{{ notice }}</p>
    </div>
    <div v-if="(feedbackAt === 'panel' && actionError) || notesRun.error || settingsIssue || notesState.issue" class="bbs-callout is-danger notes-error" role="alert">
      <p v-if="feedbackAt === 'panel' && actionError">{{ actionError }}</p>
      <template v-if="notesRun.error">
        <p>{{ notesRun.error }}</p>
        <details v-if="notesRun.errorDetail"><summary>技术细节</summary><p>{{ notesRun.errorDetail }}</p></details>
      </template>
      <p v-if="settingsIssue">{{ settingsIssue }}</p>
      <p v-if="notesState.issue">{{ notesState.issue }}</p>
    </div>

    <section v-if="notesRun.draft" class="notes-draft" aria-label="生成中的札记草稿" :aria-busy="notesRun.busy">
      <div class="notes-section-head"><h2 class="notes-heading">正在写</h2></div>
      <pre class="notes-text">{{ notesRun.draft }}</pre>
    </section>

    <section ref="recordsSection" class="notes-section" aria-label="最近札记与历史">
      <div class="notes-section-head">
        <h2 class="notes-heading">札记</h2>
        <span v-if="orderedRecords.length" class="notes-count">共 {{ orderedRecords.length }} 份</span>
      </div>
      <EmptyState v-if="!orderedRecords.length" :title="!notesSettings.enabled ? '双子札记没有启用' : configurationIssue || '暂无札记'">
        <button v-if="!notesSettings.enabled" type="button" class="bbs-btn" :disabled="locked" @click="setFlag('enabled', true)">启用双子札记</button>
        <button v-else-if="configurationIssue" type="button" class="bbs-btn" @click="openApi">填写 API</button>
        <button v-else type="button" class="bbs-btn" :disabled="!canGenerate" @click="startGeneration()">生成札记</button>
      </EmptyState>
      <details v-for="(record, index) in visibleRecords" :key="JSON.stringify([recordExpansionScope, record.id])" class="bbs-disclosure notes-record" :class="{ 'is-stale': !isCurrent(record) }" :data-expansion-scope="recordExpansionScope" :open="expandedRecords.has(record.id)" @toggle="toggleRecord(record.id, $event)">
        <summary>
          <span class="notes-record-head">
            <span class="notes-record-title">第 {{ record.floor }} 楼<span v-if="page === 1 && index === 0 && isCurrent(record)" class="notes-tag is-new">最新</span><span v-if="!isCurrent(record)" class="notes-tag is-stale">已失效</span></span>
            <span class="notes-record-meta">{{ formatDate(record.createdAt) }}<template v-if="record.swipe"> · 分支 {{ record.swipe }}</template><template v-if="record.questions.length"> · {{ record.questions.length }} 个问题</template></span>
          </span>
        </summary>
        <p v-if="!isCurrent(record)" class="bbs-callout is-warning notes-stale-note">这份札记已失效，只能查看，不能再确认<InfoTip label="已失效" text="所在楼层的正文改过了（改写、重抽或删除），或者后来又生成了新的一份。已经确认的安排不受影响。" /></p>
        <pre class="notes-text">{{ record.text }}</pre>
        <div v-for="question in record.questions" :key="questionKey(record.id, question.id)" class="notes-question">
          <div class="notes-question-head">
            <span class="notes-question-id">{{ question.label }}</span>
            <p class="notes-question-prompt">{{ question.prompt }}</p>
          </div>
          <label class="notes-field">采用方案
            <textarea v-model="edits[questionKey(record.id, question.id)]" class="bbs-input" rows="3" maxlength="4000" :disabled="locked || !isCurrent(record)" :aria-label="`第 ${record.floor} 楼 ${question.label} 采用方案`" placeholder="想让故事怎么兑现这一条" />
          </label>
          <p v-if="questionDecision(record.id, question.id)" class="bbs-field-hint">现在是「{{ statusLabels[questionDecision(record.id, question.id)!.status] }}」，改了方案要重新确认。</p>
          <div class="notes-actions">
            <button type="button" class="bbs-btn bbs-btn-soft" :disabled="locked || !isCurrent(record) || !edits[questionKey(record.id, question.id)]?.trim()" @click="confirm(record, question.id)">确认安排</button>
            <button type="button" class="bbs-btn" :disabled="locked || !isCurrent(record) || questionDecision(record.id, question.id)?.status === 'rejected'" @click="reject(record.id, question.id)">搁置</button>
          </div>
          <div v-if="feedbackAt === 'q:' + questionKey(record.id, question.id) && (notice || actionError)" class="notes-inline">
            <p v-if="notice" class="notes-status" role="status">{{ notice }}</p>
            <p v-if="actionError" class="bbs-callout is-danger" role="alert">{{ actionError }}</p>
          </div>
        </div>
        <p v-if="!record.questions.length" class="bbs-field-hint">这份札记没有可以确认的问题。</p>
        <div class="notes-record-foot">
          <button type="button" class="bbs-btn bbs-btn-sm bbs-btn-danger" :disabled="locked || deleting" @click="askDeleteRecord(record)"><Icon name="trash" />删除札记</button>
        </div>
      </details>
      <nav v-if="pageCount > 1" class="notes-pagination" aria-label="札记历史分页">
        <button type="button" class="bbs-btn" :disabled="page <= 1" aria-label="上一页札记" @click="page--">上一页</button>
        <span aria-live="polite">{{ page }} / {{ pageCount }}</span>
        <button type="button" class="bbs-btn" :disabled="page >= pageCount" aria-label="下一页札记" @click="page++">下一页</button>
      </nav>
    </section>

    <section v-if="orderedRecords.length || decisions.length" class="notes-section" aria-label="已确认安排清单">
      <div class="notes-section-head">
        <h2 class="notes-heading">已确认的安排<InfoTip label="已确认的安排" :text="injectionTip" /></h2>
        <span class="notes-inject" :class="{ 'is-on': injecting && injectionPlan.injected > 0 }">{{ injectBadge }}</span>
      </div>
      <p v-if="injecting && injectionPlan.omitted" class="bbs-callout is-warning notes-inject-note">有 {{ injectionPlan.omitted }} 条安排超出注入上限（{{ NOTES_INJECTION_LIMIT }} 字），本轮没有注入<InfoTip label="超出注入上限" text="进行中和较新的待兑现安排优先。可以把写完的安排标为已完成，或在「设置 → 注入设置」把「记忆注入预算」改为 0（不限制）。" /></p>
      <p v-if="staleActiveCount" class="bbs-callout is-warning notes-inject-note">有 {{ staleActiveCount }} 条安排依据的正文已被改写、重抽或删除，{{ injecting ? '仍在注入正文' : '仍是待兑现或进行中' }}，请核对。</p>
      <EmptyState v-if="!decisions.length" compact title="还没有确认的安排">
        <button type="button" class="bbs-btn bbs-btn-sm" @click="openLatest">查看最新札记</button>
      </EmptyState>
      <article v-for="decision in visibleDecisions" :key="decision.id" class="notes-decision" :class="`is-${decision.status}`">
        <p class="notes-decision-text">{{ decision.text }}</p>
        <div v-if="sourceChanged(decision) && isActive(decision)" class="bbs-callout is-warning notes-decision-warn">
          <span>依据的正文已改动，{{ injecting ? '仍在注入正文' : '打开「注入已确认安排」后会注入正文' }}</span>
          <button type="button" class="bbs-btn bbs-btn-sm" :disabled="locked" @click="updateDecision(decision, 'cancelled')">取消这条安排</button>
        </div>
        <div class="notes-decision-foot">
          <div class="bbs-segctl notes-segment" role="group" aria-label="安排状态">
            <button v-for="action in decisionActions" :key="action.status" type="button" class="bbs-segctl-opt" :class="{ 'is-on': decision.status === action.status }" :aria-pressed="decision.status === action.status" :disabled="locked || decision.status === action.status" @click="updateDecision(decision, action.status)">{{ action.label }}</button>
          </div>
          <span v-if="sourceChanged(decision) && !isActive(decision)" class="notes-tag is-stale">依据的正文已改动</span>
          <span class="notes-decision-date">{{ formatDate(decision.createdAt) }}</span>
        </div>
        <div v-if="feedbackAt === 'd:' + decision.id && (notice || actionError)" class="notes-inline">
          <p v-if="notice" class="notes-status" role="status">{{ notice }}</p>
          <p v-if="actionError" class="bbs-callout is-danger" role="alert">{{ actionError }}</p>
        </div>
      </article>
      <nav v-if="decisionPageCount > 1" class="notes-pagination" aria-label="安排分页">
        <button type="button" class="bbs-btn" :disabled="decisionPage <= 1" aria-label="上一页安排" @click="decisionPage--">上一页</button>
        <span>{{ decisionPage }} / {{ decisionPageCount }}</span>
        <button type="button" class="bbs-btn" :disabled="decisionPage >= decisionPageCount" aria-label="下一页安排" @click="decisionPage++">下一页</button>
      </nav>
    </section>

    <footer class="notes-footer" aria-label="札记设置">
      <details ref="apiPanel" class="bbs-disclosure" :open="apiOpen" @toggle="apiOpen = ($event.target as HTMLDetailsElement).open">
        <summary><span>独立 API 设置<InfoTip label="独立 API 设置" text="札记只用这里填写的 API（OpenAI 兼容接口），不借用正文或摘要的 API。创作规划和世界书默认也用它。" /></span> <span class="bbs-disclosure-meta">{{ configurationIssue ? (notesSettings.channel.url.trim() && notesSettings.channel.model.trim() ? '设置有误' : '未填写完整') : notesSettings.channel.model }}</span></summary>
        <form class="notes-form" @submit.prevent="saveApi" @input="apiDirty = true">
          <fieldset :disabled="locked">
            <label class="notes-field">API 地址<input v-model="apiDraft.url" class="bbs-input" type="url" required autocomplete="off" spellcheck="false" aria-label="札记独立 API 地址" placeholder="https://your-api.example/v1" /></label>
            <label class="notes-field">API 密钥<input v-model="apiDraft.key" class="bbs-input" type="password" autocomplete="new-password" spellcheck="false" aria-label="札记独立 API 密钥" placeholder="不需要密钥的服务可以留空" /></label>
            <div class="notes-model">
              <div class="notes-model-head">
                <span class="notes-model-label">模型</span>
                <div class="notes-actions">
                  <button type="button" class="bbs-btn" :disabled="modelsLoading || !apiDraft.url.trim()" @click="pullModels"><Icon name="refresh" />{{ modelsLoading ? '拉取中…' : '拉取模型列表' }}</button>
                  <button v-if="modelsLoading" type="button" class="bbs-btn" @click="cancelModels">取消</button>
                </div>
              </div>
              <label v-if="models.length" class="notes-field">搜索<input v-model="modelSearch" class="bbs-input" type="search" autocomplete="off" aria-label="搜索札记模型" placeholder="输入关键词筛选" @input.stop /></label>
              <label class="notes-field">从列表选择
                <select class="bbs-input" :value="visibleModels.includes(apiDraft.model) ? apiDraft.model : ''" :disabled="!visibleModels.length || modelsLoading" aria-label="札记模型下拉选择" @change="chooseModel">
                  <option value="" disabled>{{ models.length ? (matchingModels.length ? '选择一个模型' : '没有匹配的模型，可在下方手动填写') : '请先填写地址，再拉取模型列表' }}</option>
                  <option v-for="model in visibleModels" :key="model" :value="model">{{ model }}</option>
                </select>
              </label>
              <p v-if="matchingModels.length > 200" class="bbs-field-hint">匹配到 {{ matchingModels.length }} 个，只显示前 200 个</p>
              <label class="notes-field">模型名<input v-model="apiDraft.model" class="bbs-input" type="text" required autocomplete="off" spellcheck="false" aria-label="札记独立 API 模型" placeholder="服务商给的模型名" /></label>
              <p v-if="modelsMessage" class="bbs-field-hint" role="status">{{ modelsMessage }}</p>
              <p v-if="modelsError" class="bbs-callout is-warning" role="alert">{{ modelsError }}</p>
            </div>
            <div class="notes-grid">
              <label class="notes-field">温度<input v-model.number="apiDraft.temperature" class="bbs-input" type="number" required min="0" max="2" step="0.1" inputmode="decimal" aria-label="札记独立 API 温度" /></label>
              <label class="notes-field"><span>最大输出（tokens）<InfoTip label="最大输出" text="包含思考过程，默认 8000。札记经常被截断时调大；超过模型上限时服务商会报错。" /></span><input v-model.number="apiDraft.maxTokens" class="bbs-input" type="number" required min="256" max="65535" step="1" inputmode="numeric" aria-label="札记独立 API 最大输出 tokens" /></label>
              <label class="notes-field">超时（秒）<input v-model.number="apiDraft.timeoutSec" class="bbs-input" type="number" required min="10" max="600" step="1" inputmode="numeric" aria-label="札记独立 API 超时秒数" /></label>
            </div>
            <label class="notes-switch-row"><strong>流式输出<InfoTip label="流式输出" text="边写边显示。接口不支持时关闭。" /></strong><input v-model="apiDraft.stream" type="checkbox" class="bbs-switch" aria-label="札记独立 API 流式输出" /></label>
            <CustomRequestFields v-model:headers="apiDraft.customHeaders" v-model:body="apiDraft.customBody" :disabled="locked" />
            <button type="submit" class="bbs-btn bbs-btn-primary notes-save"><Icon name="check" />保存</button>
          </fieldset>
        </form>
        <div v-if="feedbackAt === 'api' && (notice || actionError)" class="notes-inline">
          <p v-if="notice" class="notes-status" role="status">{{ notice }}</p>
          <p v-if="actionError" class="bbs-callout is-danger" role="alert">{{ actionError }}</p>
        </div>
      </details>

      <details class="bbs-disclosure">
        <summary><span>自动生成与注入</span> <span class="bbs-disclosure-meta">{{ prefsSummary }}</span></summary>
        <label class="notes-switch-row">
          <strong>自动生成札记<InfoTip label="自动生成札记" :text="!notesSettings.autoGenerate && (!notesSettings.enabled || configurationIssue) ? '要先启用双子札记并填好 API。' : '每次正文写完后自动写一份。'" /></strong>
          <input type="checkbox" class="bbs-switch" :checked="notesSettings.autoGenerate" :disabled="locked || (!notesSettings.autoGenerate && (!notesSettings.enabled || !!configurationIssue))" aria-label="自动生成札记" @change="changeFlag('autoGenerate', $event)" />
        </label>
        <label class="notes-switch-row">
          <strong>注入已确认安排<InfoTip label="注入已确认安排" :text="!notesSettings.injectConfirmed && !notesSettings.enabled ? '要先启用双子札记。' : '把待兑现、进行中的安排注入正文。'" /></strong>
          <input type="checkbox" class="bbs-switch" :checked="notesSettings.injectConfirmed" :disabled="locked || (!notesSettings.injectConfirmed && !notesSettings.enabled)" aria-label="注入已确认的有效安排" @change="changeFlag('injectConfirmed', $event)" />
        </label>
        <label class="notes-switch-row">
          <strong>在聊天中显示札记<InfoTip label="在聊天中显示札记" text="在最新一条回复和有札记的楼层下方显示札记卡片，可以直接生成、查看和确认。" /></strong>
          <input type="checkbox" class="bbs-switch" :checked="notesSettings.showInChat" :disabled="locked" aria-label="在聊天中显示札记卡片" @change="changeFlag('showInChat', $event)" />
        </label>
        <div class="notes-grid">
          <label class="notes-field"><span>参考最近几层（1–40）<InfoTip label="参考最近几层" text="正文最多读 24000 字，多于 8 层时每层加 3000 字，每层最多 6000 字。放不下的较早楼层由摘要覆盖。" /></span><input :value="notesSettings.recentFloors" class="bbs-input" type="number" min="1" max="40" step="1" inputmode="numeric" :disabled="locked" aria-label="札记参考最近正文楼层数" @change="changeLimit('recentFloors', $event)" /></label>
          <label class="notes-field"><span>摘要和状态的字数上限（0 或 1000–40000）<InfoTip label="摘要和状态的字数上限" text="0 为不限制。限字数时状态最多占 35%，其余给摘要，从新到旧保留；放不下的整条省略。" /></span><input :value="notesSettings.memoryChars" class="bbs-input" type="number" min="0" max="40000" step="1" inputmode="numeric" :disabled="locked" aria-label="札记参考记忆字数上限" @change="changeLimit('memoryChars', $event)" /></label>
        </div>
        <div v-if="feedbackAt === 'prefs' && (notice || actionError)" class="notes-inline">
          <p v-if="notice" class="notes-status" role="status">{{ notice }}</p>
          <p v-if="actionError" class="bbs-callout is-danger" role="alert">{{ actionError }}</p>
        </div>
      </details>

      <details class="bbs-disclosure">
        <summary><span>整理版提示词<InfoTip label="整理版提示词" text="生成札记时用这一版。以原版为底本，合并重复条目、统一问题话题，编号、暂定写法和收尾格式与原版相同。" /></span> <span class="bbs-disclosure-meta">实际使用 · 只读</span></summary>
        <pre class="notes-prompt" aria-label="整理版札记提示词，实际使用，只读">{{ TIDY_NOTES_PROMPT }}</pre>
      </details>

      <details class="bbs-disclosure">
        <summary><span>原版提示词</span> <span class="bbs-disclosure-meta">只读</span></summary>
        <pre class="notes-prompt" aria-label="原始完整札记提示词，只读">{{ ORIGINAL_NOTES_PROMPT }}</pre>
      </details>

      <div class="bbs-disclosure-row">
        <span>正文里的札记<InfoTip label="导入正文里的札记" text="把聊天正文里已有的 aftertalk 读成札记，方便在这里确认。正文不会改动，里面说过的安排也不会自动确认。" /></span>
        <button type="button" class="bbs-btn bbs-btn-sm" :disabled="locked" @click="importNotes"><Icon name="download" />导入札记</button>
      </div>
      <div v-if="feedbackAt === 'import' && (importResult !== null || actionError)" class="notes-inline">
        <p v-if="importResult !== null" class="notes-status" role="status">{{ importResult ? `已导入 ${importResult} 份札记。` : '正文中没有可导入的新 aftertalk。' }}</p>
        <p v-if="actionError" class="bbs-callout is-danger" role="alert">{{ actionError }}</p>
      </div>
    </footer>

    <ConfirmDialog v-model:open="deleteOpen" title="删除札记" confirm-text="删除" tone="danger" confirm-icon="trash" :busy="deleting" busy-text="删除中…" @confirm="confirmDeleteRecord">{{ deleteMessage }}</ConfirmDialog>
  </div>
</template>

<style scoped>
.notes-page { width: 100%; min-width: 0; max-width: 100%; color: var(--bbs-ink); overflow-wrap: anywhere; }
.notes-page :where(section, article, details, div, form, fieldset, label) { min-width: 0; }

/* 生成：开关和按钮放在一块面上 */
.notes-panel { margin: 0 0 18px; padding: 12px 20px; border-radius: var(--bbs-radius-lg); background: var(--bbs-surface); }
.notes-toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px 16px; }
.notes-switch { display: inline-flex; align-items: center; gap: 12px; min-height: 40px; font-size: 14.5px; font-weight: 500; cursor: pointer; }
.notes-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.notes-panel > .bbs-field-hint { margin: 8px 0 4px; }
.notes-setup { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px; margin: 10px 0 6px; }

/* 状态与报错 */
.notes-status { margin: 0 0 14px; font-size: 13.5px; line-height: 1.7; color: var(--bbs-ink-soft); }
.notes-error { margin: 0 0 18px; }
.notes-inline { margin-top: 12px; }
.notes-inline > :last-child { margin-bottom: 0; }

/* 区块 */
.notes-section { margin: 36px 0; }
.notes-section-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 12px; margin: 0 0 10px; }
.notes-heading { margin: 0; font-size: 22px; font-weight: 700; line-height: 1.5; color: var(--bbs-ink); }
.notes-count { font-size: 13px; font-variant-numeric: tabular-nums; color: var(--bbs-ink-muted); }
.notes-draft { margin: 0 0 24px; padding: 16px 20px 20px; border-radius: var(--bbs-radius-lg); background: var(--bbs-surface); }
.notes-draft .notes-text { max-height: 320px; overflow: auto; }

/* 札记：一份一行，展开后像一页信 */
.notes-record { border-top: .5px solid var(--bbs-line); }
.notes-record[open] { padding-bottom: 20px; }
.notes-record > summary { min-height: 68px; }
.notes-record-head { display: flex; flex: 1 1 auto; flex-direction: column; gap: 1px; min-width: 0; }
.notes-record-title { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; font-size: 16px; font-weight: 600; }
.notes-record-meta { font-size: 13px; font-weight: 400; font-variant-numeric: tabular-nums; color: var(--bbs-ink-muted); }
.notes-record.is-stale .notes-record-title { color: var(--bbs-ink-soft); }
.notes-record-foot { display: flex; justify-content: flex-end; margin-top: 14px; }
.notes-tag { display: inline-block; padding: 0 10px; border-radius: var(--bbs-radius-pill); font-size: 12px; font-weight: 500; line-height: 1.9; }
.notes-tag.is-new { background: var(--bbs-accent-soft); color: var(--bbs-accent); }
.notes-tag.is-stale { background: var(--bbs-warning-soft); color: var(--bbs-warning); }
.notes-stale-note { margin: 4px 0 14px; }
.notes-text { max-width: 100%; margin: 0; background: none; font: 400 16px/1.9 var(--bbs-font-reading); color: var(--bbs-ink); white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word; }
.notes-record > .notes-text { padding: 2px 0 6px; }

/* 要拿主意的问题：一题一块面 */
.notes-question { margin: 14px 0 0; padding: 16px 20px 18px; border-radius: var(--bbs-radius-lg); background: var(--bbs-surface); }
.notes-question-head { display: flex; align-items: baseline; gap: 12px; }
.notes-question-id { flex: 0 0 auto; font-size: 14.5px; font-weight: 600; line-height: 1.75; color: var(--bbs-ink); }
.notes-question-prompt { flex: 1 1 auto; min-width: 0; margin: 0; font-size: 14.5px; line-height: 1.75; white-space: pre-wrap; }
.notes-field { display: flex; flex-direction: column; gap: 6px; margin: 14px 0 0; font-size: 13px; color: var(--bbs-ink-soft); }
.notes-page .bbs-input { max-width: 100%; font-size: 14px; }
.notes-page textarea { min-height: 84px; line-height: 1.75; }
.notes-question .notes-field + .bbs-field-hint { margin: 6px 0 0; }
.notes-question .notes-actions { margin-top: 12px; }
.notes-pagination { display: flex; align-items: center; justify-content: center; gap: 14px; margin-top: 18px; font-size: 13px; font-variant-numeric: tabular-nums; color: var(--bbs-ink-muted); }

/* 安排：一条一段，下面是状态和日期 */
.notes-inject { padding: 0 10px; border-radius: var(--bbs-radius-pill); background: var(--bbs-tint); font-size: 12px; line-height: 1.9; color: var(--bbs-ink-soft); }
.notes-inject.is-on { background: var(--bbs-accent-soft); color: var(--bbs-accent); }
.notes-section > .notes-inject-note { margin: 0 0 14px; }
.notes-decision { padding: 18px 0 20px; border-top: .5px solid var(--bbs-line); }
.notes-decision-text { margin: 0 0 12px; font-size: 15px; line-height: 1.8; white-space: pre-wrap; overflow-wrap: anywhere; }
.is-completed .notes-decision-text, .is-cancelled .notes-decision-text { color: var(--bbs-ink-muted); }
.notes-decision-warn { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px; margin: 0 0 12px; }
.notes-decision-warn > span { flex: 1 1 240px; min-width: 0; }
.notes-decision-foot { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; }
.notes-decision-date { margin-left: auto; font-size: 13px; font-variant-numeric: tabular-nums; color: var(--bbs-ink-muted); }
/* 选中的那一项同时是停用的（再点没有意义），不压暗 */
.notes-segment .bbs-segctl-opt.is-on:disabled { opacity: 1; cursor: default; }

/* 设置：几行合成一块面 */
.notes-footer { margin-top: 40px; padding: 4px 20px; border-radius: var(--bbs-radius-lg); background: var(--bbs-surface); }
.notes-footer > :is(details, .bbs-disclosure-row) + :is(details, .bbs-disclosure-row) { border-top: .5px solid var(--bbs-line); }
.notes-footer > details > summary, .notes-footer > .bbs-disclosure-row { min-height: 56px; font-size: 15px; }
.notes-footer > details[open] { padding-bottom: 20px; }
.notes-footer > .notes-inline { margin: 0 0 14px; }
/* 右边的现状放不下时省略，名称不折行 */
.notes-footer summary > span:first-child { flex-shrink: 0; }
.notes-footer .bbs-disclosure-meta { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.notes-form fieldset { min-width: 0; margin: 0; padding: 0; border: 0; }
.notes-form .notes-field:first-child { margin-top: 2px; }
.notes-model { margin-top: 14px; padding: 6px 0 16px; border-top: .5px solid var(--bbs-line); border-bottom: .5px solid var(--bbs-line); }
.notes-model-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; margin-top: 8px; }
.notes-model-label { font-size: 14.5px; }
.notes-model select { width: 100%; text-overflow: ellipsis; }
.notes-model .bbs-field-hint, .notes-model .bbs-callout { margin: 8px 0 0; }
.notes-grid { display: grid; grid-template-columns: repeat(auto-fit,minmax(min(100%,150px),1fr)); align-items: end; gap: 0 12px; }
.notes-switch-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; min-height: 52px; padding: 10px 0; cursor: pointer; }
.notes-switch-row + .notes-switch-row { border-top: .5px solid var(--bbs-line); }
.notes-switch-row strong { font-size: 14.5px; font-weight: 400; color: var(--bbs-ink); }
.notes-save { margin-top: 14px; }
.notes-prompt { max-height: 360px; margin: 0; padding: 14px 16px; overflow: auto; border-radius: var(--bbs-radius); background: var(--bbs-tint); white-space: pre-wrap; overflow-wrap: anywhere; font: 12.5px/1.75 var(--bbs-font-mono); color: var(--bbs-ink-soft); }

@media (max-width: 640px) {
  .notes-panel { padding: 12px 16px; }
  .notes-toolbar { flex-direction: column; align-items: stretch; }
  .notes-actions .bbs-btn { flex: 1 1 auto; }
  .notes-section { margin: 30px 0; }
  .notes-question { padding: 14px 16px 16px; }
  .notes-decision-foot > .notes-segment { display: flex; flex: 1 1 100%; }
  .notes-footer { padding: 2px 16px; }
}
</style>
