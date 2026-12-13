<script setup lang="ts">
/**
 * 编辑单条摘要 / 总结的弹窗。叶子：可改「故事内时间」+ 正文；总结：只压文本，故只改正文。
 * 列出收纳它的各层总结。只有用户实际修改的文字才会一起保存，不请求模型、不断开原有层级。
 * 由列表（卡片的编辑键，经 SUMMARY_CTX.openEdit）调用 open(row) 打开。
 */
import ModalShell from '@/components/ModalShell.vue';
import { editLeafAt, editSummaryTexts, getLeaf, leafValid, summaryAncestors } from '@/memory/apply';
import { refreshInjection } from '@/memory/inject';
import { memory } from '@/memory/store';
import { splitTimeLabel } from '@/memory/timeTag';
import { getContext } from '@/st/context';
import { toast } from '@/st/toast';
import { computed, ref } from 'vue';
import type { SummaryRow } from './ctx';
import { levelLabel } from './labels';
import { useSummaryPage } from './pageCtx';

const page = useSummaryPage();
const { editingBlocked, allowMemoryEdit } = page;

type ParentDraft = { id: string; label: string; original: string; text: string };
type Editing =
  | { kind: 'leaf'; msgIndex: number; text: string; timeStart: string; timeEnd: string }
  | { kind: 'comp'; compId: string; level: number; text: string; imported: boolean };
const editing = ref<Editing | null>(null);
const parents = ref<ParentDraft[]>([]);
const changedParents = computed(() => parents.value.filter(p => p.original !== p.text));
let original: SummaryRow | null = null;
let openedChat: string | undefined;

/**
 * 编辑框下只显示字数，按字符计（含标点）。设置里的「摘要字数」是写给模型的提示词，不限制手动编辑，
 * 所以这里不拿它比较、也不变色。
 */
const editingCount = computed(() => (editing.value ? `${Array.from(editing.value.text.trim()).length} 字` : ''));

function open(r: SummaryRow) {
  if (!allowMemoryEdit()) return;
  original = { ...r };
  openedChat = getContext()?.getCurrentChatId?.();
  parents.value = summaryAncestors(r.id).map(parent => ({
    id: parent.id, label: levelLabel(parent.level, parent.imported), original: parent.text, text: parent.text,
  }));
  if (r.kind === 'leaf' && typeof r.msgIndex === 'number') {
    // 旧数据无 timeStart/timeEnd 时，从已固化的 timeLabel 拆出起止填入
    const fb = !r.timeStart && !r.timeEnd ? splitTimeLabel(r.timeLabel) : {};
    editing.value = {
      kind: 'leaf',
      msgIndex: r.msgIndex,
      text: r.text,
      timeStart: r.timeStart ?? fb.start ?? '',
      timeEnd: r.timeEnd ?? fb.end ?? '',
    };
  } else if (r.kind === 'comp') {
    editing.value = { kind: 'comp', compId: r.id, level: r.level, text: r.text, imported: r.imported === true };
  }
}
function cancelEdit() {
  editing.value = null;
  parents.value = [];
  original = null;
}
function saveEdit() {
  if (!allowMemoryEdit()) return;
  const e = editing.value, row = original;
  if (!e || !row) return;
  const ctx = getContext();
  const conflict = () => toast('这条记忆、当前分页或相关总结已经变化。请先复制要保留的修改，重新打开后核对。', 'warning');
  if (!ctx || ctx.getCurrentChatId?.() !== openedChat) return conflict();
  // 聊天、翻页或上层总结可能在编辑期间变化。先核对，再同步提交，避免部分覆盖。
  const current = new Map(summaryAncestors(row.id).map(parent => [parent.id, parent.text]));
  if (current.size !== parents.value.length || parents.value.some(p => current.get(p.id) !== p.original)) return conflict();
  const edits = new Map(changedParents.value.map(p => [p.id, p.text]));
  if (e.kind === 'leaf') {
    const message = ctx.chat[e.msgIndex], leaf = getLeaf(message);
    const display = (value: unknown) => String(value ?? '').trim();
    if (!leafValid(message) || message?.extra?.bbs_omit || !leaf || leaf.id !== row.id || display(leaf.text) !== row.text
      || display(leaf.timeStart) !== display(row.timeStart) || display(leaf.timeEnd) !== display(row.timeEnd)
      || display(leaf.timeLabel) !== display(row.timeLabel)) return conflict();
    const fb = !row.timeStart && !row.timeEnd ? splitTimeLabel(row.timeLabel) : {};
    const changed = e.text !== row.text || e.timeStart !== (row.timeStart ?? fb.start ?? '') || e.timeEnd !== (row.timeEnd ?? fb.end ?? '');
    if (changed && !editLeafAt(e.msgIndex, e.text, e.timeStart, e.timeEnd)) return conflict();
  } else {
    if (memory.summaries.find(s => s.id === e.compId)?.text !== row.text) return conflict();
    if (e.text !== row.text) edits.set(e.compId, e.text);
  }
  if (edits.size && !editSummaryTexts(edits)) return conflict();
  refreshInjection();
  cancelEdit();
}

page.onCloseEditors(cancelEdit);
defineExpose({ open });
</script>

<template>
  <ModalShell
    v-if="!editingBlocked"
    :open="!!editing"
    :wide="!!parents.length"
    :title="editing ? (editing.kind === 'comp' ? `编辑${levelLabel(editing.level, editing.imported)}` : `编辑摘要 · 楼层 #${editing.msgIndex}`) : ''"
    :aria-label="editing?.kind === 'comp' ? '编辑总结' : '编辑摘要'"
    @close="cancelEdit"
  >
    <div v-if="editing" class="bbs-summary-editor">
      <p v-if="parents.length" class="bbs-field-hint bbs-nested-hint">
        已并入 {{ parents.length }} 条上层总结。下方可展开核对，只保存手动修改的内容。
      </p>
      <!-- 时间仅叶子可编辑(起止两端);总结只压文本,无时间字段 -->
      <div v-if="editing.kind === 'leaf'" class="bbs-modal-field bbs-time-pair">
        <label class="bbs-time-col">
          <span class="bbs-modal-label">开始时间</span>
          <input v-model="editing.timeStart" class="bbs-input" type="text" placeholder="如 1988/9/29 21:00" />
        </label>
        <label class="bbs-time-col">
          <span class="bbs-modal-label">结束时间</span>
          <input v-model="editing.timeEnd" class="bbs-input" type="text" placeholder="如 1988/9/29 21:30" />
        </label>
      </div>
      <label class="bbs-modal-field">
        <span class="bbs-modal-label">{{ editing.kind === 'comp' ? (editing.imported ? '旧总结内容' : '总结内容') : '摘要内容' }}</span>
        <textarea v-model="editing.text" class="bbs-input bbs-modal-textarea" :rows="parents.length ? 6 : 8"></textarea>
      </label>
      <p class="bbs-field-hint bbs-edit-count" aria-live="polite">{{ editingCount }}</p>
      <details v-for="(parent, index) in parents" :key="parent.id" class="bbs-related-summary">
        <summary>{{ parent.label }} · {{ index + 1 }}/{{ parents.length }}{{ parent.text !== parent.original ? ' · 已修改' : ' · 展开核对' }}</summary>
        <label class="bbs-modal-field">
          <span class="bbs-modal-label">{{ parent.label }}内容</span>
          <textarea v-model="parent.text" class="bbs-input bbs-modal-textarea" rows="6"></textarea>
        </label>
        <button v-if="parent.text !== parent.original" type="button" class="bbs-btn bbs-btn-sm" @click="parent.text = parent.original">撤销本条修改</button>
      </details>
    </div>
    <template #footer>
      <button class="bbs-btn" type="button" @click="cancelEdit">取消</button>
      <button class="bbs-btn bbs-btn-primary" type="button" @click="saveEdit">{{ changedParents.length ? `保存（含 ${changedParents.length} 条上层总结）` : '保存' }}</button>
    </template>
  </ModalShell>
</template>

<style scoped>
/* 长总结只滚动编辑区，让标题和操作键始终可见。留出输入框的焦点描边。 */
.bbs-summary-editor {
  display: flex;
  flex-direction: column;
  gap: inherit;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  margin: -6px;
  padding: 6px;
}
.bbs-summary-editor > * { flex: 0 0 auto; }
/* 起止时间:两个输入框并排,各占一半 */
.bbs-time-pair {
  display: flex;
  flex-direction: row;
  gap: 10px;
}
.bbs-time-col {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
/* 编辑已被总结收纳的节点时的提醒 */
.bbs-nested-hint {
  margin: 0;
  color: var(--bbs-ink-soft);
}
.bbs-related-summary {
  border-top: 1px solid var(--bbs-line);
  padding-top: 10px;
}
.bbs-related-summary summary {
  font-size: 13px;
  color: var(--bbs-ink-soft);
  cursor: pointer;
}
.bbs-related-summary[open] summary { margin-bottom: 10px; }
.bbs-modal-textarea {
  resize: vertical;
  min-height: 120px;
  line-height: 1.6;
  font-family: var(--bbs-font-sans);
}
/* 编辑框下的字数:右对齐、贴着输入框(抵掉弹窗的 14px 间距),只是提示,不变色 */
.bbs-modal .bbs-edit-count {
  margin: -10px 0 0;
  text-align: right;
  font-variant-numeric: tabular-nums;
}
@media (max-width: 640px) {
  .bbs-time-pair { flex-direction: column; }
  .bbs-time-col { width: 100%; }
}
</style>
