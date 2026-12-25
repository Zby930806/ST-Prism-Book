<script setup lang="ts">
/**
 * 楼层面板抽屉里的一个分区:标题一行,说明收在标题旁的 ⓘ 里,内容放默认插槽。
 * 变动分组(DeltaGroups)、记录冲突(FloorConflicts)、召回(FloorRecall)共用,三处标题与层级一致。
 */
import InfoTip from '@/components/InfoTip.vue';

defineProps<{
  title: string;
  /** warning:标题用警告色(记录冲突) */
  tone?: 'warning';
  /** 说明,收在标题旁的 ⓘ 里 */
  tip?: string;
  /** 标题下的一行状态(如召回结果) */
  note?: string;
  /** danger:状态用危险色(召回失败) */
  noteTone?: 'danger';
}>();
</script>

<template>
  <section class="bbs-fp-group" :class="tone ? `is-${tone}` : undefined">
    <span class="bbs-fp-gtitle"><span class="bbs-fp-gname">{{ title }}</span><InfoTip v-if="tip" class="bbs-fp-gtip" :label="title" :text="tip" /></span>
    <p v-if="note" class="bbs-fp-recall-status" :class="{ 'is-failed': noteTone === 'danger' }">{{ note }}</p>
    <slot />
  </section>
</template>

<style scoped>
.bbs-fp-group { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.bbs-fp-gtitle { display: flex; align-items: center; min-width: 0; font-size: 14px; font-weight: 600; line-height: 1.7; color: var(--bbs-ink); }
.bbs-fp-group.is-warning .bbs-fp-gname { color: var(--bbs-warning); }
.bbs-fp-gname { min-width: 0; overflow-wrap: anywhere; }
.bbs-fp-recall-status { margin: 0; font-size: 13px; line-height: 1.7; color: var(--bbs-ink-soft); }
.bbs-fp-recall-status.is-failed { color: var(--bbs-danger); }
</style>
