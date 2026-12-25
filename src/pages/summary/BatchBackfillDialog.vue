<script setup lang="ts">
/**
 * 批量补摘确认弹窗：待补摘较多时可选「较早楼层合并摘要」，按当前数字显示请求次数。
 * 由概览的「补摘」打开时跳过正常等待，选择「全部补摘」则包括等待；由「未摘要楼层」里的一段打开时只补这一段。
 */
import InfoTip from '@/components/InfoTip.vue';
import ModalShell from '@/components/ModalShell.vue';
import SegmentedControl from '@/components/SegmentedControl.vue';
import { computed } from 'vue';
import { useSummaryPage } from './pageCtx';

const BATCH_MODE_OPTIONS: { value: 'lite' | 'full'; label: string }[] = [
  { value: 'lite', label: '较早楼层合并摘要' },
  { value: 'full', label: '全部逐层摘要' },
];

const page = useSummaryPage();
const { editingBlocked } = page;
const { batchConfirmOpen, batchScope, includeWaiting, batchFloors, batchCanMerge, batchMode, batchRecentInput, batchGroupInput, batchLiteText, runBatchBackfill } = page.batch;
const scopeLabel = computed(() => {
  const floors = batchFloors.value;
  if (!batchScope.value || !floors.length) return '';
  return floors.length > 1 ? `#${floors[0]}–#${floors[floors.length - 1]}` : `#${floors[0]}`;
});
</script>

<template>
  <ModalShell v-if="!editingBlocked" :open="batchConfirmOpen" :title="scopeLabel ? '补摘这一段' : '批量补摘'" tip="按楼层顺序处理，可以随时取消，当前一步完成后停止。摘要达到数量时按设置合并为总结。" class="bbs-batch-modal" @close="batchConfirmOpen = false">
    <p class="bbs-field-hint bbs-batch-plan">将补摘 {{ scopeLabel ? `${scopeLabel} 的 ` : '' }}{{ batchFloors.length }} 层{{ scopeLabel ? '' : includeWaiting ? '（包含正常等待）' : '（跳过正常等待）' }}<template v-if="!batchCanMerge || batchMode === 'full'">，共 {{ batchFloors.length }} 次请求</template>。</p>
    <template v-if="batchCanMerge">
      <SegmentedControl v-model="batchMode" class="bbs-batch-toggle" :options="BATCH_MODE_OPTIONS" label="补摘方式" block />
      <template v-if="batchMode === 'lite'">
        <p class="bbs-field-hint bbs-batch-plan" role="status">{{ batchLiteText }}</p>
        <div class="bbs-batch-params">
          <label class="bbs-modal-field">
            <span class="bbs-modal-label">逐层摘要的最近楼层数</span>
            <input v-model.number="batchRecentInput" class="bbs-input" type="number" min="0" step="1" />
          </label>
          <label class="bbs-modal-field">
            <span class="bbs-modal-label">每次合并的楼层数（1–30）<InfoTip label="每次合并的楼层数" text="一组没有写全时，先保存写好的楼层，其余对半拆开重试，拆到一层时改为逐层摘要。" /></span>
            <input v-model.number="batchGroupInput" class="bbs-input" type="number" min="1" max="30" step="1" aria-label="每次合并的楼层数（1–30）" />
          </label>
        </div>
      </template>
    </template>
    <template #footer>
      <button class="bbs-btn" type="button" @click="batchConfirmOpen = false">取消</button>
      <button class="bbs-btn bbs-btn-primary" type="button" @click="runBatchBackfill">开始补摘</button>
    </template>
  </ModalShell>
</template>

<style scoped>
/* 批量补摘确认弹窗：方式切换、计划说明、两个数字并排（间隔由弹窗统一给） */
.bbs-batch-plan { color: var(--bbs-ink); }
.bbs-batch-params { display: flex; gap: 12px; }
.bbs-batch-params .bbs-modal-field { flex: 1 1 0; min-width: 0; }
@media (max-width: 640px) { .bbs-batch-params { flex-direction: column; } }
</style>
