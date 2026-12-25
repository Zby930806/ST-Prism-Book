<script setup lang="ts">
/**
 * 未摘要楼层：批量补摘进行中的进度条，以及尚未摘要的楼层与分页。连续的楼层合成一段（中间没有别的 AI 楼，
 * 番外楼不打断）：单层点击直接补摘那一楼，多层的一段打开批量补摘确认、只补这一段。概览补摘处理到期或本次已失败的楼层。正常等待的楼层仍能提前摘。
 * 清洗后没有故事正文的楼层（只有状态栏、时间标签、思考或旁注）无法摘要，单独列出并提供「标为番外」。
 */
import InfoTip from '@/components/InfoTip.vue';
import { apiSettings, normalizeSummaryDelay } from '@/api/settings';
import { batchState, cancelBatchBackfill, engineState, floorBackfillState, isAiFloor, setFloorOmit, summarizeFloor } from '@/memory/engine';
import { derivedMeta } from '@/memory/store';
import { getContext } from '@/st/context';
import { toast } from '@/st/toast';
import { computed, ref, watch } from 'vue';
import SummaryPager from './SummaryPager.vue';
import { useSummaryPage } from './pageCtx';
import { pendingRanges, type PendingRange } from './spectrum';
import { arrayPage, PENDING_PAGE_SIZE } from './view';

const page = useSummaryPage();
const { pendingFloors, pendingGroups, allowMemoryEdit } = page;
const { batchEta, openBatchConfirm } = page.batch;

// 最近几条回复没有摘要是正常的：说明什么时候写，免得被当成漏摘
const waitingTip = computed(() => {
  const delay = normalizeSummaryDelay(apiSettings.summaryDelayFloors);
  return (delay ? `已设置「延后摘要」（延后 ${delay} 条回复），到时自动摘要。` : '下一次发送消息时自动摘要。') + '也可以现在提前摘。';
});

const bodyless = computed(() => pendingGroups.value.bodyless);
const waiting = computed(() => pendingGroups.value.waiting);
// 新的段在前，与原来楼层号的顺序一致
const ranges = computed(() => {
  void derivedMeta.rev;
  const chat = getContext()?.chat ?? [];
  const aiFloors: number[] = [];
  chat.forEach((message, index) => { if (isAiFloor(message)) aiFloors.push(index); });
  return pendingRanges(pendingGroups.value.ready, aiFloors).reverse();
});
const pendingPage = ref(1);
const pendingWindow = computed(() => arrayPage(ranges.value, pendingPage.value, PENDING_PAGE_SIZE));
watch(() => pendingWindow.value.page, p => { pendingPage.value = p; });
page.onReset(() => { pendingPage.value = 1; });

// 进度条宽度：已完成 / 总数（全部重新摘要继续时，加上这次开始之前已完成的楼层）
const batchDone = computed(() => batchState.priorDone + batchState.done);
const batchTotal = computed(() => batchState.priorDone + batchState.total);
const batchPercent = computed(() => (batchTotal.value ? Math.min(100, Math.round((batchDone.value / batchTotal.value) * 100)) : 0));
const summarizingFloor = computed<number | null>(() => {
  // derivedMeta.rev 让切聊天后的 computed 重新核对当前 chatId。
  void derivedMeta.rev;
  const chatId = getContext()?.getCurrentChatId?.() ?? '';
  return floorBackfillState.running && floorBackfillState.chatId === chatId
    ? floorBackfillState.floor
    : null;
});
function summarizeOne(floor: number) {
  if (!allowMemoryEdit()) return;
  if (engineState.running || summarizingFloor.value !== null) return;
  // 任务状态由 engine 的 floorBackfillState 维护；页面卸载/重开不会丢失。
  void summarizeFloor(floor);
}
const rangeName = (range: PendingRange) => range.floors.length > 1 ? `#${range.first}–#${range.last}` : `#${range.first}`;
function openRange(range: PendingRange) {
  if (range.floors.length === 1) { summarizeOne(range.first); return; }
  openBatchConfirm(range.floors);
}
// 标为番外:这一楼不再参与摘要、总结和注入(可在楼层面板取消番外)
const omitting = ref<number | null>(null);
async function markOmit(floor: number) {
  if (!allowMemoryEdit() || engineState.running || omitting.value !== null) return;
  omitting.value = floor;
  try {
    await setFloorOmit(floor, true);
    if (engineState.lastError && getContext()?.chat?.[floor]?.extra?.bbs_omit !== true) toast(engineState.lastError, 'error');
    else toast(`楼层 #${floor} 已标为番外，不再参与摘要、总结和注入。`, 'success');
  } finally {
    omitting.value = null;
  }
}
</script>

<template>
  <div v-if="batchState.running" class="bbs-pending bbs-job-progress" role="status" aria-live="polite">
    <div class="bbs-batch-progress">
      <span class="bbs-spin"></span>
      <span class="bbs-batch-count">{{ batchState.mode === 'rebuild' ? '正在全部重新摘要' : '正在补摘' }} {{ batchDone }}/{{ batchTotal }}</span>
      <span v-if="batchState.lite && batchState.stage" class="bbs-batch-stage">{{ batchState.stage === 'lite' ? '较早楼层合并摘要' : '逐层摘要' }}</span>
      <span v-if="batchEta" class="bbs-batch-eta">{{ batchEta }}</span>
      <button class="bbs-btn bbs-btn-sm bbs-batch-cancel" type="button" :disabled="batchState.cancelRequested" @click="cancelBatchBackfill">
        {{ batchState.cancelRequested ? '停止中…' : '取消' }}
      </button>
    </div>
    <div class="bbs-batch-bar" aria-hidden="true"><i :style="{ width: batchPercent + '%' }"></i></div>
  </div>

  <!-- 正常等待、待补摘和缺正文分开列出。 -->
  <section v-if="pendingFloors.length" class="bbs-pending bbs-backfill" aria-label="未摘要楼层">
    <p class="bbs-pending-label">未摘要楼层 <b>{{ pendingFloors.length }}</b></p>
    <div v-if="ranges.length" class="bbs-pending-group">
      <p class="bbs-backfill-label">待补摘</p>
      <div class="bbs-pending-chips">
        <button
          v-for="range in pendingWindow.items"
          :key="range.first"
          class="bbs-pending-chip"
          type="button"
          :disabled="engineState.running || summarizingFloor !== null || batchState.running"
          :title="range.floors.length > 1 ? `补摘楼层 ${rangeName(range)}，共 ${range.floors.length} 层` : `给楼层 ${rangeName(range)} 生成摘要`"
          :aria-label="range.floors.length > 1 ? `补摘楼层 ${rangeName(range)}，共 ${range.floors.length} 层` : `给楼层 ${rangeName(range)} 生成摘要`"
          @click="openRange(range)"
        >
          <span v-if="summarizingFloor !== null && range.floors.includes(summarizingFloor)" class="bbs-spin"></span>
          <template v-else>{{ rangeName(range) }}<small v-if="range.floors.length > 1" class="bbs-pending-count">{{ range.floors.length }} 层</small></template>
        </button>
      </div>
    </div>
    <div v-if="waiting.length" class="bbs-pending-group">
      <p class="bbs-backfill-label">正常等待<InfoTip label="正常等待" :text="waitingTip" /></p>
      <div class="bbs-pending-chips">
        <button v-for="floor in waiting" :key="floor" type="button" class="bbs-pending-chip bbs-waiting-chip"
          :title="`提前摘要楼层 #${floor}`" :aria-label="`提前摘要楼层 #${floor}`" :disabled="engineState.running || summarizingFloor !== null || batchState.running"
          @click="summarizeOne(floor)">#{{ floor }}</button>
        <button class="bbs-btn bbs-btn-sm" type="button" :disabled="engineState.running || batchState.running"
          @click="openBatchConfirm('all')">全部补摘（含等待）</button>
      </div>
    </div>
    <div v-if="bodyless.length" class="bbs-pending-bodyless">
      <p class="bbs-backfill-label">没有正文，会拦截生成<InfoTip label="没有正文的楼层" text="清洗后没有故事正文（只有状态栏、时间标签、思考或旁注），无法摘要。可编辑正文、删除这一楼，或标为番外跳过。" /></p>
      <div class="bbs-pending-chips">
        <span v-for="floor in bodyless" :key="floor" class="bbs-pending-bodyless-item">
          <span class="bbs-pending-bodyless-floor">#{{ floor }}</span>
          <button
            class="bbs-btn bbs-btn-sm"
            type="button"
            :disabled="engineState.running || batchState.running || omitting !== null"
            :aria-label="`把楼层 #${floor} 标为番外`"
            @click="markOmit(floor)"
          >{{ omitting === floor ? '处理中…' : '标为番外' }}</button>
        </span>
      </div>
    </div>
  </section>

  <SummaryPager :page="pendingWindow.page" :total="pendingWindow.total" :size="PENDING_PAGE_SIZE" label="待补摘楼层段" @update:page="pendingPage = $event" />
</template>

<style scoped>
/* 一行排开：标题和数量、待补摘的楼层、正常等待的楼层，放不下就整组折行 */
.bbs-pending { display: flex; flex-flow: row wrap; align-items: center; gap: 8px 14px; padding: 0 0 18px; border-bottom: .5px solid var(--bbs-line); }
.bbs-pending + .bbs-pending { padding-top: 18px; }
.bbs-pending-label { margin: 0; font-size: 14px; font-weight: 600; color: var(--bbs-ink); }
.bbs-pending-label b { margin-left: 4px; font-weight: 600; font-variant-numeric: tabular-nums; color: var(--bbs-accent); }
.bbs-backfill-label { display: inline-flex; align-items: center; margin: 0; font-size: 13px; line-height: 1.7; color: var(--bbs-ink-muted); }
.bbs-pending-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.bbs-pending-chip { display: inline-flex; align-items: center; justify-content: center; min-width: 44px; min-height: var(--bbs-control-h-sm); padding: 0 14px; border: 0; border-radius: var(--bbs-radius-pill); background: var(--bbs-tint); color: var(--bbs-ink); font-size: 13px; font-weight: 500; font-variant-numeric: tabular-nums; cursor: pointer; }
.bbs-pending-chip:hover:not(:disabled) { background: var(--bbs-fill); color: var(--bbs-accent-ink); }
.bbs-pending-chip:disabled { opacity: .55; }
/* 多层的一段：楼层范围后跟层数 */
.bbs-pending-count { margin-left: 8px; font-size: 12px; color: var(--bbs-ink-muted); }
.bbs-pending-chip:hover:not(:disabled) .bbs-pending-count { color: inherit; }
/* 名称和它后面的楼层号是一组，折行时一起走；没有故事正文的楼层（楼层号 + 「标为番外」）另起一行 */
.bbs-pending-group, .bbs-pending-bodyless { display: flex; flex-flow: row wrap; align-items: center; gap: 8px 14px; min-width: 0; max-width: 100%; }
.bbs-pending-bodyless { flex: 1 1 100%; }
.bbs-pending-bodyless-item { display: inline-flex; align-items: center; gap: 8px; margin-right: 6px; }
.bbs-pending-bodyless-floor { font-size: 13px; font-weight: 600; font-variant-numeric: tabular-nums; color: var(--bbs-ink); }

/* 批量进行中：旋转环、进度、剩余时间、取消，下方一条细进度条 */
.bbs-job-progress { display: block; padding-bottom: 20px; }
.bbs-batch-progress { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 10px; font-size: 14px; font-variant-numeric: tabular-nums; }
.bbs-batch-count { font-weight: 600; color: var(--bbs-ink); }
.bbs-batch-eta, .bbs-batch-stage { font-size: 13px; color: var(--bbs-ink-muted); }
.bbs-batch-cancel { margin-left: auto; }
.bbs-batch-bar { height: 4px; margin-top: 12px; overflow: hidden; border-radius: var(--bbs-radius-pill); background: var(--bbs-track); }
.bbs-batch-bar > i { display: block; height: 100%; border-radius: inherit; background: var(--bbs-fill); transition: width var(--bbs-dur) var(--bbs-ease); }
@media (max-width: 640px) { .bbs-pending-label { flex-basis: 100%; } }
</style>
