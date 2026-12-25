<script setup lang="ts">
/**
 * 聊天里的札记卡片:挂在最新正文楼层和有札记的楼层下方(由 notesPanel.ts 逐楼挂载)。
 * 卡片外壳(头部按钮、抽屉、inert)与分区标题直接用楼层面板的 FloorCardShell、FloorSection,两者外观保持一致。
 *
 * - 最新正文楼层:没有札记时显示「生成札记」;生成中显示进度和已写出的内容,可取消。
 * - 有札记的楼层:卡片头显示问题数和确认情况,展开后看札记全文,逐题确认安排或搁置。
 * - 失效札记(正文改过、楼层被删)不在聊天里显示,仍可在「札记」页查看。
 *
 * 数据读写全部走 notes/store 与 notes/service,与札记页共用同一份状态(notesState / notesRun)。
 */
import { computed, reactive, ref, watch } from 'vue';
import Icon from '@/components/Icon.vue';
import FloorCardShell from '@/components/floor/FloorCardShell.vue';
import FloorSection from '@/components/floor/FloorSection.vue';
import { getContext } from '@/st/context';
import { openPageSection } from '@/state/pageFocus';
import { openBook, tone, ui } from '@/state/ui';
import { notesSettings, notesChannelIssue, settingsIssue } from '@/notes/settings';
import { notesRun, generateNotes, cancelNotes } from '@/notes/service';
import { notesState, recordIsCurrent, confirmQuestion, rejectQuestion, notesWriteIssue, deleteNote } from '@/notes/store';
import { toast } from '@/st/toast';
import { latestStoryFloor } from '@/notes/source';
import { floorNote } from '@/notes/floors';
import type { NoteDecision } from '@/notes/types';

const props = defineProps<{ floor: number; sig: { tick: number } }>();

const STATUS_LABEL: Record<NoteDecision['status'], string> = {
  pending: '待兑现', in_progress: '进行中', completed: '已完成', cancelled: '已取消', rejected: '已搁置',
};

// chat 非 reactive:sig.tick(宿主转发的酒馆事件)与 notesState.revision(札记读写)两路触发重算
const isLatest = computed(() => {
  void props.sig.tick;
  void notesState.revision;
  const ctx = getContext();
  return !!ctx && latestStoryFloor(ctx) === props.floor;
});
const record = computed(() => {
  void props.sig.tick;
  void notesState.revision;
  return floorNote(props.floor);
});
// 同一段正文重新生成后,旧札记的提案不能再确认(与札记页同一规则)
const current = computed(() => {
  void props.sig.tick;
  void notesState.revision;
  return !!record.value && recordIsCurrent(record.value);
});
const running = computed(() => notesRun.busy && notesRun.floor === props.floor);
// 生成结束后的结果说明(保存成功、截断、失败)只在对应楼层显示,直到下一次生成
const message = computed(() => {
  if (notesRun.busy || notesRun.floor !== props.floor) return null;
  if (notesRun.error) return { kind: 'error', text: notesRun.error, detail: notesRun.errorDetail };
  if (notesRun.status) return { kind: notesRun.errorDetail ? 'warning' : 'info', text: notesRun.status, detail: notesRun.errorDetail };
  return null;
});
const visible = computed(() => notesSettings.enabled && notesSettings.showInChat && (!!record.value || isLatest.value || running.value));

const decisionOf = (questionId: string) => {
  void notesState.revision;
  const r = record.value;
  return r ? notesState.decisions.find(d => d.noteId === r.id && d.questionId === questionId) ?? null : null;
};
const confirmedCount = computed(() => {
  void notesState.revision;
  const r = record.value;
  if (!r) return 0;
  return r.questions.filter(q => {
    const s = decisionOf(q.id)?.status;
    return s === 'pending' || s === 'in_progress' || s === 'completed';
  }).length;
});
const headSummary = computed(() => {
  const r = record.value;
  if (running.value) return '正在生成札记…';
  if (!r) return '本楼还没有札记';
  if (!r.questions.length) return '札记中没有编号问题';
  return `${r.questions.length} 个问题 · 已确认 ${confirmedCount.value}`;
});

const expanded = ref(false);
// 新札记写完时自动展开,便于直接确认;已有的札记默认收起,不占聊天版面
watch(() => record.value?.id, (id, old) => {
  if (id && old !== undefined && id !== old) expanded.value = true;
});
watch(running, on => { if (on) expanded.value = true; }, { immediate: true });

/* ============ 确认与搁置 ============ */
const edits = reactive<Record<string, string>>({});
// 只补还没有的输入框内容:确认一题后其他题里没保存的修改保留(与札记页一致);换了一份札记才整体重填
function fillEdits() {
  const r = record.value;
  if (!r) return;
  for (const q of r.questions) if (!(q.id in edits)) edits[q.id] = decisionOf(q.id)?.text ?? q.proposal;
}
watch(() => record.value?.id, () => {
  for (const key of Object.keys(edits)) delete edits[key];
  fillEdits();
}, { immediate: true });
watch(() => notesState.revision, fillEdits);

const pending = ref(false);
const feedback = reactive({ at: '', text: '', error: false });
function say(at: string, text: string, error = false) {
  Object.assign(feedback, { at, text, error });
}
async function act(at: string, task: () => Promise<void>, done: string) {
  if (pending.value || notesRun.busy) return;
  pending.value = true;
  say(at, '');
  try {
    await task();
    say(at, done);
  } catch (error) {
    say(at, error instanceof Error ? error.message : '操作没有完成，请重试。', true);
  } finally {
    pending.value = false;
  }
}
function confirm(questionId: string) {
  const r = record.value;
  if (!r) return;
  const text = (edits[questionId] ?? '').trim();
  if (!text || text.length > 4000) { say(questionId, '采用方案要写 1–4000 字。', true); return; }
  void act(questionId, () => confirmQuestion(r.id, questionId, text), '已确认，加入「已确认的安排」。');
}
function reject(questionId: string) {
  const r = record.value;
  if (!r) return;
  void act(questionId, () => rejectQuestion(r.id, questionId), '已搁置，不注入正文。');
}

/* ============ 生成 ============ */
// 生成前的检查与札记页一致;不满足时说明原因,缺 API 时「生成札记」换成「填写 API」
const apiMissing = computed(() => !settingsIssue.value && !!notesChannelIssue());
const blocker = computed(() => {
  void notesState.revision;
  if (settingsIssue.value) return settingsIssue.value;
  return apiMissing.value ? '还没有填写札记 API' : notesWriteIssue();
});
const canGenerate = computed(() => isLatest.value && !blocker.value && !notesRun.busy && !notesRun.storyBusy && !pending.value);
function generate(force: boolean) {
  if (!canGenerate.value) return;
  say('', '');
  void generateNotes(force);
}
function openNotesPage() {
  openBook('notes');
}

/* ============ 删除 ============ */
// 行内两步确认:每张卡片是独立的 shadow,没有弹窗宿主(与楼层面板的删除摘要相同)。删除连同这份札记的安排一起删。
const confirmingDelete = ref(false);
const linkedDecisions = computed(() => {
  void notesState.revision;
  const r = record.value;
  return r ? notesState.decisions.filter(d => d.noteId === r.id).length : 0;
});
watch([() => record.value?.id, expanded], () => { confirmingDelete.value = false; });
function askDelete() {
  if (pending.value || notesRun.busy || !record.value) return;
  confirmingDelete.value = true;
}
async function removeNote() {
  const r = record.value;
  if (!r || pending.value) return;
  pending.value = true;
  try {
    await deleteNote(r.id);
    toast(`第 ${props.floor} 楼的札记已删除。`, 'success');
  } catch (error) {
    toast(error instanceof Error ? error.message : '札记没有删除，请重试。', 'error');
  } finally {
    pending.value = false;
    confirmingDelete.value = false;
  }
}
</script>

<template>
  <div v-if="visible" class="bbs-root bbs-nc" :data-theme="ui.theme" :data-tone="tone">
    <FloorCardShell v-model:expanded="expanded" :drawer-id="`bbs-nc-body-${floor}`" caret>
      <template #head>
        <span class="bbs-nc-row">
          <span class="bbs-nc-badge">札记</span>
          <span class="bbs-nc-summary">{{ headSummary }}</span>
          <span v-if="running" class="bbs-nc-spinner" aria-hidden="true"></span>
        </span>
      </template>

      <!-- 生成中:卡片头已写「正在生成札记…」,这里只显示已写出的内容,写完才保存 -->
      <template v-if="running">
        <pre v-if="notesRun.draft" class="bbs-nc-text bbs-nc-draft" aria-live="polite">{{ notesRun.draft }}</pre>
        <p v-else class="bbs-nc-note">等待模型返回内容…</p>
        <div class="bbs-nc-footer">
          <button class="bbs-btn bbs-btn-sm" type="button" @click="cancelNotes">取消生成</button>
        </div>
      </template>

      <template v-else>
        <div v-if="message" class="bbs-callout bbs-nc-message" :class="message.kind === 'error' ? 'is-danger' : message.kind === 'warning' ? 'is-warning' : ''" :role="message.kind === 'error' ? 'alert' : 'status'">
          <p>{{ message.text }}</p>
          <details v-if="message.detail"><summary>技术细节</summary><p>{{ message.detail }}</p></details>
        </div>

        <template v-if="record">
          <p v-if="!current" class="bbs-callout is-warning bbs-nc-message">后来又生成了新的札记，这份不能再确认。</p>
          <pre class="bbs-nc-text">{{ record.text }}</pre>
          <FloorSection v-if="record.questions.length" :title="`问题 · ${record.questions.length} 个`">
            <section v-for="q in record.questions" :key="q.id" class="bbs-nc-question">
              <div class="bbs-nc-qhead">
                <span class="bbs-nc-qid">{{ q.label }}</span>
                <p class="bbs-nc-qprompt">{{ q.prompt }}</p>
              </div>
              <label class="bbs-nc-field">
                <span class="bbs-nc-label">采用方案</span>
                <textarea
                  v-model="edits[q.id]"
                  class="bbs-input bbs-nc-textarea"
                  rows="3"
                  maxlength="4000"
                  :disabled="pending || !current"
                  :aria-label="`第 ${floor} 楼 ${q.label} 采用方案`"
                  placeholder="想让故事怎么兑现这一条"
                ></textarea>
              </label>
              <p v-if="decisionOf(q.id)" class="bbs-nc-state">现在是「{{ STATUS_LABEL[decisionOf(q.id)!.status] }}」，改了方案要重新确认。</p>
              <div class="bbs-nc-actions">
                <button class="bbs-btn bbs-btn-sm bbs-btn-soft" type="button" :disabled="pending || !current || !edits[q.id]?.trim()" @click="confirm(q.id)">确认安排</button>
                <button class="bbs-btn bbs-btn-sm" type="button" :disabled="pending || !current || decisionOf(q.id)?.status === 'rejected'" @click="reject(q.id)">搁置</button>
              </div>
              <p v-if="feedback.at === q.id && feedback.text" class="bbs-nc-feedback" :class="{ 'is-error': feedback.error }" :role="feedback.error ? 'alert' : 'status'">{{ feedback.text }}</p>
            </section>
          </FloorSection>
          <p v-else class="bbs-nc-note">这份札记没有可以确认的问题。</p>
        </template>

        <p v-if="isLatest && blocker" class="bbs-nc-hint is-warn">{{ blocker }}</p>
        <p v-else-if="isLatest && notesRun.storyBusy" class="bbs-nc-hint">正文生成结束后才能生成札记。</p>

        <div v-if="confirmingDelete" class="bbs-nc-footer is-confirm">
          <span class="bbs-nc-confirm-text">删除这份札记？{{ linkedDecisions ? `其中的 ${linkedDecisions} 条安排会一起删除。` : '' }}</span>
          <button class="bbs-btn bbs-btn-sm" type="button" :disabled="pending" @click="confirmingDelete = false">取消</button>
          <button class="bbs-btn bbs-btn-sm bbs-btn-danger" type="button" :disabled="pending" @click="removeNote"><Icon name="trash" />删除</button>
        </div>
        <div v-else class="bbs-nc-footer">
          <button v-if="isLatest && apiMissing" class="bbs-btn bbs-btn-sm bbs-btn-soft" type="button" @click="openPageSection('notes', 'notes-api')">填写 API</button>
          <button v-else-if="isLatest && !record" class="bbs-btn bbs-btn-sm bbs-btn-soft" type="button" :disabled="!canGenerate" @click="generate(false)"><Icon name="edit" />生成札记</button>
          <button v-else-if="isLatest" class="bbs-btn bbs-btn-sm" type="button" :disabled="!canGenerate" @click="generate(true)"><Icon name="refresh" />重新生成</button>
          <button class="bbs-btn bbs-btn-sm" type="button" @click="openNotesPage"><Icon name="navigate" />打开札记页</button>
          <button v-if="record" class="bbs-nc-delete" type="button" title="删除这份札记" :disabled="pending || notesRun.busy" @click="askDelete"><Icon name="trash" />删除札记</button>
        </div>
      </template>
    </FloorCardShell>
  </div>
</template>

<style scoped>
.bbs-nc { margin: 6px 0 2px; }
/* 卡片外壳、头部按钮、抽屉的尺寸来自 FloorCardShell；这里只写札记自己的内容 */
.bbs-nc-row { display: flex; align-items: baseline; gap: 10px; min-width: 0; }
.bbs-nc-badge { flex: 0 0 auto; font-size: 14px; font-weight: 600; color: var(--bbs-ink); }
.bbs-nc-summary { flex: 1 1 auto; min-width: 0; overflow: hidden; font-size: 13.5px; white-space: nowrap; text-overflow: ellipsis; color: var(--bbs-ink-muted); }
.bbs-nc-spinner { flex: 0 0 auto; align-self: center; width: 13px; height: 13px; border: 2px solid var(--bbs-accent); border-right-color: transparent; border-radius: 50%; animation: bbs-nc-spin .7s linear infinite; }
@keyframes bbs-nc-spin { to { transform: rotate(360deg); } }

.bbs-nc-message { margin: 0 0 12px; font-size: 13.5px; }
/* 札记全文：阅读字体，太长时在里面滚 */
.bbs-nc-text { max-height: 360px; margin: 0 0 14px; overflow: auto; font: 400 15.5px/1.85 var(--bbs-font-reading); color: var(--bbs-ink); white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word; }
.bbs-nc-draft { max-height: 240px; }
/* 要拿主意的问题：一题一块面 */
.bbs-nc-question { margin-top: 6px; padding: 14px 16px 16px; border-radius: 16px; background: var(--bbs-surface); }
.bbs-nc-question + .bbs-nc-question { margin-top: 10px; }
.bbs-nc-qhead { display: flex; align-items: baseline; gap: 10px; }
.bbs-nc-qid { flex: 0 0 auto; font-size: 14px; font-weight: 600; color: var(--bbs-ink); }
.bbs-nc-qprompt { flex: 1 1 auto; min-width: 0; margin: 0; font-size: 14px; line-height: 1.75; color: var(--bbs-ink); white-space: pre-wrap; overflow-wrap: anywhere; }
.bbs-nc-field { display: flex; flex-direction: column; gap: 6px; margin-top: 10px; }
.bbs-nc-label { font-size: 13px; color: var(--bbs-ink-soft); }
.bbs-nc-textarea { max-width: 100%; min-height: 76px; font-size: 14px; line-height: 1.75; }
.bbs-nc-state { margin: 6px 0 0; font-size: 13px; color: var(--bbs-ink-muted); }
.bbs-nc-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
/* 页脚：与楼层面板页脚同样以细线隔开 */
.bbs-nc-footer { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 16px; padding-top: 12px; border-top: .5px solid var(--bbs-line); }
/* 删除入口：安静的图标加字，靠右；悬停才显危险色（与楼层面板的删除摘要相同） */
.bbs-nc-delete { display: inline-flex; align-items: center; gap: 6px; min-height: var(--bbs-control-h-sm); margin: 0 -8px 0 auto; padding: 5px 12px; border: 0; border-radius: var(--bbs-radius-pill); background: transparent; color: var(--bbs-ink-muted); font-size: 13px; cursor: pointer; }
.bbs-nc-delete:hover:not(:disabled) { background: var(--bbs-danger-soft); color: var(--bbs-danger); }
.bbs-nc-delete:disabled { opacity: .55; }
.bbs-nc-confirm-text { flex: 1 1 auto; min-width: 0; font-size: 14px; color: var(--bbs-ink); }
.bbs-nc-feedback { margin: 8px 0 0; font-size: 13px; color: var(--bbs-ink-soft); }
.bbs-nc-feedback.is-error { color: var(--bbs-danger); }
.bbs-nc-note { margin: 0 0 8px; font-size: 13.5px; line-height: 1.7; text-wrap: pretty; color: var(--bbs-ink-muted); }
.bbs-nc-hint { margin: 10px 0 0; font-size: 13px; line-height: 1.7; color: var(--bbs-ink-muted); }
.bbs-nc-hint.is-warn { color: var(--bbs-warning); }

@media (max-width: 640px), (pointer: coarse) {
  .bbs-nc-actions .bbs-btn, .bbs-nc-footer .bbs-btn { flex: 1 1 auto; }
  /* 确认行：提示独占一行，取消与删除等宽并排 */
  .bbs-nc-footer.is-confirm .bbs-nc-confirm-text { flex-basis: 100%; }
  .bbs-nc-footer.is-confirm .bbs-btn { flex: 1 1 0; }
}
@media (prefers-reduced-motion: reduce) { .bbs-nc-spinner { animation-duration: 1.4s; } }
</style>
