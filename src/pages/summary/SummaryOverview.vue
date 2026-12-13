<script setup lang="ts">
/**
 * 摘要页概览：逐楼摘要、总结、正常等待、待补摘四项计数与记忆状态，常驻的「补摘」入口（没有漏摘的楼层时禁用）
 * 和「全部重新摘要」入口（还没有摘要时禁用），下方为楼层光谱。
 */
import Icon from '@/components/Icon.vue';
import { batchState, engineState } from '@/memory/engine';
import { compatibilityState, derivedMeta, memory } from '@/memory/store';
import { computed } from 'vue';
import FloorSpectrum from './FloorSpectrum.vue';
import { useSummaryPage } from './pageCtx';

const page = useSummaryPage();
const { editingBlocked, conversionBusy, pendingGroups, hasLeaf } = page;
const { openBatchConfirm } = page.batch;
const { openRebuild, rebuildProgressView } = page.rebuild;
// 概览仅取当前响应式记忆；兼容报告是历史快照，不参与实时计数。
const liveLeafCount = computed(() => derivedMeta.leaves.filter(leaf => !leaf.stale).length);
const overviewStatus = computed(() => {
  if (conversionBusy.value) return '正在转换';
  if (compatibilityState.mode !== 'ready') return compatibilityState.mode === 'convert' ? '需要转换' : '只读保护';
  if (engineState.running) return '正在处理';
  if (pendingGroups.value.bodyless.length) return '有楼层缺少正文';
  if (pendingGroups.value.ready.length) return '有楼层待补摘';
  return '记忆正常';
});
const rebuildTitle = computed(() => {
  if (!hasLeaf.value) return '还没有摘要';
  const p = rebuildProgressView.value;
  return p && p.next !== null
    ? `上次的全部重新摘要停在 #${p.next}，可以继续或重新开始`
    : '按楼层顺序重新生成已有的摘要和模型记录的状态；中断后可以从停下的楼层继续';
});
</script>

<template>
  <section class="bbs-overview" aria-label="当前聊天概览">
    <dl class="bbs-overview-stats">
      <div><dt>逐楼摘要</dt><dd>{{ editingBlocked ? '—' : liveLeafCount }}</dd></div>
      <div><dt>总结</dt><dd>{{ editingBlocked ? '—' : memory.summaries.length }}</dd></div>
      <div><dt>正常等待</dt><dd>{{ editingBlocked ? '—' : pendingGroups.waiting.length }}</dd></div>
      <div class="bbs-overview-pending" :class="{ 'has-pending': !editingBlocked && pendingGroups.ready.length > 0 }"><dt>待补摘</dt><dd>{{ editingBlocked ? '—' : pendingGroups.ready.length }}</dd></div>
    </dl>
    <div class="bbs-overview-side">
      <span class="bbs-overview-status" :class="{ 'is-protected': editingBlocked }">{{ overviewStatus }}</span>
      <div class="bbs-overview-actions">
        <!-- 补摘入口常驻：没有漏摘的楼层时灰掉，有就显示层数，点开是批量补摘的确认。 -->
        <button
          class="bbs-btn bbs-btn-primary bbs-backfill-btn"
          type="button"
          :disabled="editingBlocked || engineState.running || batchState.running || !pendingGroups.ready.length"
          title="仅处理待补摘的楼层，正常等待和没有正文的楼层不计入"
          @click="openBatchConfirm"
        ><Icon name="plus" />{{ !editingBlocked && pendingGroups.ready.length ? `补摘 ${pendingGroups.ready.length} 层` : '补摘' }}</button>
        <button
          class="bbs-btn bbs-rebuild-btn"
          type="button"
          :disabled="editingBlocked || engineState.running || batchState.running || !hasLeaf"
          :title="rebuildTitle"
          @click="openRebuild"
        >全部重新摘要…</button>
      </div>
    </div>
    <FloorSpectrum v-if="!editingBlocked" class="bbs-overview-spectrum" />
  </section>
</template>

<style scoped>
/* 概览：四项计数一行，状态靠右；楼层光谱另起一行占满宽度。 */
.bbs-overview { display:flex; flex-wrap:wrap; align-items:center; gap:16px; margin:0 0 14px; padding:16px 20px; border:1px solid var(--bbs-line); border-radius:14px; background:var(--bbs-surface); }
.bbs-overview-spectrum { flex:1 1 100%; padding-top:14px; border-top:1px solid var(--bbs-line); }
.bbs-overview-stats { flex:1 1 auto; display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:8px; margin:0; }
.bbs-overview-stats > div { display:flex; flex-direction:column; min-width:0; }
.bbs-overview-stats dd { order:-1; margin:0 0 2px; font:500 26px/1.2 var(--bbs-font-reading); font-variant-numeric:tabular-nums; color:var(--bbs-ink); }
.bbs-overview-stats dt { font-size:12px; color:var(--bbs-ink-muted); }
.bbs-overview-pending.has-pending dd { color:var(--bbs-accent); }
.bbs-overview-status { flex:0 0 auto; display:inline-flex; align-items:center; gap:6px; padding:4px 10px; border-radius:var(--bbs-radius-pill); background:var(--bbs-surface-2); font-size:12px; color:var(--bbs-ink-soft); }
.bbs-overview-status::before { content:''; width:6px; height:6px; border-radius:50%; background:var(--bbs-accent); }
.bbs-overview-status.is-protected { color:var(--bbs-warning); background:var(--bbs-warning-soft); }
.bbs-overview-status.is-protected::before { background:var(--bbs-warning); }
.bbs-overview-side { flex:0 0 auto; display:flex; flex-direction:column; align-items:flex-end; gap:10px; }
/* 补摘为主按钮，全部重新摘要为次要按钮，并排；窄屏时可换行 */
.bbs-overview-actions { display:flex; flex-wrap:wrap; justify-content:flex-end; gap:8px; }
.bbs-backfill-btn,.bbs-rebuild-btn { white-space:nowrap; }
@media(max-width:640px) {
 .bbs-overview { padding:14px 16px; gap:10px; flex-wrap:wrap; }
 .bbs-overview-stats { flex-basis:100%; }
 .bbs-overview-stats dd { font-size:24px; }
 .bbs-overview-side { flex-basis:100%; flex-direction:row; flex-wrap:wrap; align-items:center; justify-content:space-between; }
 /* 窄屏放不下状态和两个按钮：按钮另起一行，两列等宽 */
 .bbs-overview-actions { flex:1 1 100%; display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); }
 .bbs-backfill-btn,.bbs-rebuild-btn { justify-content:center; }
}
</style>
