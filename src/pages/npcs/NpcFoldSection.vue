<script setup lang="ts">
/**
 * 角色页的可折叠区块（生活小档案、信息差）：共享组件 FoldSection 加上本页的区块外框与标题字号。
 * 有条目时标题行带条目数与行尾箭头，内容区收展、收起时 inert；没有条目时整块缩成一行：标题 +「暂无」+ 操作键。
 * 折叠状态由父组件保存（各自的 localStorage 键），这里只发出 toggle。
 */
import FoldSection from '@/components/FoldSection.vue';

const props = defineProps<{
  title: string;
  count: number;
  /** 有条目时才可折叠 */
  foldable: boolean;
  collapsed: boolean;
  /** 说明，收在标题行右侧的 ⓘ 里 */
  tip?: string;
  /** 状态标记（警告色，如「未注入正文」） */
  warning?: string;
}>();
const emit = defineEmits<{ (e: 'toggle'): void }>();
</script>

<template>
  <FoldSection
    :title="title"
    :count="count"
    :foldable="foldable"
    :open="!props.collapsed"
    :tip="tip"
    :warning="warning"
    @update:open="emit('toggle')"
  >
    <template #title><h2 class="bbs-life-title">{{ title }}</h2></template>
    <template v-if="$slots.actions" #actions><slot name="actions" /></template>
    <slot />
  </FoldSection>
</template>

<style scoped>
.bbs-life-title { margin: 0; font-size: 22px; font-weight: 700; line-height: 1.5; color: var(--bbs-ink); }
</style>
