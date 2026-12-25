<script setup lang="ts">
/**
 * 摘要页的折叠入口（「当前局势与计划」「创作规划」）：标题（说明收在旁边的 ⓘ 里）、一行当前状态、右侧箭头。
 * 收着时两个并排，展开的占整行（见 index.vue）。展开后的内容放默认插槽。
 */
import Icon from '@/components/Icon.vue';
import InfoTip from '@/components/InfoTip.vue';

defineProps<{ title: string; line: string; tip?: string }>();
</script>

<template>
  <details class="bbs-reader-row">
    <summary>
      <span class="bbs-reader-title">{{ title }}<InfoTip v-if="tip" :label="title" :text="tip" /><small>{{ line }}</small></span>
      <Icon name="chevron" class="bbs-reader-chevron" />
    </summary>
    <div class="bbs-reader-body"><slot /></div>
  </details>
</template>

<style scoped>
.bbs-reader-row { border-bottom: .5px solid var(--bbs-line); }
.bbs-reader-row > summary { display: flex; align-items: center; gap: 12px; min-height: 72px; padding: 12px 0; list-style: none; cursor: pointer; }
.bbs-reader-row > summary::-webkit-details-marker { display: none; }
.bbs-reader-row > summary:focus-visible { outline: 2px solid var(--bbs-accent); outline-offset: 3px; border-radius: 4px; }
.bbs-reader-title { flex: 1; min-width: 0; font-size: 17px; font-weight: 600; line-height: 1.5; color: var(--bbs-ink); }
.bbs-reader-title small { display: block; margin-top: 2px; overflow: hidden; font-size: 13px; font-weight: 400; white-space: nowrap; text-overflow: ellipsis; color: var(--bbs-ink-muted); }
.bbs-reader-chevron { color: var(--bbs-ink-muted); transform: rotate(-90deg); transition: transform var(--bbs-dur) var(--bbs-ease); }
.bbs-reader-row[open] > summary .bbs-reader-chevron { transform: none; }
.bbs-reader-row > summary:hover .bbs-reader-chevron { color: var(--bbs-accent); }
.bbs-reader-body { padding: 4px 0 30px; }
@media (max-width: 640px) { .bbs-reader-row > summary { min-height: 68px; } }
</style>
