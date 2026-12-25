<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, reactive, ref, shallowRef, watch } from 'vue';
import OutlineDiscussion from './OutlineDiscussion.vue';
import BbsSelect from '@/components/BbsSelect.vue';
import CustomRequestFields from '@/components/CustomRequestFields.vue';
import EmptyState from '@/components/EmptyState.vue';
import IconButton from '@/components/IconButton.vue';
import InfoTip from '@/components/InfoTip.vue';
import ModalShell from '@/components/ModalShell.vue';
import { getContext } from '@/st/context';
import { customRequestIssue } from '@/api/customRequest';
import type { ApiChannel } from '@/api/settings';
import { engineActiveHere } from '@/api/settings';
import type { OutlineContent, OutlineDraft, OutlinePace, OutlineSettings } from '@/outline/types';
import { OUTLINE_LIMITS as L } from '@/outline/limits';
import { validateOutlineContent } from '@/outline/protocol';
import { outlineSettings, outlineSettingsIssue, resolveOutlineChannel, saveOutlineSettings } from '@/outline/settings';
import { outlineRun, generateOutline, generateOutlineAuto, cancelOutline, discussionRun, refreshOutlineInjection } from '@/outline/service';
import { autoAdvanceForCurrentStage, checkOutlineProgress, clearOutlineProgressResult, dismissOutlineProgress, outlineProgress, progressForCurrentStage, progressMinMessages } from '@/outline/progress';
import { discussionState } from '@/outline/discussionStore';
import { outlineStageOverflows } from '@/outline/injection';
import {
  outlineState, saveOutlineDraft, activateOutlineDraft, setOutlineEnabled,
  setOutlineChapter, setOutlineExitCriteria, reconfirmOutline, outlineSourceCurrent,
} from '@/outline/store';
import { useNotesModelCatalog } from '@/notes/modelCatalog';
import { pageFocus, takePageFocus } from '@/state/pageFocus';

type Editor = Omit<OutlineContent, 'constraints' | 'chapters'> & {
  constraints: string;
  chapters: Array<{ title: string; goal: string; approach: string; beats: string; exitCriteria: string }>;
};
const props = defineProps<{ disabled?: boolean }>();
const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value));
const errorText = (error: unknown) => error instanceof Error ? error.message : '操作未完成，请重试。';
const lines = (text: string) => text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
function captureChat() {
  const ctx = getContext();
  return { chat: ctx?.chat, metadata: ctx?.chatMetadata, id: ctx?.getCurrentChatId(), character: ctx?.characterId, group: ctx?.groupId };
}
type Chat = ReturnType<typeof captureChat>;
let mounted = true;
function sameChat(snapshot: Chat): boolean {
  const now = captureChat();
  return mounted && !!now.id && now.chat === snapshot.chat && now.metadata === snapshot.metadata && now.id === snapshot.id
    && now.character === snapshot.character && now.group === snapshot.group;
}
onBeforeUnmount(() => { mounted = false; });

const brief = ref('');
const chapterCount = ref(6);
const editor = ref<Editor | null>(null);
const editBrief = ref('');
const selectedChapter = ref(0);
const currentEdit = computed(() => editor.value?.chapters[selectedChapter.value]);
const expectedRevision = ref(-1);
let editorChat = captureChat();
let draftId: string | null = null;
const baseline = ref('');
const editorFingerprint = () => JSON.stringify([editor.value, editBrief.value]);
const dirty = computed(() => !!editor.value && editorFingerprint() !== baseline.value);
const error = ref('');
const notice = ref('');
const pending = ref(false);
const generating = ref(false);
const protectedData = computed(() => /版本|格式|只读|保护/.test(outlineState.issue));
const protectedSettings = computed(() => /版本|格式|只读|保护/.test(outlineSettingsIssue.value));
const engineEnabled = computed(() => engineActiveHere());
const locked = computed(() => !!props.disabled || protectedData.value || pending.value || generating.value || outlineRun.busy || outlineState.saving || discussionRun.busy || discussionState.saving);
const active = computed(() => outlineState.active);
const currentStage = computed(() => active.value?.content.chapters[active.value.currentChapter]);
function sourceCurrent(record: OutlineDraft): boolean {
  void outlineState.revision;
  return outlineSourceCurrent(record);
}
const activeCurrent = computed(() => !!active.value && sourceCurrent(active.value));
const draftCurrent = computed(() => !!outlineState.draft && sourceCurrent(outlineState.draft));

type Confirmation = { kind: 'generate' | 'auto' | 'activate' | 'reconfirm'; revision: number; id: string | null; chat: Chat };
// 聊天快照保留原始引用，不能被深层响应式代理改变身份比较。
const confirmation = shallowRef<Confirmation | null>(null);
function loadEditor() {
  const draft = outlineState.draft;
  editor.value = draft ? {
    title: draft.content.title, premise: draft.content.premise, constraints: draft.content.constraints.join('\n'),
    chapters: draft.content.chapters.map(stage => ({ ...stage, beats: stage.beats.join('\n') })),
  } : null;
  editBrief.value = draft?.brief ?? '';
  draftId = draft?.id ?? null;
  expectedRevision.value = outlineState.revision;
  editorChat = captureChat();
  selectedChapter.value = 0;
  baseline.value = editorFingerprint();
}
// 合并同一轮 store 的字段更新后再载入；保存时仍同步校验 revision 和聊天身份。
watch(() => [outlineState.revision, outlineState.draft?.id], () => {
  const switched = !sameChat(editorChat);
  const discarded = dirty.value;
  confirmation.value = null;
  loadEditor();
  if (switched) { brief.value = ''; chapterCount.value = 6; error.value = ''; notice.value = ''; }
  if (discarded && !pending.value) notice.value = '聊天或规划已经变了，之前没保存的修改已作废，请在重新载入的草稿上编辑。';
}, { immediate: true });
watch([brief, chapterCount], () => { if (confirmation.value?.kind === 'generate') confirmation.value = null; });
watch([editor, editBrief], () => { if (confirmation.value?.kind === 'activate') confirmation.value = null; }, { deep: true });
watch(() => props.disabled, disabled => { if (disabled) confirmation.value = null; });

async function runAction(action: () => Promise<void>, success: string) {
  if (locked.value) return;
  if (!sameChat(editorChat) || expectedRevision.value !== outlineState.revision) {
    confirmation.value = null;
    error.value = '聊天或规划已经变了，请等重新载入后再操作，这次没有改动任何内容。';
    return;
  }
  const chat = captureChat();
  pending.value = true;
  error.value = ''; notice.value = ''; confirmation.value = null;
  try { await action(); if (sameChat(chat)) notice.value = success; }
  catch (cause) { if (sameChat(chat)) error.value = errorText(cause); }
  finally { pending.value = false; }
}
function requireEditor() {
  if (!sameChat(editorChat) || expectedRevision.value !== outlineState.revision || draftId !== outlineState.draft?.id) {
    throw new Error('聊天或规划已经变了，请重新载入后再编辑，刚才的修改没有保存。');
  }
}
function contentForSave(): OutlineContent {
  const value = editor.value;
  if (!value) throw new Error('没有可保存的规划草稿。');
  const content: OutlineContent = {
    title: value.title.trim(), premise: value.premise.trim(), constraints: lines(value.constraints),
    chapters: value.chapters.map(stage => ({ title: stage.title.trim(), goal: stage.goal.trim(), approach: stage.approach.trim(), beats: lines(stage.beats), exitCriteria: stage.exitCriteria.trim() })),
  };
  try { return validateOutlineContent(content); }
  catch (cause) {
    // 与模型回复、持久化校验共用同一协议，自动定位有问题的编辑阶段。
    const match = errorText(cause).match(/chapters\[(\d+)\]/);
    if (match) selectedChapter.value = Number(match[1]);
    throw cause;
  }
}
/* —— 各阶段连同整体约束注入正文时是否超出上限：编辑器里标出来，加入计划时会逐个阶段检查 —— */
const stageOverflow = computed(() => {
  const value = editor.value;
  if (!value) return new Map<number, number>();
  const content: OutlineContent = {
    title: value.title.trim(), premise: value.premise.trim(), constraints: lines(value.constraints),
    chapters: value.chapters.map(stage => ({ title: stage.title.trim(), goal: stage.goal.trim(), approach: stage.approach.trim(), beats: lines(stage.beats), exitCriteria: stage.exitCriteria.trim() })),
  };
  return new Map(outlineStageOverflows(content).map(stage => [stage.index, stage.over]));
});
const overflowText = computed(() => {
  const list = [...stageOverflow.value].map(([index, over]) => `第 ${index + 1} 阶段多 ${over} 字`);
  return list.length ? `${list.join('，')}，加入计划前需要精简（每个阶段连同整体约束不超过 ${L.injection} 字）。` : '';
});
/* —— 生成草稿时对模型回复做的调整：只对这份草稿显示 —— */
const draftWarnings = computed(() => (outlineRun.draftWarnings && outlineRun.draftWarnings.draftId === outlineState.draft?.id ? outlineRun.draftWarnings.items : []));
function saveDraft() {
  return runAction(async () => {
    requireEditor();
    await saveOutlineDraft(contentForSave(), editBrief.value, expectedRevision.value);
  }, '草稿已保存。');
}
function addStage() {
  if (locked.value || !editor.value || editor.value.chapters.length >= 12) return;
  editor.value.chapters.push({ title: '', goal: '', approach: '', beats: '', exitCriteria: '' });
  selectedChapter.value = editor.value.chapters.length - 1;
}
function removeStage() {
  if (locked.value || !editor.value || editor.value.chapters.length <= 1) return;
  editor.value.chapters.splice(selectedChapter.value, 1);
  selectedChapter.value = Math.min(selectedChapter.value, editor.value.chapters.length - 1);
}
function requestConfirmation(kind: Confirmation['kind']) {
  if (locked.value) return;
  error.value = ''; notice.value = '';
  if (kind === 'activate') {
    if (dirty.value) { error.value = '草稿还有没保存的修改，请先保存再加入计划。'; return; }
    try { requireEditor(); } catch (cause) { error.value = errorText(cause); return; }
    if (!draftCurrent.value) { error.value = '草稿生成后剧情有变动，请核对草稿、重新保存后再加入计划。'; return; }
  }
  confirmation.value = { kind, revision: outlineState.revision, id: kind === 'activate' ? outlineState.draft?.id ?? null : active.value?.id ?? null, chat: captureChat() };
}
function validConfirmation(kind: Confirmation['kind']): Confirmation | null {
  const request = confirmation.value;
  confirmation.value = null;
  if (!request || request.kind !== kind || !sameChat(request.chat) || request.revision !== outlineState.revision) {
    error.value = '聊天或规划已经变了，请重新核对后再确认。'; return null;
  }
  return request;
}
function confirmActivate() {
  if (locked.value) return;
  const request = validConfirmation('activate');
  if (!request?.id) return;
  return runAction(async () => {
    requireEditor();
    if (dirty.value) throw new Error('请先保存修改，再加入计划。');
    await activateOutlineDraft(request.id!);
  }, '已加入创作规划，从第一阶段开始。');
}
function confirmReconfirm() {
  if (locked.value) return;
  const request = validConfirmation('reconfirm');
  if (!request || request.id !== active.value?.id) return;
  return runAction(reconfirmOutline, '已按当前剧情重新启用，继续当前阶段。');
}
function toggleActive() {
  const value = active.value;
  if (!value) return;
  return runAction(() => setOutlineEnabled(!value.enabled), value.enabled ? '规划已暂停，不再注入正文。' : '规划已继续。');
}
function moveStage(index: number) {
  return runAction(() => setOutlineChapter(index), index === active.value?.content.chapters.length
    ? '规划已结束，不再注入正文。' : '已切换到新的阶段。');
}

/* —— 推进条件检查:默认只作提示;开启自动切换后,自动检查判定满足时切到下一阶段 —— */
const progressShown = computed(() => progressForCurrentStage());
const autoAdvanced = computed(() => autoAdvanceForCurrentStage());
async function checkProgress() {
  if (locked.value || outlineProgress.busy) return;
  error.value = ''; notice.value = '';
  await checkOutlineProgress();
}
function advanceFromProgress() {
  const value = active.value;
  if (!value) return;
  dismissOutlineProgress();
  return moveStage(value.currentChapter + 1);
}
function undoAutoAdvance() {
  const advanced = autoAdvanced.value;
  if (!advanced) return;
  outlineProgress.advanced = null;
  return moveStage(advanced.from);
}

/* —— 手动修改推进条件:已确认规划的任一阶段,弹窗编辑,只改这一项;当前阶段已有的检查结果随之作废 —— */
const criteriaTarget = ref<number | null>(null);
const criteriaDraft = ref('');
const criteriaError = ref('');
const criteriaSaving = ref(false);
const criteriaStage = computed(() => criteriaTarget.value === null ? null : active.value?.content.chapters[criteriaTarget.value] ?? null);
const criteriaChanged = computed(() => !!criteriaStage.value && !!criteriaDraft.value.trim() && criteriaDraft.value.trim() !== criteriaStage.value.exitCriteria);
function editCriteria(index: number) {
  const stage = active.value?.content.chapters[index];
  if (!stage || locked.value) return;
  criteriaTarget.value = index;
  criteriaDraft.value = stage.exitCriteria;
  criteriaError.value = '';
}
function closeCriteria() {
  if (criteriaSaving.value) return;
  criteriaTarget.value = null;
  criteriaError.value = '';
}
async function saveCriteria() {
  const index = criteriaTarget.value;
  if (index === null || criteriaSaving.value || !criteriaChanged.value) return;
  criteriaSaving.value = true;
  criteriaError.value = '';
  try {
    await setOutlineExitCriteria(index, criteriaDraft.value);
    if (index === active.value?.currentChapter) clearOutlineProgressResult();
    criteriaTarget.value = null;
    error.value = '';
    notice.value = `已修改第 ${index + 1} 阶段的推进条件。`;
  } catch (cause) {
    criteriaError.value = errorText(cause);
  } finally {
    criteriaSaving.value = false;
  }
}
// 自动检查的开关和间隔:改了立即保存,失败回滚并提示
function saveProgressSetting(patch: Partial<OutlineSettings['progressCheck']>) {
  if (protectedSettings.value) return;
  const previous = { ...outlineSettings.progressCheck };
  try {
    outlineSettings.progressCheck = { ...previous, ...patch };
    saveOutlineSettings();
  } catch (cause) {
    outlineSettings.progressCheck = previous;
    error.value = errorText(cause);
  }
}
const progressAuto = computed({
  get: () => outlineSettings.progressCheck.auto,
  set: (value: boolean) => saveProgressSetting({ auto: value }),
});
// 自动切换依赖自动检查:打开时一并打开自动检查;自动检查关掉后它不起作用,界面显示为停用
const progressAutoAdvance = computed({
  get: () => outlineSettings.progressCheck.autoAdvance,
  set: (value: boolean) => saveProgressSetting(value ? { autoAdvance: true, auto: true } : { autoAdvance: false }),
});
const autoAdvanceOn = computed(() => outlineSettings.progressCheck.auto && outlineSettings.progressCheck.autoAdvance);
const stageTip = computed(() => (autoAdvanceOn.value
  ? '推进条件满足时自动切换到下一阶段，也可以手动切换；最后一个阶段要手动结束。'
  : '阶段要手动切换。') + '切换只表示规划进度，不表示剧情已经发生。');
const checkTip = computed(() => `使用规划 API，每次请求一次，发送本阶段上次检查以来的正文和用户原话（至少最近 ${progressMinMessages(outlineSettings.progressCheck.interval)} 条，放不下的较早楼层改用逐楼摘要）。\n手动检查的结果只作提示。打开「满足时自动切换阶段」后，自动检查判定满足时切换到下一阶段。`);
const progressInterval = ref(outlineSettings.progressCheck.interval);
watch(() => outlineSettings.progressCheck.interval, value => { progressInterval.value = value; });
function commitProgressInterval() {
  const n = Math.floor(Number(progressInterval.value));
  if (!Number.isFinite(n) || n < 1 || n > 20) { progressInterval.value = outlineSettings.progressCheck.interval; return; }
  saveProgressSetting({ interval: n });
}

/* —— 推进节奏:写进正文注入的规则,改了立即保存,从下一次生成起生效 —— */
const PACE_OPTIONS: Array<{ value: OutlinePace; label: string }> = [
  { value: 'slow', label: '慢' },
  { value: 'normal', label: '适中' },
  { value: 'fast', label: '快' },
];
const PACE_TIP = '慢：每轮回复最多推进一个剧情要点，也可以不推进，先把当前场景写充分。\n适中：每轮最多推进一到两个剧情要点。\n快：每轮可以推进多个剧情要点，但不在一轮写完整个阶段。\n修改后从下一次生成起生效。';
function savePace(value: OutlinePace) {
  if (protectedSettings.value || value === outlineSettings.pace) return;
  const previous = outlineSettings.pace;
  try {
    outlineSettings.pace = value;
    saveOutlineSettings();
    refreshOutlineInjection();
  } catch (cause) {
    outlineSettings.pace = previous;
    error.value = errorText(cause);
  }
}

const apiDraft = reactive(copy(outlineSettings.channel));
const apiMode = ref(outlineSettings.apiMode);
const apiBaseline = ref(JSON.stringify([apiMode.value, apiDraft]));
const apiDirty = computed(() => JSON.stringify([apiMode.value, apiDraft]) !== apiBaseline.value);
const apiOpen = ref(false);
const { models, loading: modelsLoading, message: modelsMessage, error: modelsError, pull: pullModels, cancel: cancelModels } = useNotesModelCatalog(apiDraft);
const modelSearch = ref('');
const matchingModels = computed(() => models.value.filter(model => model.toLowerCase().includes(modelSearch.value.trim().toLowerCase())));
const visibleModels = computed(() => matchingModels.value.slice(0, 200));
watch(() => [apiDraft.url, apiDraft.key], () => { modelSearch.value = ''; });
watch(apiMode, cancelModels);
watch(outlineSettings, () => {
  if (apiDirty.value) return;
  Object.assign(apiDraft, copy(outlineSettings.channel)); apiMode.value = outlineSettings.apiMode;
  apiBaseline.value = JSON.stringify([apiMode.value, apiDraft]);
}, { deep: true });
function channelIssue(channel: ApiChannel): string {
  if (!channel.url.trim() || !channel.model.trim()) return '请填写 API 地址和模型名。';
  try {
    const url = new URL(channel.url.trim());
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password || /[?#\\\s]/.test(channel.url.trim())) throw new Error();
  } catch { return 'API 地址要写完整的 http(s) 地址，不能带账号、? 参数或 #。'; }
  if (!Number.isFinite(channel.temperature) || channel.temperature < 0 || channel.temperature > 2) return '温度要在 0–2 之间。';
  if (!Number.isSafeInteger(channel.maxTokens) || channel.maxTokens < 256 || channel.maxTokens > 65535) return '最大输出要是 256–65535 之间的整数。';
  if (!Number.isSafeInteger(channel.timeoutSec) || channel.timeoutSec < 10 || channel.timeoutSec > 600) return '超时要是 10–600 之间的整数（秒）。';
  return customRequestIssue(channel);
}
const configurationIssue = computed(() => {
  try { return channelIssue(resolveOutlineChannel()); }
  catch (cause) { return errorText(cause); }
});
function saveApi() {
  if (locked.value || protectedSettings.value) return;
  error.value = ''; notice.value = '';
  const issue = apiMode.value === 'independent' ? channelIssue(apiDraft) : '';
  if (issue) { error.value = issue; return; }
  const previous = copy(outlineSettings);
  try {
    outlineSettings.apiMode = apiMode.value;
    outlineSettings.channel = copy(apiDraft);
    saveOutlineSettings();
    Object.assign(apiDraft, copy(outlineSettings.channel)); apiMode.value = outlineSettings.apiMode;
    apiBaseline.value = JSON.stringify([apiMode.value, apiDraft]);
    notice.value = '规划 API 设置已保存。';
  } catch (cause) { Object.assign(outlineSettings, previous); error.value = errorText(cause); }
}
/* —— 从规划讨论跳到草稿编辑器或规划 API 设置：展开所在的折叠区，滚动到位并移交焦点 —— */
const workbenchEl = ref<HTMLDetailsElement | null>(null);
const editorHeading = ref<HTMLElement | null>(null);
const apiEl = ref<HTMLDetailsElement | null>(null);
async function revealInWorkbench(target: () => HTMLElement | null | undefined) {
  if (workbenchEl.value) workbenchEl.value.open = true;
  await nextTick();
  const el = target();
  el?.scrollIntoView({ block: 'start', behavior: 'auto' });
  el?.focus({ preventScroll: true });
}
function showDraftEditor() {
  return revealInWorkbench(() => editorHeading.value);
}
function showApiSettings() {
  apiOpen.value = true;
  return revealInWorkbench(() => apiEl.value?.querySelector('summary'));
}
// 从设置页「札记与规划 API」卡片跳转过来：先展开所在的「创作规划」行（摘要页的非受控 details），再展开规划 API 设置。
const plannerEl = ref<HTMLElement | null>(null);
watch(() => pageFocus.section, async () => {
  if (!takePageFocus('outline-api')) return;
  await nextTick();
  for (let row = plannerEl.value?.parentElement?.closest('details'); row; row = row.parentElement?.closest('details')) row.open = true;
  requestAnimationFrame(() => { void showApiSettings(); });
}, { immediate: true });

const canGenerate = computed(() => engineEnabled.value && !locked.value && !protectedSettings.value && !configurationIssue.value
  && !!brief.value.trim() && brief.value.length <= 8000 && Number.isInteger(chapterCount.value) && chapterCount.value >= 1 && chapterCount.value <= 12);
async function startGeneration(confirmed = false) {
  if (!canGenerate.value) return;
  if (!sameChat(editorChat) || expectedRevision.value !== outlineState.revision) {
    confirmation.value = null;
    error.value = '聊天或规划已经变了，请在当前聊天重新填写要求。';
    return;
  }
  if (outlineState.draft || active.value) {
    if (!confirmed) { requestConfirmation('generate'); return; }
    if (!validConfirmation('generate')) return;
  }
  const chat = captureChat();
  generating.value = true; error.value = ''; notice.value = '';
  try { await generateOutline(brief.value.trim(), chapterCount.value); }
  catch (cause) { if (sameChat(chat)) error.value = errorText(cause); }
  finally { generating.value = false; }
}

/* —— 一键生成:不填要求、不指定阶段数,由模型根据角色卡、世界书、记忆和最近剧情规划;成功后展开草稿供核对 —— */
const canAutoGenerate = computed(() => engineEnabled.value && !locked.value && !protectedSettings.value && !configurationIssue.value);
// 从空白提示处发起时,生成过程(流式预览、取消)就在提示处显示,不必展开下方的工作台
const autoFromEmpty = ref(false);
async function startAutoGeneration(confirmed = false, fromEmpty = false) {
  if (!canAutoGenerate.value) return;
  if (!sameChat(editorChat) || expectedRevision.value !== outlineState.revision) {
    confirmation.value = null;
    error.value = '聊天或规划已经变了，请等重新载入后再生成。';
    return;
  }
  if (outlineState.draft || active.value) {
    if (!confirmed) { requestConfirmation('auto'); return; }
    if (!validConfirmation('auto')) return;
  }
  const chat = captureChat(), previous = outlineState.draft?.id;
  generating.value = true; autoFromEmpty.value = fromEmpty; error.value = ''; notice.value = '';
  try { await generateOutlineAuto(); }
  catch (cause) { if (sameChat(chat)) error.value = errorText(cause); }
  finally { generating.value = false; autoFromEmpty.value = false; }
  if (sameChat(chat) && outlineState.draft && outlineState.draft.id !== previous) void showDraftEditor();
}
</script>

<template>
  <div ref="plannerEl" class="outline-planner">
    <div class="feedback" aria-live="polite">
      <p v-if="notice" role="status">{{ notice }}</p>
      <p v-if="outlineRun.status" role="status">{{ outlineRun.status }}</p>
    </div>
    <div v-if="error || outlineRun.error || outlineState.issue || outlineSettingsIssue" class="bbs-callout is-danger" role="alert">
      <p v-if="error">{{ error }}</p><p v-if="outlineRun.error">{{ outlineRun.error }}</p>
      <p v-if="outlineState.issue">{{ outlineState.issue }}</p><p v-if="outlineSettingsIssue">{{ outlineSettingsIssue }}</p>
      <details v-if="outlineRun.error && outlineRun.errorDetail"><summary>技术细节</summary><p>{{ outlineRun.errorDetail }}</p></details>
    </div>
    <p v-if="disabled" class="hint">记忆处于只读保护，暂时不能修改规划。</p>
    <p v-if="!engineEnabled" class="hint">当前角色没有启用棱镜宝书，规划不生成，也不注入正文。</p>

    <section v-if="active" class="planner-active" aria-label="已确认的创作规划">
      <header class="planner-active-head">
        <h3>{{ active.content.title }}</h3>
        <span class="planner-state" :class="{ 'is-on': currentStage && engineEnabled && activeCurrent && active.enabled }">{{ !currentStage ? '已结束' : !engineEnabled ? '未启用' : !activeCurrent ? '剧情有改动，已暂停' : active.enabled ? '正在生效' : '已暂停' }}</span>
      </header>
      <template v-if="currentStage">
        <p class="planner-stage-line">第 {{ active.currentChapter + 1 }} / {{ active.content.chapters.length }} 阶段 · {{ currentStage.title }}<InfoTip label="阶段切换" :text="stageTip" /></p>
        <dl class="planner-stage">
          <div><dt>阶段目标</dt><dd class="plain">{{ currentStage.goal }}</dd></div>
          <div><dt>剧情要点</dt><dd><ul><li v-for="(beat, index) in currentStage.beats" :key="index">{{ beat }}</li></ul></dd></div>
          <div><dt>发展方式</dt><dd class="plain">{{ currentStage.approach }}</dd></div>
          <div><dt>推进条件</dt><dd class="plain planner-criteria"><span>{{ currentStage.exitCriteria }}</span><IconButton icon="edit" size="sm" label="修改推进条件" :disabled="locked" @click="editCriteria(active.currentChapter)" /></dd></div>
        </dl>
      </template>
      <div class="actions">
        <button v-if="currentStage && (activeCurrent || active.enabled)" type="button" class="bbs-btn" :disabled="locked" @click="toggleActive">{{ active.enabled ? '暂停规划' : '继续规划' }}</button>
        <button v-if="currentStage && !activeCurrent" type="button" class="bbs-btn" :disabled="locked" @click="requestConfirmation('reconfirm')">核对后重新启用</button>
        <button type="button" class="bbs-btn" :disabled="locked || active.currentChapter === 0" @click="moveStage(active.currentChapter - 1)">上一阶段</button>
        <button v-if="currentStage" type="button" class="bbs-btn" :disabled="locked" @click="moveStage(active.currentChapter + 1)">{{ active.currentChapter + 1 === active.content.chapters.length ? '结束规划' : '下一阶段' }}</button>
      </div>
      <div v-if="autoAdvanced" class="bbs-callout is-success planner-advanced" role="status">
        <p>第 {{ autoAdvanced.floor }} 楼时推进条件已满足，自动切换到第 {{ autoAdvanced.to + 1 }} 阶段「{{ autoAdvanced.title }}」。依据：{{ autoAdvanced.reason || '（未给出依据）' }}</p>
        <div class="actions">
          <button type="button" class="bbs-btn" :disabled="locked" @click="undoAutoAdvance">退回第 {{ autoAdvanced.from + 1 }} 阶段</button>
        </div>
      </div>
      <div v-if="currentStage" class="planner-tune">
        <div class="planner-tune-row">
          <span>推进节奏<InfoTip label="推进节奏" :text="PACE_TIP" /></span>
          <div class="planner-pace-select"><BbsSelect :model-value="outlineSettings.pace" :options="PACE_OPTIONS" aria-label="推进节奏" @update:model-value="savePace" /></div>
        </div>
        <div class="planner-tune-row">
          <span>推进条件<InfoTip label="检查推进条件" :text="checkTip" /></span>
          <button type="button" class="bbs-btn bbs-btn-sm" :disabled="locked || outlineProgress.busy || !engineEnabled || !activeCurrent || !active.enabled" @click="checkProgress">{{ outlineProgress.busy ? '检查中…' : '检查推进条件' }}</button>
        </div>
        <!-- 开关写在前面：点整行文字切换的是开关，不是楼数；显示时排到右边 -->
        <label class="planner-tune-row is-switch">
          <input v-model="progressAuto" type="checkbox" class="bbs-switch" :disabled="protectedSettings" />
          <span class="planner-every">每<input v-model.number="progressInterval" class="bbs-input" type="number" min="1" max="20" step="1" aria-label="自动检查间隔（AI 楼数）" :disabled="protectedSettings" @change="commitProgressInterval" />个 AI 楼自动检查</span>
        </label>
        <label class="planner-tune-row is-switch" :class="{ 'is-off': !progressAuto }">
          <input v-model="progressAutoAdvance" type="checkbox" class="bbs-switch" :disabled="protectedSettings" />
          <span>满足时自动切换阶段</span>
        </label>
      </div>
      <div v-if="currentStage" class="planner-progress">
        <div v-if="progressShown && outlineProgress.met && !outlineProgress.dismissed" class="bbs-callout is-success" role="status">
          <p>推进条件可能已满足：{{ outlineProgress.reason || '（未给出依据）' }}（第 {{ outlineProgress.floor }} 楼时检查）</p>
          <div class="actions">
            <button type="button" class="bbs-btn bbs-btn-primary" :disabled="locked" @click="advanceFromProgress">{{ active.currentChapter + 1 === active.content.chapters.length ? '结束规划' : '切换到下一阶段' }}</button>
            <button type="button" class="bbs-btn" @click="dismissOutlineProgress">忽略</button>
          </div>
        </div>
        <p v-else-if="progressShown && outlineProgress.met === false" class="hint" role="status">推进条件尚未满足：{{ outlineProgress.reason || '（未给出依据）' }}（第 {{ outlineProgress.floor }} 楼时检查）</p>
        <div v-if="outlineProgress.error" class="bbs-callout is-danger" role="alert">
          <p>{{ outlineProgress.error }}</p>
          <details v-if="outlineProgress.errorDetail"><summary>技术细节</summary><p>{{ outlineProgress.errorDetail }}</p></details>
        </div>
        <p v-if="outlineProgress.autoNote && progressAuto" class="bbs-callout is-warning" role="status">{{ outlineProgress.autoNote }}</p>
      </div>
      <div v-if="confirmation?.kind === 'reconfirm'" class="confirmation">
        <p>请先对照当前剧情核对下面的各阶段，确认后重新启用当前阶段。</p>
        <div class="actions"><button type="button" class="bbs-btn bbs-btn-primary" :disabled="locked" @click="confirmReconfirm">已核对，重新启用</button><button type="button" class="bbs-btn" @click="confirmation = null">取消</button></div>
      </div>
      <details class="bbs-disclosure all-stages">
        <summary>全部阶段 <span class="bbs-disclosure-meta">{{ active.content.chapters.length }} 个</span></summary>
        <p class="plain">{{ active.content.premise }}</p>
        <ul v-if="active.content.constraints.length"><li v-for="(constraint, index) in active.content.constraints" :key="index">{{ constraint }}</li></ul>
        <ol class="stage-list">
          <li v-for="(stage, index) in active.content.chapters" :key="index">
            <h4>{{ stage.title }} <span class="hint">{{ index < active.currentChapter ? '已过' : index === active.currentChapter ? '当前' : '未开始' }}</span></h4>
            <p class="plain"><strong>阶段目标：</strong>{{ stage.goal }}</p>
            <ul><li v-for="(beat, beatIndex) in stage.beats" :key="beatIndex">{{ beat }}</li></ul>
            <p class="plain"><strong>发展方式：</strong>{{ stage.approach }}</p>
            <p class="plain planner-criteria"><span><strong>推进条件：</strong>{{ stage.exitCriteria }}</span><IconButton icon="edit" size="sm" :label="`修改第 ${index + 1} 阶段的推进条件`" :disabled="locked" @click="editCriteria(index)" /></p>
          </li>
        </ol>
      </details>
    </section>

    <section v-if="!active && !outlineState.draft" class="planner-quick" aria-label="一键生成规划">
      <EmptyState compact title="还没有规划">
        <button type="button" class="bbs-btn bbs-btn-soft" :disabled="!canAutoGenerate" @click="startAutoGeneration(false, true)">{{ autoFromEmpty ? '生成中…' : '一键生成' }}</button>
        <button v-if="autoFromEmpty" type="button" class="bbs-btn" @click="cancelOutline">取消生成</button>
        <InfoTip v-else label="一键生成" text="模型根据角色卡、世界书、宝书记忆和最近剧情，规划后续 3–6 个阶段，先存为草稿，确认加入计划后才生效。&#10;需要指定发展方向或阶段数时，在下面的「生成规划草稿」里填写要求。" />
      </EmptyState>
      <p v-if="configurationIssue" class="bbs-callout is-warning">{{ configurationIssue }} <button type="button" class="bbs-btn bbs-btn-sm" @click="showApiSettings">打开规划 API 设置</button></p>
      <pre v-if="autoFromEmpty && outlineRun.draft" class="stream" aria-label="正在生成的草稿">{{ outlineRun.draft }}</pre>
    </section>

    <OutlineDiscussion :disabled="locked" :unsaved="dirty" :configuration-issue="configurationIssue" :api-dirty="apiDirty" @view-draft="showDraftEditor" @open-api="showApiSettings" />
    <details ref="workbenchEl" class="bbs-disclosure planner-workbench">
      <summary><span>{{ active ? '修改或重新生成规划' : '生成规划草稿' }}<InfoTip label="生成规划草稿" text="按填写的要求，结合当前剧情给出分阶段的草稿，可以修改，确认加入计划后才生效。&#10;所用的提示词可在「设置 → 自定义提示词」中修改。" /></span><span v-if="dirty" class="bbs-disclosure-meta">有未保存的修改</span></summary>
      <section class="planner-section" aria-label="生成规划草稿">
        <fieldset :disabled="locked">
          <label>希望怎么发展<textarea v-model="brief" class="bbs-input" rows="4" maxlength="8000" placeholder="如：人物关系往哪走、想要的转折、节奏、不想出现的情节" /></label>
          <div class="planner-row">
            <label class="planner-count">分几个阶段（1–12）<input v-model.number="chapterCount" class="bbs-input" type="number" min="1" max="12" step="1" inputmode="numeric" /></label>
            <button type="button" class="bbs-btn bbs-btn-primary" :disabled="!canGenerate" @click="startGeneration()">{{ outlineState.draft || active ? '重新生成规划草稿' : '生成规划草稿' }}</button>
            <span class="planner-auto"><button type="button" class="bbs-btn" :disabled="!canAutoGenerate" @click="startAutoGeneration()">一键生成</button><InfoTip label="一键生成" text="不使用上面的要求和阶段数，由模型根据角色卡、世界书、宝书记忆和最近剧情自行规划 3–6 个阶段。" /></span>
          </div>
        </fieldset>
        <button v-if="(outlineRun.busy || generating) && !autoFromEmpty" type="button" class="bbs-btn" @click="cancelOutline">取消生成</button>
        <p v-if="configurationIssue" class="bbs-callout is-warning">{{ configurationIssue }} <button type="button" class="bbs-btn bbs-btn-sm" @click="apiOpen = true">打开规划 API 设置</button></p>
        <p v-if="apiDirty" class="hint">API 设置还没有保存，生成时仍用上次保存的。</p>
        <div v-if="confirmation?.kind === 'generate'" class="confirmation">
          <p>会再请求一次 API，成功后替换当前草稿（包括没保存的修改），正在用的规划不受影响。</p>
          <div class="actions"><button type="button" class="bbs-btn bbs-btn-primary" :disabled="!canGenerate" @click="startGeneration(true)">确认重新生成</button><button type="button" class="bbs-btn" @click="confirmation = null">取消</button></div>
        </div>
        <div v-if="confirmation?.kind === 'auto'" class="confirmation">
          <p>不使用上面填写的要求，由模型自行规划。会再请求一次 API，成功后替换当前草稿（包括没保存的修改），正在用的规划不受影响。</p>
          <div class="actions"><button type="button" class="bbs-btn bbs-btn-primary" :disabled="!canAutoGenerate" @click="startAutoGeneration(true)">确认一键生成</button><button type="button" class="bbs-btn" @click="confirmation = null">取消</button></div>
        </div>
        <pre v-if="outlineRun.draft && !autoFromEmpty" class="stream" aria-label="正在生成的草稿">{{ outlineRun.draft }}</pre>
      </section>

      <section v-if="editor" class="planner-section" aria-label="未确认的规划草稿编辑器">
        <h3 ref="editorHeading" tabindex="-1">规划草稿 <span class="hint">{{ dirty ? '有未保存的修改' : '已保存，尚未加入计划' }}</span></h3>
        <p v-if="!draftCurrent" class="bbs-callout is-warning">草稿生成后剧情有变动，请核对后重新保存再加入计划。</p>
        <div v-if="draftWarnings.length" class="bbs-callout is-warning" role="status">
          <p>模型的回复有 {{ draftWarnings.length }} 处不合要求，已自动调整，请核对：</p>
          <ul><li v-for="(warning, index) in draftWarnings" :key="index">{{ warning }}</li></ul>
        </div>
        <fieldset :disabled="locked">
          <label>规划标题<input v-model="editor.title" class="bbs-input" :maxlength="L.title" /></label>
          <label>整体发展方向<textarea v-model="editor.premise" class="bbs-input" rows="3" :maxlength="L.premise" /></label>
          <label>整体约束<textarea v-model="editor.constraints" class="bbs-input" rows="3" placeholder="每行一条" /></label>
          <label>当时的要求<textarea v-model="editBrief" class="bbs-input" rows="3" maxlength="8000" /></label>
          <div class="planner-row">
            <label class="planner-stage-pick">编辑哪个阶段<select v-model.number="selectedChapter" class="bbs-input"><option v-for="(stage, index) in editor.chapters" :key="index" :value="index">{{ index + 1 }} · {{ stage.title || '未命名阶段' }}{{ stageOverflow.has(index) ? '（超出注入上限）' : '' }}</option></select></label>
            <div class="actions"><button type="button" class="bbs-btn" :disabled="editor.chapters.length >= 12" @click="addStage">新增阶段</button><button type="button" class="bbs-btn" :disabled="editor.chapters.length <= 1" @click="removeStage">删除这个阶段</button></div>
          </div>
          <p v-if="overflowText" class="bbs-callout is-warning">{{ overflowText }}</p>
          <div v-if="currentEdit" class="stage-editor">
            <label>阶段标题<input v-model="currentEdit.title" class="bbs-input" :maxlength="L.title" /></label>
            <label>阶段目标<textarea v-model="currentEdit.goal" class="bbs-input" rows="3" :maxlength="L.goal" /></label>
            <label>剧情要点<textarea v-model="currentEdit.beats" class="bbs-input" rows="5" placeholder="每行一条" /></label>
            <label>发展方式<textarea v-model="currentEdit.approach" class="bbs-input" rows="4" :maxlength="L.approach" /></label>
            <label>推进条件<textarea v-model="currentEdit.exitCriteria" class="bbs-input" rows="3" :maxlength="L.exitCriteria" /></label>
          </div>
          <div class="actions"><button type="button" class="bbs-btn" @click="saveDraft">保存草稿</button><button type="button" class="bbs-btn bbs-btn-primary" @click="requestConfirmation('activate')">确认加入计划</button></div>
        </fieldset>
        <div v-if="confirmation?.kind === 'activate'" class="confirmation">
          <p>把这份草稿设为当前规划，从第一阶段开始{{ active ? '，替换之前确认的规划' : '' }}。</p>
          <div class="actions"><button type="button" class="bbs-btn bbs-btn-primary" :disabled="locked || dirty" @click="confirmActivate">加入并启用</button><button type="button" class="bbs-btn" @click="confirmation = null">取消</button></div>
        </div>
      </section>

      <details ref="apiEl" class="bbs-disclosure planner-api" :open="apiOpen" @toggle="apiOpen = ($event.target as HTMLDetailsElement).open">
        <summary><span>规划 API 设置<InfoTip label="规划 API 设置" text="默认使用札记中填写的 API（不需要启用札记），也可以为规划单独填写。" /></span> <span class="bbs-disclosure-meta">{{ outlineSettings.apiMode === 'notes' ? '用札记的 API' : '专用 API' }}</span></summary>
        <form @submit.prevent="saveApi">
          <fieldset :disabled="locked || protectedSettings">
            <label>用哪个 API<select v-model="apiMode" class="bbs-input" aria-label="API 模式"><option value="notes">用札记的 API（默认）</option><option value="independent">规划专用 API</option></select></label>
            <template v-if="apiMode === 'independent'">
              <label>API 地址<input v-model="apiDraft.url" class="bbs-input" type="url" required autocomplete="off" spellcheck="false" placeholder="https://your-api.example/v1" /></label>
              <label>API 密钥<input v-model="apiDraft.key" class="bbs-input" type="password" autocomplete="new-password" spellcheck="false" /></label>
              <div class="actions"><button type="button" class="bbs-btn" :disabled="modelsLoading || !apiDraft.url.trim()" @click="pullModels">{{ modelsLoading ? '拉取中…' : '拉取模型列表' }}</button><button v-if="modelsLoading" type="button" class="bbs-btn" @click="cancelModels">取消拉取</button></div>
              <label v-if="models.length">搜索模型<input v-model="modelSearch" class="bbs-input" type="search" /></label>
              <label>从列表选择<select class="bbs-input" aria-label="模型下拉选择" :value="visibleModels.includes(apiDraft.model) ? apiDraft.model : ''" :disabled="!visibleModels.length || modelsLoading" @change="apiDraft.model = ($event.target as HTMLSelectElement).value"><option value="" disabled>{{ models.length ? '选择一个模型' : '先拉取列表，或直接在下面填写' }}</option><option v-for="model in visibleModels" :key="model" :value="model">{{ model }}</option></select></label>
              <p v-if="matchingModels.length > 200" class="hint">匹配到 {{ matchingModels.length }} 个，只显示前 200 个</p>
              <label>模型名<input v-model="apiDraft.model" class="bbs-input" required autocomplete="off" spellcheck="false" /></label>
              <p v-if="modelsMessage" class="hint" role="status">{{ modelsMessage }}</p><p v-if="modelsError" class="bbs-callout is-warning" role="alert">{{ modelsError }}</p>
              <div class="planner-grid">
                <label>温度<input v-model.number="apiDraft.temperature" class="bbs-input" type="number" required min="0" max="2" step="0.1" /></label>
                <label><span>最大输出（tokens）<InfoTip label="最大输出" text="包含思考过程，默认 8000。规划经常被截断时调大；超过模型上限时服务商会报错。" /></span><input v-model.number="apiDraft.maxTokens" class="bbs-input" type="number" required min="256" max="65535" step="1" aria-label="最大输出（tokens）" /></label>
                <label>超时（秒）<input v-model.number="apiDraft.timeoutSec" class="bbs-input" type="number" required min="10" max="600" step="1" /></label>
              </div>
              <label class="planner-tune-row is-switch"><input v-model="apiDraft.stream" type="checkbox" class="bbs-switch" />流式输出</label>
              <CustomRequestFields v-model:headers="apiDraft.customHeaders" v-model:body="apiDraft.customBody" :disabled="locked || protectedSettings" />
            </template>
            <button type="submit" class="bbs-btn bbs-btn-primary">保存</button>
          </fieldset>
        </form>
      </details>
    </details>

    <ModalShell :open="criteriaTarget !== null" title="修改推进条件" tip="写成正文里能看到的具体结果，例如「在档案室找到与来信笔迹一致的署名」。保存后，这一阶段已有的检查结果作废。" @close="closeCriteria">
      <template v-if="criteriaStage && criteriaTarget !== null">
        <p class="bbs-modal-label">第 {{ criteriaTarget + 1 }} 阶段「{{ criteriaStage.title }}」{{ criteriaTarget === active?.currentChapter ? '（当前阶段）' : '' }}</p>
        <textarea v-model="criteriaDraft" class="bbs-input bbs-modal-textarea" rows="4" :maxlength="L.exitCriteria" aria-label="推进条件" :disabled="criteriaSaving" />
        <p v-if="criteriaError" class="bbs-callout is-danger" role="alert">{{ criteriaError }}</p>
      </template>
      <template #footer>
        <button type="button" class="bbs-btn" :disabled="criteriaSaving" @click="closeCriteria">取消</button>
        <button type="button" class="bbs-btn bbs-btn-primary" :disabled="criteriaSaving || !criteriaChanged" @click="saveCriteria">{{ criteriaSaving ? '保存中…' : '保存' }}</button>
      </template>
    </ModalShell>
  </div>
</template>

<style scoped>
.outline-planner { min-width: 0; max-width: 100%; color: var(--bbs-ink); font-size: 14.5px; line-height: 1.75; overflow-wrap: anywhere; }
.outline-planner p { margin: 8px 0; }
.outline-planner ul, .outline-planner ol { padding-left: 20px; }
.outline-planner h3 { margin: 0; font-size: 16px; font-weight: 600; }
.outline-planner h4 { margin: 8px 0; font-size: 15px; font-weight: 600; }
.hint { font-size: 13px; font-weight: 400; color: var(--bbs-ink-muted); }
.plain { white-space: pre-wrap; }
.actions { display: flex; flex-wrap: wrap; gap: 8px; margin: 12px 0; }
.outline-planner .bbs-btn { max-width: 100%; white-space: normal; overflow-wrap: anywhere; }
.feedback { font-size: 13.5px; color: var(--bbs-ink-soft); }
.feedback p:empty { display: none; }

/* —— 正在用的规划：标题、当前阶段、几项内容，直接写在纸上 —— */
.planner-active-head { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; }
.outline-planner .planner-active-head h3 { font: 600 22px/1.45 var(--bbs-font-reading); letter-spacing: .02em; }
.planner-state { padding: 0 10px; border-radius: var(--bbs-radius-pill); background: var(--bbs-tint); font-size: 12px; font-weight: 500; line-height: 1.9; color: var(--bbs-ink-soft); }
.planner-state.is-on { background: var(--bbs-accent-soft); color: var(--bbs-accent); }
.outline-planner .planner-stage-line { margin: 2px 0 12px; font-size: 14px; color: var(--bbs-ink-soft); }
.planner-stage { display: grid; grid-template-columns: max-content minmax(0,1fr); gap: 8px 20px; align-items: baseline; margin: 0; }
.planner-stage > div { display: contents; }
.planner-stage dt { font-size: 13px; color: var(--bbs-ink-muted); }
.planner-stage dd { min-width: 0; margin: 0; }
.planner-stage ul { margin: 0; padding-left: 18px; }
/* 推进条件后面跟一个小号编辑键：文字占满，编辑键贴在行尾 */
.planner-criteria { display: flex; align-items: flex-start; gap: 6px; }
.planner-criteria > span { flex: 1 1 auto; min-width: 0; }
.planner-criteria .bbs-icon-btn { flex: 0 0 auto; margin-top: -3px; }
.planner-active > .actions { margin: 16px 0; }

/* 调整推进：几行合成一块面，标签在左、控件在右，行与行之间一条细线 */
.planner-tune { margin: 0 0 14px; padding: 2px 20px; border-radius: var(--bbs-radius-lg); background: var(--bbs-surface); }
.outline-planner .planner-tune-row { display: flex; flex-flow: row wrap; align-items: center; justify-content: space-between; gap: 6px 16px; min-width: 0; min-height: 54px; margin: 0; padding: 7px 0; font-size: 14.5px; color: var(--bbs-ink); }
.planner-tune-row + .planner-tune-row { border-top: .5px solid var(--bbs-line); }
.outline-planner .planner-tune-row.is-switch { flex-flow: row-reverse nowrap; cursor: pointer; }
.planner-tune-row.is-off > span { color: var(--bbs-ink-muted); }
.planner-pace-select { flex: 0 0 auto; min-width: 104px; }
.planner-every { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; }
.outline-planner .planner-every .bbs-input { flex: 0 0 64px; width: 64px; min-height: 36px; padding: 4px 8px; text-align: center; }
.planner-progress .bbs-callout p, .planner-advanced p { margin: 0 0 8px; }
.planner-progress .actions, .planner-advanced .actions { margin: 0; }

.all-stages { border-top: .5px solid var(--bbs-line); }
.stage-list { margin: 14px 0 0; }
.stage-list > li + li { margin-top: 14px; padding-top: 8px; border-top: .5px solid var(--bbs-line); }
.stage-list strong { font-weight: 400; color: var(--bbs-ink-muted); }

/* —— 还没有规划 —— */
.planner-quick { padding-bottom: 8px; }

/* —— 生成与修改：要填的都在这块面里 —— */
.planner-workbench { margin-top: 18px; padding: 2px 20px; border-radius: var(--bbs-radius-lg); background: var(--bbs-surface); }
.planner-workbench > summary { min-height: 56px; font-size: 15px; }
.planner-workbench[open] { padding-bottom: 12px; }
.planner-section + .planner-section { margin-top: 18px; padding-top: 18px; border-top: .5px solid var(--bbs-line); }
.planner-section > h3 { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 12px; }
.outline-planner fieldset { min-width: 0; margin: 0; padding: 0; border: 0; }
.outline-planner label:not(.planner-tune-row) { display: flex; flex-direction: column; gap: 6px; min-width: 0; margin: 12px 0; font-size: 13px; color: var(--bbs-ink-soft); }
.planner-section:first-of-type fieldset > label:first-child { margin-top: 0; }
.outline-planner .bbs-input { max-width: 100%; font-size: 14px; }
.outline-planner textarea { line-height: 1.75; }
.planner-row { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 10px 14px; }
.planner-row > * { margin-bottom: 12px; }
.planner-row .actions { margin: 0 0 12px; }
.outline-planner .planner-row > label { margin-top: 0; }
.planner-count { flex: 0 1 180px; }
.planner-stage-pick { flex: 1 1 220px; }
.planner-auto { display: inline-flex; align-items: center; }
.planner-grid { display: grid; grid-template-columns: repeat(auto-fit,minmax(min(100%,140px),1fr)); align-items: end; gap: 0 12px; }
.stage-editor { margin-top: 6px; border-top: .5px solid var(--bbs-line); }
.planner-api { margin-top: 12px; border-top: .5px solid var(--bbs-line); }
.confirmation { margin: 12px 0; padding: 14px 16px; border-radius: var(--bbs-radius); background: var(--bbs-accent-soft); }
.confirmation p { margin: 0; }
.confirmation .actions { margin: 10px 0 0; }
.stream { max-height: 260px; margin: 12px 0; padding: 14px 16px; overflow: auto; border-radius: var(--bbs-radius); background: var(--bbs-tint); font: 12.5px/1.75 var(--bbs-font-mono); white-space: pre-wrap; overflow-wrap: anywhere; }
.outline-planner [tabindex="-1"]:focus-visible { outline: 2px solid var(--bbs-accent); outline-offset: 2px; }
@media (max-width: 640px) { .planner-tune, .planner-workbench { padding-right: 16px; padding-left: 16px; } }
@media (max-width: 480px) {
  .planner-stage { grid-template-columns: minmax(0,1fr); gap: 0; }
  .planner-stage dd + dt, .planner-stage > div + div dt { margin-top: 8px; }
}
</style>
