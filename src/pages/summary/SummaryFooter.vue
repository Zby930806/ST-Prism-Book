<script setup lang="ts">
/**
 * 摘要页页脚：开场时间、导入旧总结、旧记忆兼容状态——不常用的入口收在最下面。
 * 全部重新摘要的入口在页面上方的概览中。导入旧总结第一版只接收粘贴文本 + 从 #0 起的覆盖截止楼层。
 */
import Icon from '@/components/Icon.vue';
import InfoTip from '@/components/InfoTip.vue';
import ModalShell from '@/components/ModalShell.vue';
import { addSummary } from '@/memory/apply';
import { engineState, isAiFloor, syncHiddenNow } from '@/memory/engine';
import { compatibilityState, derivedMeta, memory, recomputeDerived } from '@/memory/store';
import { getContext } from '@/st/context';
import { toast } from '@/st/toast';
import { ref } from 'vue';
import InitialTime from './InitialTime.vue';
import { useSummaryPage } from './pageCtx';

const page = useSummaryPage();
const { editingBlocked, allowMemoryEdit } = page;

/* ---- 导入旧总结 ---- */
const importHistoryOpen = ref(false);
const importHistoryText = ref('');
const importHistoryFloor = ref(0);
const importHistoryMaxFloor = ref(0);

function closeImportHistory() {
  importHistoryOpen.value = false;
}

function openImportHistory() {
  if (!allowMemoryEdit()) return;
  if (memory.summaries.some(s => s.imported)) {
    toast('当前聊天已导入过旧总结，可直接编辑，或删除后重新导入。', 'warning');
    return;
  }
  const chat = getContext()?.chat ?? [];
  let lastAi = -1;
  for (let i = chat.length - 1; i >= 0; i--) {
    if (isAiFloor(chat[i])) { lastAi = i; break; }
  }
  if (lastAi < 0) {
    toast('当前聊天还没有 AI 回复，没有可覆盖的楼层。', 'warning');
    return;
  }
  importHistoryText.value = '';
  importHistoryMaxFloor.value = lastAi;
  importHistoryFloor.value = lastAi;
  importHistoryOpen.value = true;
}

async function saveImportedHistory() {
  if (!allowMemoryEdit()) return;
  const text = importHistoryText.value.trim();
  const floor = Number(importHistoryFloor.value);
  if (!text) {
    toast('请先粘贴旧总结的内容。', 'warning');
    return;
  }
  if (!Number.isInteger(floor) || floor < 0 || floor > importHistoryMaxFloor.value) {
    toast(`截止楼层需在 #0 – #${importHistoryMaxFloor.value} 之间。`, 'warning');
    return;
  }
  const chat = getContext()?.chat ?? [];
  if (!isAiFloor(chat[floor])) {
    toast('截止楼层需选择一条 AI 回复，以免隐藏尚未回复的用户消息。', 'warning');
    return;
  }
  if (memory.summaries.some(s => s.imported)) {
    toast('当前聊天已有导入的旧总结。', 'warning');
    return;
  }
  // 不静默覆盖棱镜宝书已经做过的逐楼摘要：重叠时两套叙事会同时进入上下文，应由用户先处理边界。
  const overlap = derivedMeta.leaves.some(l => !l.stale && l.msgIndex <= floor);
  if (overlap) {
    toast('该范围内已有棱镜宝书的摘要。请将截止楼层前移，或先删除重叠的摘要。', 'warning');
    return;
  }

  const existingTimes = [
    ...memory.summaries.map(s => s.createdAt),
    ...derivedMeta.leaves.filter(l => !l.stale).map(l => l.createdAt),
  ].filter(Number.isFinite);
  const createdAt = (existingTimes.length ? Math.min(...existingTimes) : Date.now()) - 1;
  addSummary({
    text,
    level: 2,
    auto: false,
    childIds: [],
    imported: true,
    importedFloorStart: 0,
    importedFloorEnd: floor,
    createdAt,
  });
  closeImportHistory();
  recomputeDerived();
  await syncHiddenNow(true);
  toast(`已导入旧总结，覆盖 #0 – #${floor}。`, 'success');
}

page.onCloseEditors(closeImportHistory);
page.onReset(closeImportHistory);
</script>

<template>
  <footer class="bbs-summary-footer" aria-label="更多">
    <InitialTime />
    <div class="bbs-disclosure-row">
      <span>旧总结<InfoTip label="导入旧总结" text="使用棱镜宝书之前，写在世界书等处的剧情总结，可以作为一条总结导入。只导入文字，不生成物品、计划或角色状态。" /></span>
      <button class="bbs-btn bbs-btn-sm" type="button" :disabled="engineState.running || editingBlocked" @click="openImportHistory"><Icon name="download" />导入旧总结…</button>
    </div>
    <div v-if="compatibilityState.mode === 'ready'" class="bbs-disclosure-row bbs-compat-ready">
      <span>旧记忆兼容<InfoTip label="旧记忆兼容" :text="`旧版的摘要和总结按原格式读取，升级后不需要重新摘要。上次检查：逐楼摘要 ${compatibilityState.leaves} 条，总结 ${compatibilityState.summaries} 条。`" /></span>
      <span class="bbs-disclosure-meta">正常</span>
    </div>
  </footer>

  <!-- ===== 导入旧总结弹窗 ===== -->
  <ModalShell v-if="!editingBlocked" :open="importHistoryOpen" title="导入旧总结" @close="closeImportHistory">
    <label class="bbs-modal-field">
      <span class="bbs-modal-label">旧总结内容</span>
      <textarea
        v-model="importHistoryText"
        class="bbs-input bbs-modal-textarea"
        rows="10"
        placeholder="粘贴按时间顺序整理好的旧剧情总结…"
      ></textarea>
    </label>
    <label class="bbs-modal-field">
      <span class="bbs-modal-label">覆盖到哪一层（含）<InfoTip label="覆盖到哪一层" :text="`导入的内容代表从 #0 到这一层的剧情，这些楼层不会再补摘。填写 AI 回复的楼层号，最后一条是 #${importHistoryMaxFloor}。`" /></span>
      <input
        v-model.number="importHistoryFloor"
        class="bbs-input"
        type="number"
        min="0"
        :max="importHistoryMaxFloor"
        aria-label="覆盖到哪一层（含）"
      />
    </label>
    <p class="bbs-field-hint bbs-import-warning">
      导入后请关闭世界书里原有的总结条目，避免重复注入。
    </p>
    <template #footer>
      <button class="bbs-btn" type="button" @click="closeImportHistory">取消</button>
      <button class="bbs-btn bbs-btn-primary" type="button" :disabled="!importHistoryText.trim()" @click="saveImportedHistory">导入</button>
    </template>
  </ModalShell>
</template>

<style scoped>
/* 开场时间、导入、兼容说明这些不常用的入口收在最下面，一项一行。 */
.bbs-summary-footer { margin-top: 36px; border-top: .5px solid var(--bbs-line-strong); }
.bbs-summary-footer > :deep(*) { border-bottom: .5px solid var(--bbs-line); }
.bbs-summary-footer > :deep(details[open]) { padding-bottom: 14px; }

/* 导入旧总结弹窗 */
.bbs-import-warning { margin: 0; color: var(--bbs-warning); }
.bbs-modal-textarea { min-height: 120px; line-height: 1.6; }
</style>
