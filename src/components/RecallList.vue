<script setup lang="ts">
/**
 * 召回段落列表:快捷回复栏的召回速览和楼层面板共用。
 */
import type { RecallPeekItem } from '@/memory/vector/recallView';

defineProps<{ items: RecallPeekItem[] }>();
</script>

<template>
  <ol class="bbs-recall-list">
    <li v-for="it in items" :key="it.key">
      <div class="bbs-recall-list-meta">
        <span class="bbs-recall-list-source">{{ it.source }}</span>
        <span v-if="it.storyTime">{{ it.storyTime }}</span>
        <span class="bbs-recall-list-tier" :class="`is-${it.tier}`">{{ it.tierLabel }}</span>
      </div>
      <p class="bbs-recall-list-preview">{{ it.preview }}</p>
    </li>
  </ol>
</template>

<style scoped>
/* 一段一条，之间只有细线 */
.bbs-recall-list { display: flex; flex-direction: column; margin: 0; padding: 0; list-style: none; }
.bbs-recall-list li { padding: 12px 0; }
.bbs-recall-list li + li { border-top: .5px solid var(--bbs-line); }
.bbs-recall-list li:first-child { padding-top: 2px; }
.bbs-recall-list-meta { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 10px; margin-bottom: 4px; font-size: 13px; font-variant-numeric: tabular-nums; color: var(--bbs-ink-muted); }
.bbs-recall-list-source { font-weight: 600; color: var(--bbs-ink); }
.bbs-recall-list-tier { margin-left: auto; padding: 0 8px; border-radius: var(--bbs-radius-pill); background: var(--bbs-tint); font-size: 12px; line-height: 20px; color: var(--bbs-ink-soft); }
.bbs-recall-list-tier.is-full { background: var(--bbs-accent-soft); color: var(--bbs-accent); }
.bbs-recall-list-preview { margin: 0; font-size: 14px; line-height: 1.75; color: var(--bbs-ink); overflow-wrap: anywhere; }
</style>
