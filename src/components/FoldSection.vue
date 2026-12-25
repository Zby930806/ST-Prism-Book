<script setup lang="ts">
/**
 * 行式折叠区：标题行（标题、条目数、说明 ⓘ、行尾箭头）+ 右侧操作键 + 可收展的内容区。
 * 摘要页「计划 / 悬念」与角色页「生活小档案 / 信息差」共用（审查 V-04 的统一画法）。
 * - 可折叠时：标题是按钮（最小高 44px），其余空白连同行尾箭头也可点，点击发出 update:open；箭头收起朝下、展开朝上。
 * - 不可折叠（默认 count 为 0）时：标题 +「暂无」，不显示箭头和内容区。
 * - 内容区用 grid 0fr/1fr 收展，高度随内容；收起时 inert，Tab 与读屏都不进入。
 * 标题元素可用 title 插槽换成页面自己的标题（插槽内容沿用页面的 scoped 样式）；操作键放 actions 插槽。
 */
import Icon from '@/components/Icon.vue';
import InfoTip from '@/components/InfoTip.vue';
import { computed, useId } from 'vue';

const props = withDefaults(defineProps<{
  title: string;
  /** 条目数，显示在标题旁 */
  count: number;
  /** 是否展开（只在可折叠时起作用；展开状态由页面保存） */
  open: boolean;
  /** 说明，收在标题旁的 ⓘ 里 */
  tip?: string;
  /** 状态标记（警告色，如「未注入正文」），有无条目都显示 */
  warning?: string;
  /** 是否可折叠，默认 count > 0（如信息差只有已结案条目时也要可折叠） */
  foldable?: boolean;
}>(), {
  // 布尔参数不传时 Vue 会当作 false；显式给 undefined 默认值，才能按 count 推断是否可折叠
  foldable: undefined,
});
const emit = defineEmits<{ (e: 'update:open', value: boolean): void }>();

const isFoldable = computed(() => props.foldable ?? props.count > 0);
const bodyId = useId();
</script>

<template>
  <div class="bbs-fold" :class="{ 'is-empty': !isFoldable }">
    <div class="bbs-fold-row">
      <button
        v-if="isFoldable"
        class="bbs-fold-head"
        type="button"
        :aria-expanded="open"
        :aria-controls="bodyId"
        :title="(open ? '收起' : '展开') + title"
        @click="emit('update:open', !open)"
      >
        <slot name="title"><h2 class="bbs-fold-title">{{ title }}</h2></slot>
        <span class="bbs-fold-count">{{ count }}</span>
        <span v-if="warning" class="bbs-fold-warning">{{ warning }}</span>
      </button>
      <div v-else class="bbs-fold-head is-static">
        <slot name="title"><h2 class="bbs-fold-title">{{ title }}</h2></slot>
        <span class="bbs-fold-none">暂无</span>
        <span v-if="warning" class="bbs-fold-warning">{{ warning }}</span>
      </div>
      <InfoTip v-if="tip" class="bbs-fold-tip" :label="title" :text="tip" />
      <!-- 只给鼠标和触屏用：键盘和读屏用上面的标题按钮 -->
      <span v-if="isFoldable" class="bbs-fold-rest" aria-hidden="true" @click="emit('update:open', !open)"><Icon name="chevron" class="bbs-fold-caret" :class="{ 'is-open': open }" /></span>
      <div v-if="$slots.actions" class="bbs-fold-actions"><slot name="actions" /></div>
    </div>
    <!-- grid 1fr↔0fr 收展:高度自适应、无需写死 max-height;reduced-motion 下瞬切 -->
    <div v-if="isFoldable" :id="bodyId" class="bbs-fold-wrap" :class="{ 'is-collapsed': !open }" :inert="!open" :aria-hidden="!open">
      <div class="bbs-fold-inner"><slot /></div>
    </div>
  </div>
</template>

<style scoped>
.bbs-fold { display: flex; flex-direction: column; min-width: 0; }
.bbs-fold-row { display: flex; align-items: center; gap: 4px; min-width: 0; }

/* 标题按钮：标题、条目数；无框透明 */
.bbs-fold-head { display: flex; flex: 0 1 auto; flex-wrap: wrap; align-items: baseline; gap: 8px; min-width: 0; padding: 11px 0; border: 0; background: transparent; color: inherit; text-align: left; cursor: pointer; }
.bbs-fold-head.is-static { cursor: default; }
.bbs-fold-title { margin: 0; font-size: 17px; font-weight: 600; line-height: 1.5; color: var(--bbs-ink); }

/* 条目数：收起时点明藏了多少条 */
.bbs-fold-count, .bbs-fold-none { flex: 0 0 auto; font-size: 14px; font-variant-numeric: tabular-nums; color: var(--bbs-ink-muted); }
.bbs-fold-warning { flex: 0 0 auto; align-self: center; padding: 2px 10px; border-radius: var(--bbs-radius-pill); background: var(--bbs-warning-soft); font-size: 12px; color: var(--bbs-warning); }

/* 标题之后的空白和行尾箭头：收起朝下，展开朝上；悬停或键盘聚焦时变强调色 */
.bbs-fold-rest { display: flex; flex: 1 1 auto; align-items: center; justify-content: flex-end; min-height: 44px; cursor: pointer; }
.bbs-fold-caret { flex: 0 0 auto; color: var(--bbs-ink-muted); transition: transform .2s ease; }
.bbs-fold-caret.is-open { transform: rotate(180deg); }
.bbs-fold-rest:hover .bbs-fold-caret,
.bbs-fold-head:hover ~ .bbs-fold-rest .bbs-fold-caret,
.bbs-fold-head:focus-visible ~ .bbs-fold-rest .bbs-fold-caret { color: var(--bbs-accent); }

.bbs-fold-actions { display: inline-flex; flex: 0 0 auto; align-items: center; gap: 4px; margin-left: auto; }
.bbs-fold-rest + .bbs-fold-actions { margin-left: 8px; }

/* 可收展容器:min-height:0 + overflow:hidden 才能让 0fr 真正压到零高 */
.bbs-fold-wrap { display: grid; grid-template-rows: 1fr; transition: grid-template-rows 0.24s ease; }
.bbs-fold-wrap.is-collapsed { grid-template-rows: 0fr; }
.bbs-fold-inner { min-height: 0; overflow: hidden; }

@media (prefers-reduced-motion: reduce) {
  .bbs-fold-caret, .bbs-fold-wrap { transition: none; }
}
</style>
