<script setup lang="ts">
/**
 * 一条摘要或总结。浏览、搜索、多选三种列表共用这一个样子：左栏是日子（或总结的层级），右栏是正文，条目之间只有细线。
 * 总结左缘有一束光：总结是收窄的七色，二次总结已经收成白光。
 *
 * 插槽：lead（多选的复选框）、context（条目上方的一行）、text（正文，默认原样显示）、default（正文下面的操作）。
 */
import IconButton from '@/components/IconButton.vue';
import { computed, inject } from 'vue';
import { SUMMARY_CTX, type SummaryCtx, type SummaryRow } from './ctx';
import { whenLabel } from './labels';

const props = defineProps<{
  row: SummaryRow;
  /** 收在上层总结里的条目：不能单独删除 */
  child?: boolean;
  /** 上一条是同一天的摘要：日子不再重复，两条之间也不画线 */
  sameDay?: boolean;
  /** 不显示编辑、删除 */
  plain?: boolean;
}>();
const ctx = inject(SUMMARY_CTX) as SummaryCtx;
const when = computed(() => whenLabel(props.row));
const relative = computed(() => ctx.rowRelative(props.row));
const name = computed(() => (props.row.imported ? '导入的旧总结' : props.row.kind === 'comp' ? '总结' : '摘要'));
</script>

<template>
  <article class="bbs-summary-card" :class="[{ 'is-deep': row.level > 0, 'is-child': child, 'is-stale': row.stale, 'is-same-day': sameDay }, row.level > 1 ? 'is-white' : '']">
    <slot name="lead" />
    <div class="bbs-summary-main">
      <slot name="context" />
      <header class="bbs-summary-meta">
        <template v-if="row.kind === 'comp'">
          <span class="bbs-summary-name">{{ ctx.levelLabel(row.level, row.imported) }}</span>
          <span v-if="when.day" class="bbs-summary-day" :title="ctx.rowTime(row)">{{ when.day }}</span>
          <span v-if="when.clock" class="bbs-summary-time">{{ when.clock }}</span>
          <span class="bbs-summary-loc">{{ ctx.floorLabel(row) }}</span>
        </template>
        <template v-else>
          <span v-if="!sameDay && relative" class="bbs-summary-name">{{ relative }}</span>
          <span v-if="!sameDay && when.day" class="bbs-summary-day" :class="{ 'is-alone': !relative }">{{ when.day }}</span>
          <span v-if="when.clock" class="bbs-summary-time">{{ when.clock }}</span>
          <span class="bbs-summary-loc">{{ ctx.floorLabel(row) }}</span>
          <span v-if="row.lite" class="bbs-summary-tag" title="批量补摘时与相邻楼层合并生成，只有摘要和时间，未记录状态">简要</span>
        </template>
        <span v-if="row.stale" class="bbs-summary-tag is-stale">待更新</span>
      </header>
      <div class="bbs-summary-body">
        <p class="bbs-summary-text"><slot name="text">{{ row.text }}</slot></p>
        <slot />
      </div>
      <!-- 操作键:编辑对任何层级开放(结构安全:不改 id、不断链;叶子改完向量索引自动重 embed,
           总结不进向量库、只影响上下文注入);删除仅根行——删深层叶子会级联删整条祖先总结链 -->
      <span v-if="!plain" class="bbs-summary-acts">
        <IconButton icon="edit" :label="`编辑${name}`" @click="ctx.openEdit(row)" />
        <IconButton v-if="!child" icon="trash" tone="danger" :label="row.kind === 'comp' && !row.imported ? '删除总结（下层会重新显示）' : `删除${name}`" @click="ctx.onDelete(row)" />
      </span>
    </div>
  </article>
</template>

<style scoped>
.bbs-summary-card { position: relative; min-width: 0; padding: 30px 0; border-top: .5px solid var(--bbs-line); }
.bbs-summary-card.is-same-day { padding-top: 0; border-top: 0; }

.bbs-summary-main { flex: 1 1 auto; display: grid; grid-template-columns: 148px minmax(0,1fr); column-gap: 40px; align-items: start; min-width: 0; }
.bbs-summary-main > :deep(.bbs-summary-context) { grid-column: 1 / -1; }
.bbs-summary-meta { grid-column: 1; display: flex; flex-direction: column; align-items: flex-start; gap: 4px; min-width: 0; padding-top: 5px; font-size: 13px; line-height: 1.5; font-variant-numeric: tabular-nums; color: var(--bbs-ink-muted); overflow-wrap: anywhere; }
.bbs-summary-body { grid-column: 2; min-width: 0; padding-right: 76px; }

.bbs-summary-name { font-size: 16px; font-weight: 600; line-height: 1.4; color: var(--bbs-ink); }
.bbs-summary-day + .bbs-summary-time { margin-top: 6px; }
/* 没有「昨天」「三天前」这类说法时，日子自己当题目 */
.bbs-summary-day.is-alone { font-size: 15px; font-weight: 600; color: var(--bbs-ink); }
.bbs-summary-time { color: var(--bbs-ink-soft); }
.bbs-summary-tag { padding: 1px 8px; border-radius: var(--bbs-radius-pill); background: var(--bbs-tint); font-size: 12px; color: var(--bbs-ink-soft); }
.bbs-summary-tag.is-stale { background: var(--bbs-warning-soft); color: var(--bbs-warning); }

/* 正文：阅读字号与行距；换行按原文保留 */
.bbs-summary-text { margin: 0; font: 400 17px/1.9 var(--bbs-font-reading); letter-spacing: .01em; color: var(--bbs-ink); white-space: pre-wrap; text-align: justify; text-wrap: pretty; overflow-wrap: anywhere; }
.bbs-summary-card.is-stale .bbs-summary-text { color: var(--bbs-ink-muted); }

/* 操作键平时不占眼睛：鼠标停在条目上、或键盘走到时才出现；触屏一直显示 */
.bbs-summary-acts { position: absolute; top: 26px; right: 0; display: inline-flex; gap: 2px; }
.bbs-summary-card.is-same-day .bbs-summary-acts { top: -4px; }
@media (hover: hover) {
  .bbs-summary-acts { opacity: 0; transition: opacity .15s; }
  .bbs-summary-card:hover .bbs-summary-acts, .bbs-summary-acts:focus-within { opacity: 1; }
}

/* 总结左缘的一束光 */
.bbs-summary-card.is-deep::before { content: ''; position: absolute; top: 36px; bottom: 36px; left: -28px; width: 3px; background: var(--bbs-prism) 0 0 / 100% 100%; }
.bbs-summary-card.is-white::before { background-image: var(--bbs-prism-white); }

@media (max-width: 900px) and (min-width: 641px) {
  .bbs-summary-main { grid-template-columns: 124px minmax(0,1fr); column-gap: 26px; }
  .bbs-summary-card.is-deep::before { left: -18px; }
}
/* 窄屏：日子一行，几点和楼层一行，操作键跟在右边 */
@media (max-width: 640px) {
  .bbs-summary-card { padding: 22px 0 24px; }
  .bbs-summary-card.is-same-day { padding-top: 0; }
  .bbs-summary-main { display: block; position: relative; }
  .bbs-summary-meta { flex-flow: row wrap; align-items: baseline; gap: 2px 12px; margin-bottom: 4px; padding: 0 84px 0 0; }
  .bbs-summary-name { font-size: 17px; }
  /* 有日子时几点另起一行 */
  .bbs-summary-day { flex: 1 0 50%; }
  .bbs-summary-day + .bbs-summary-time { margin-top: 0; }
  .bbs-summary-body { padding-right: 0; }
  .bbs-summary-text { line-height: 1.85; }
  .bbs-summary-acts, .bbs-summary-card.is-same-day .bbs-summary-acts { top: -6px; right: -10px; }
  .bbs-summary-card.is-deep::before { top: 28px; bottom: 26px; left: -14px; }
}
</style>
