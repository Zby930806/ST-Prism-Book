<script setup lang="ts">
/** 各页页头：标题落在题头的景上，说明收在旁边的 ⓘ 里，操作放右侧。 */
import InfoTip from './InfoTip.vue';
defineProps<{ title: string; tip?: string }>();
</script>
<template>
  <header class="prism-page-header">
    <div class="prism-page-heading">
      <h1 class="prism-page-title">{{ title }}</h1>
      <InfoTip v-if="tip" :label="title" :text="tip" />
    </div>
    <div v-if="$slots.actions" class="prism-page-actions"><slot name="actions" /></div>
  </header>
</template>
<style scoped>
.prism-page-header { display: flex; justify-content: space-between; align-items: flex-end; gap: 20px; min-width: 0; min-height: calc(var(--bbs-head-h, 64px) + 112px); margin: 0 0 26px; padding-top: calc(var(--bbs-head-h, 64px) + 20px); }
.prism-page-heading { display: flex; align-items: center; gap: 4px; min-width: 0; }
.prism-page-title { margin: 0; font-size: var(--bbs-fs-page); font-weight: 700; line-height: 1.2; letter-spacing: .01em; color: var(--bbs-title); text-shadow: var(--bbs-title-shadow); }
.prism-page-heading :deep(.bbs-tip) { color: var(--bbs-title-soft); }
.prism-page-actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 8px; flex-shrink: 0; max-width: 60%; }
/* 景上的次要按钮用磨砂的底色，浅底按钮在壁纸上看不清 */
.prism-page-actions :deep(:is(.bbs-btn:not(.bbs-btn-primary), .bbs-btn:disabled)) { background: var(--bbs-glass); color: var(--bbs-glass-ink); box-shadow: var(--bbs-glass-edge); }
.prism-page-actions :deep(.bbs-btn:not(.bbs-btn-primary):hover) { background: var(--bbs-glass-on); }
@media (max-width: 640px) {
  .prism-page-header { flex-wrap: wrap; gap: 10px 12px; min-height: calc(var(--bbs-head-h, 64px) + 106px); margin-bottom: 18px; padding-top: calc(var(--bbs-head-h, 64px) + 16px); }
  .prism-page-actions { max-width: 100%; justify-content: flex-start; }
}
</style>
