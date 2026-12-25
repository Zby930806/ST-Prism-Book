<script setup lang="ts">
/**
 * 角色页三大块（主角 / 主要角色 / NPC）的标题行：左侧二级标题、说明（ⓘ）和状态标记，右侧计数等次要信息。
 */
import InfoTip from '@/components/InfoTip.vue';

defineProps<{
  title: string;
  /** 标题行右侧的次要信息（如「显示 3 / 5 位」）；不给时不显示 */
  meta?: string;
  /** 说明，收在标题旁的 ⓘ 里 */
  tip?: string;
  /** 状态标记（警告色，如「未注入正文」） */
  warning?: string;
  /** 二级标题的 id，供区块 aria-labelledby 使用 */
  headingId?: string;
}>();
</script>

<template>
  <div class="bbs-npc-tierhead">
    <h2 :id="headingId">{{ title }}</h2>
    <InfoTip v-if="tip" :label="title" :text="tip" />
    <span v-if="warning" class="bbs-npc-tierwarn">{{ warning }}</span>
    <span v-if="meta" class="bbs-npc-tiermeta" role="status">{{ meta }}</span>
  </div>
</template>

<style scoped>
.bbs-npc-tierhead { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; min-width: 0; }
.bbs-npc-tierhead h2 { margin: 0; font-size: 22px; font-weight: 700; line-height: 1.5; color: var(--bbs-ink); }
.bbs-npc-tierhead > .bbs-tip { margin-left: -1px; }
.bbs-npc-tierwarn { padding: 2px 10px; border-radius: var(--bbs-radius-pill); background: var(--bbs-warning-soft); font-size: 12px; color: var(--bbs-warning); }
.bbs-npc-tiermeta { margin-left: auto; font-size: 13px; font-variant-numeric: tabular-nums; color: var(--bbs-ink-muted); }
</style>
