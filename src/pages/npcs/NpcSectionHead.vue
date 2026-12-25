<script setup lang="ts">
/** NPC 各在场分组的标题行：分组标签，发送哪些内容收在旁边的 ⓘ 里。 */
import InfoTip from '@/components/InfoTip.vue';

defineProps<{
  tag: string;
  tip?: string;
}>();
</script>

<template>
  <div class="bbs-npc-grouphead">
    <span class="bbs-npc-grouptag">{{ tag }}</span>
    <InfoTip v-if="tip" :label="tag" :text="tip" />
  </div>
</template>

<style scoped>
.bbs-npc-grouphead { display: flex; align-items: center; min-width: 0; }
.bbs-npc-grouptag { font-size: 15px; font-weight: 600; line-height: 1.6; color: var(--bbs-ink); }
</style>
