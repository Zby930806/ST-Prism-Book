<script setup lang="ts">
/**
 * 摘要页的题头和状态行。
 * 题头：当前聊天的名字、故事走到哪里，下面一条光带是各楼层的记忆（LightBand）。
 * 状态行：记忆状态和两项数量，常驻的「补摘」入口（没有漏摘的楼层时禁用）和「全部重新摘要」入口（还没有摘要时禁用）。
 */
import { batchState, engineState } from '@/memory/engine';
import { compatibilityState, derivedMeta, memory } from '@/memory/store';
import { chatTitle } from '@/st/context';
import { computed } from 'vue';
import LightBand from './LightBand.vue';
import { storyNowLabel } from './labels';
import { useSummaryPage } from './pageCtx';

const page = useSummaryPage();
const { editingBlocked, conversionBusy, pendingGroups, hasLeaf } = page;
const { openBatchConfirm } = page.batch;
const { openRebuild, rebuildProgressView } = page.rebuild;

// 聊天不是响应式：derivedMeta.rev 在切聊天后递增
const title = computed(() => { void derivedMeta.rev; return chatTitle() || '摘要'; });
const now = computed(() => storyNowLabel(derivedMeta.latestStoryTime || memory.state.time));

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
  <header class="bbs-hero">
    <div class="bbs-hero-copy">
      <h1>{{ title }}</h1>
      <p v-if="!editingBlocked && (now || memory.state.location)">故事走到 <b v-if="now">{{ now }}</b><template v-if="now && memory.state.location">，</template>{{ memory.state.location }}</p>
    </div>
    <LightBand v-if="!editingBlocked" />
    <div v-else class="bbs-hero-gap"></div>
  </header>
  <section class="bbs-overview" aria-label="当前聊天概览">
    <p class="bbs-overview-status" :class="{ 'is-protected': editingBlocked }"><b>{{ overviewStatus }}</b><span v-if="!editingBlocked">{{ liveLeafCount }} 条逐楼摘要，{{ memory.summaries.length }} 条总结</span></p>
    <div class="bbs-overview-actions">
      <!-- 补摘入口常驻：没有漏摘的楼层时灰掉，有就显示层数，点开是批量补摘的确认。 -->
      <button
        class="bbs-btn bbs-btn-primary bbs-backfill-btn"
        type="button"
        :disabled="editingBlocked || engineState.running || batchState.running || !pendingGroups.ready.length"
        title="仅处理待补摘的楼层，正常等待和没有正文的楼层不计入"
        @click="openBatchConfirm"
      >{{ !editingBlocked && pendingGroups.ready.length ? `补摘 ${pendingGroups.ready.length} 层` : '补摘' }}</button>
      <button
        class="bbs-btn bbs-rebuild-btn"
        type="button"
        :disabled="editingBlocked || engineState.running || batchState.running || !hasLeaf"
        :title="rebuildTitle"
        @click="openRebuild"
      >全部重新摘要…</button>
    </div>
  </section>
</template>

<style scoped>
/* 题头横向铺满窗口，字和正文左缘对齐 */
.bbs-hero { position: relative; margin: 0 calc(var(--bbs-page-pad) * -1); padding-top: calc(var(--bbs-head-h, 64px) + 28px); }
/* 纸的上沿：一条细线 */
.bbs-hero::after { content: ''; position: absolute; right: var(--bbs-page-pad); bottom: 0; left: var(--bbs-page-pad); height: 0; border-bottom: .5px solid var(--bbs-line-strong); }
.bbs-hero-copy { position: relative; z-index: 2; margin: 0 38% 0 var(--bbs-page-pad); }
.bbs-hero h1 { margin: 0 0 0 -3px; font: 700 50px/1.2 var(--bbs-font-reading); letter-spacing: .06em; color: var(--bbs-title); text-shadow: var(--bbs-title-shadow); overflow-wrap: anywhere; }
.bbs-hero-copy p { margin: 8px 0 0; font-size: 15px; line-height: 1.7; color: var(--bbs-title-soft); text-shadow: var(--bbs-title-shadow); }
.bbs-hero-copy b { font-weight: 600; font-variant-numeric: tabular-nums; color: var(--bbs-title); }
.bbs-hero-gap { height: 118px; }

/* 状态一行 + 两个常驻操作 */
.bbs-overview { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px 24px; margin: 0 0 18px; padding: 18px 0; border-bottom: .5px solid var(--bbs-line); }
.bbs-overview-status { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 14px; margin: 0; font-size: 14px; font-variant-numeric: tabular-nums; color: var(--bbs-ink-muted); }
.bbs-overview-status b { font-size: 17px; font-weight: 600; color: var(--bbs-ink); }
.bbs-overview-status.is-protected b { color: var(--bbs-warning); }
.bbs-overview-actions { display: flex; gap: 8px; }

@media (max-width: 640px) {
  .bbs-hero { padding-top: calc(var(--bbs-head-h, 64px) + 18px); }
  .bbs-hero-copy { margin-right: var(--bbs-page-pad); }
  .bbs-hero h1 { font-size: 40px; }
  .bbs-hero-copy p { margin-top: 4px; font-size: 14px; }
  .bbs-hero-gap { height: 92px; }
  .bbs-overview { gap: 12px; padding: 14px 0 18px; }
  .bbs-overview-status { gap: 0 12px; }
  /* 按钮另起一行，两列等宽 */
  .bbs-overview-actions { flex: 1 1 100%; }
  .bbs-overview-actions .bbs-btn { flex: 1 1 0; min-height: 44px; }
}
</style>
