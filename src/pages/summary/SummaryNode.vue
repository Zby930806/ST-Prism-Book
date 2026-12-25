<script setup lang="ts">
/** 浏览列表里的一条：父页统一展开并分页，不挂载隐藏后代，不创建递归组件。条目本身见 SummaryCard。 */
import Icon from '@/components/Icon.vue';
import { computed, inject } from 'vue';
import { SUMMARY_CTX, type SummaryCtx } from './ctx';
import { whenLabel } from './labels';
import SummaryCard from './SummaryCard.vue';
import type { TreeRow } from './view';

const props = defineProps<{ item: TreeRow; prev?: TreeRow; next?: TreeRow }>();

const ctx = inject(SUMMARY_CTX) as SummaryCtx;

const node = computed(() => props.item.node);
const row = computed(() => ctx.toRow(node.value, ctx.byId.value));
const childCount = computed(() => ctx.childCount(node.value));
const isExpanded = computed(() => childCount.value > 0 && ctx.expanded.value.has(node.value.id));

const parentId = computed(() => props.item.parentId);
/** 一组合并前的内容，开头写明是哪来的，末尾再放一个「收起」，不用滚回去找 */
const opens = computed(() => !!parentId.value && (!props.prev || props.prev.node.id === parentId.value));
const closes = computed(() => !!parentId.value && !isExpanded.value && (!props.next || props.next.depth < props.item.depth));
function collapse(id: string) {
  ctx.toggleExpand(id);
  ctx.revealNode(id);
}

const sameDay = computed(() => {
  const before = props.prev;
  if (!before || node.value.kind !== 'leaf' || before.node.kind !== 'leaf' || before.parentId !== parentId.value) return false;
  const day = whenLabel(row.value).day;
  return !!day && whenLabel(ctx.toRow(before.node, ctx.byId.value)).day === day;
});
</script>

<template>
  <SummaryCard :row="row" :child="item.depth > 0" :same-day="sameDay" :class="{ 'is-nested': item.depth > 1 }">
    <template v-if="opens && parentId" #context>
      <p class="bbs-summary-context">
        <span>合并前的内容<template v-if="item.depth > 1"> · 第 {{ item.depth }} 层</template></span>
        <button class="bbs-text-btn" type="button" aria-label="回到上层总结" @click="ctx.revealNode(parentId)">回到上层</button>
        <button class="bbs-text-btn" type="button" @click="collapse(parentId)">收起</button>
      </p>
    </template>
    <button
      v-if="childCount"
      class="bbs-text-btn bbs-expand"
      type="button"
      :aria-expanded="isExpanded"
      @click="ctx.toggleExpand(node.id)"
    >
      <Icon name="chevron" class="bbs-expand-caret" :class="{ 'is-open': isExpanded }" />{{ isExpanded ? '收起' : '展开' }}合并的 {{ childCount }} 条
    </button>
    <button v-if="closes && parentId" class="bbs-text-btn bbs-expand" type="button" @click="collapse(parentId)">
      <Icon name="chevron" class="bbs-expand-caret is-up" />收起这一组
    </button>
  </SummaryCard>
</template>

<style scoped>
.bbs-summary-context { display: flex; flex-wrap: wrap; align-items: center; gap: 0 16px; margin: 0 0 10px; font-size: 13px; line-height: 1.6; color: var(--bbs-ink-muted); }
/* 只有字的按钮：高度够点按，不占横向空间 */
.bbs-text-btn { display: inline-flex; align-items: center; gap: 6px; min-height: 36px; padding: 0; border: 0; background: transparent; color: var(--bbs-accent); font-size: 14px; cursor: pointer; }
.bbs-summary-context .bbs-text-btn { font-size: 13px; }
.bbs-text-btn:hover { text-decoration: underline; text-underline-offset: 4px; }
.bbs-expand { margin-top: 12px; }
.bbs-expand + .bbs-expand { margin-left: 20px; }
.bbs-expand-caret { transform: rotate(-90deg); transition: transform var(--bbs-dur) var(--bbs-ease); }
.bbs-expand-caret.is-open { transform: none; }
.bbs-expand-caret.is-up { transform: rotate(180deg); }
/* 合并前的内容：左缘一条细线连成一串，说明它们收在上面那条总结里 */
.is-child::after { content: ''; position: absolute; top: 0; bottom: 0; left: -27px; border-left: 1px solid var(--bbs-line-strong); }
.is-child.is-deep::after { bottom: auto; height: 36px; }
.is-nested::after { left: -21px; }
@media (max-width: 900px) { .is-child::after { left: -17px; } .is-nested::after { left: -13px; } }
@media (max-width: 640px) { .bbs-text-btn { min-height: 40px; } .is-child::after { left: -13px; } .is-nested::after { left: -9px; } }
</style>
