<script setup lang="ts">
/**
 * 空状态：一句话（title），默认插槽放一个操作按钮。不放图标，不另写说明。
 * compact：单行紧凑版，用于页面中次要区块，不占大块空白。
 * 样式在 base.css 的 .bbs-empty（记录类页面另见 .bbs-ledger .bbs-empty）。
 */
defineProps<{
  title: string;
  compact?: boolean;
}>();
</script>

<template>
  <div class="bbs-empty" :class="{ 'is-compact': compact }">
    <h3>{{ title }}</h3>
    <slot />
  </div>
</template>
