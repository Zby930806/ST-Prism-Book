<script setup lang="ts">
/**
 * 角色卡外壳：名字、性别/年龄小标签、右侧操作（actions 插槽）、字段表。名册角色卡（NpcCard）与主角卡共用。
 * 名字与小标签在左侧一块内换行，操作键始终与名字同一行靠右（手机上也不单独占一行）。
 * 字段标签一律用次要色；只有值需要提示时着色（如「跟主角在一起」）。
 * fields 为 null 时不显示字段表，改为显示 hint（若有）。
 * footer 插槽是字段表下方的一行（档案缺项），below 插槽放在最下方（对主角的了解）。
 */
import { computed } from 'vue';
import type { CardChip, CardField } from './npcView';

const props = defineProps<{
  name: string;
  chips?: CardChip[];
  fields: CardField[] | null;
  hint?: string;
  variant: 'protagonist' | 'main' | 'present' | 'nearby' | 'absent';
}>();

const cardClass = computed(() => {
  switch (props.variant) {
    case 'protagonist': return 'bbs-protagonist';
    case 'main': return 'is-present is-main';
    case 'present': return 'is-present';
    case 'nearby': return 'is-nearby';
    default: return 'is-absent';
  }
});
</script>

<template>
  <article class="bbs-npc" :class="cardClass">
    <div class="bbs-npc-body">
      <div class="bbs-npc-head">
        <div class="bbs-npc-id">
          <span class="bbs-npc-name" :title="name">{{ name }}</span>
          <span v-if="chips?.length" class="bbs-npc-chips"><span v-for="(chip, i) in chips" :key="i" class="bbs-npc-gender" :title="chip.title">{{ chip.text }}</span></span>
        </div>
        <span class="bbs-npc-acts"><slot name="actions" /></span>
      </div>
      <dl v-if="fields" class="bbs-npc-fields">
        <div v-for="f in fields" :key="f.key" class="bbs-npc-field" :class="f.cls">
          <dt :title="f.labelTitle">{{ f.label }}</dt>
          <dd :class="f.ddClass">{{ f.value }}</dd>
        </div>
      </dl>
      <p v-else-if="hint" class="bbs-npc-mainhint">{{ hint }}</p>
      <div v-if="$slots.footer" class="bbs-npc-foot"><slot name="footer" /></div>
      <div v-if="$slots.below" class="bbs-npc-below"><slot name="below" /></div>
    </div>
  </article>
</template>

<style scoped>
/* 一个人一条：名字当小标题，上面一条细线，不画框。主角的名字大一号；不在场的压暗。 */
.bbs-npc { min-width: 0; padding: 22px 0 26px; border-top: .5px solid var(--bbs-line); }
.bbs-npc-body { min-width: 0; }
/* 名字一块可换行，操作键不换行、贴右；名字只有一行时与按钮垂直居中。 */
.bbs-npc-head { display: flex; align-items: flex-start; gap: 8px; margin-bottom: 8px; }
.bbs-npc-id { display: flex; flex: 1 1 auto; flex-wrap: wrap; align-items: center; gap: 2px 12px; min-width: 0; min-height: var(--bbs-icon-btn); }
.bbs-npc-name { min-width: 0; max-width: 100%; font: 600 21px/1.45 var(--bbs-font-reading); letter-spacing: .02em; overflow-wrap: anywhere; }
.bbs-protagonist .bbs-npc-name { font-size: 26px; }
.bbs-npc.is-absent .bbs-npc-name { color: var(--bbs-ink-soft); }
.bbs-npc-chips { display: inline-flex; flex-wrap: wrap; gap: 2px 12px; min-width: 0; }
.bbs-npc-gender { max-width: 100%; font-size: 13px; color: var(--bbs-ink-muted); overflow-wrap: anywhere; }
.bbs-npc-acts { display: inline-flex; flex-shrink: 0; align-items: center; gap: 2px; margin: 0 -10px 0 auto; }
/* 字段表：标签一列按最宽的那个对齐 */
.bbs-npc-fields { display: grid; grid-template-columns: minmax(40px, max-content) minmax(0, 1fr); gap: 6px 16px; align-items: baseline; margin: 0; }
.bbs-npc-field { display: contents; }
.bbs-npc-field dt { font-size: 13px; line-height: 1.7; color: var(--bbs-ink-muted); }
.bbs-npc-field dd { min-width: 0; margin: 0; font-size: 14.5px; line-height: 1.75; color: var(--bbs-ink-soft); overflow-wrap: anywhere; white-space: pre-wrap; }
.bbs-npc-field.f-title dd, .bbs-npc-field.f-rel dd { color: var(--bbs-ink); }
.bbs-npc-field.f-loc dd.is-follow { color: var(--bbs-accent); }
.bbs-npc-field.f-loc dd.is-nowhere { color: var(--bbs-ink-muted); }
.bbs-npc-mainhint { margin: 0; font-size: 13.5px; line-height: 1.75; color: var(--bbs-ink-muted); }
/* 底部一行（如「档案缺：外貌 · 从原文补全」）和折叠的了解记录 */
.bbs-npc-foot { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; margin-top: 10px; }
.bbs-npc-below { margin-top: 10px; }
/* 操作键平时不占眼睛：鼠标停在条目上、或键盘走到时才出现；已打开的星标和随行一直显示，触屏全部显示 */
@media (hover: hover) {
  .bbs-npc-acts > :deep(.bbs-icon-btn:not(.is-active)) { opacity: 0; }
  .bbs-npc:hover .bbs-npc-acts > :deep(.bbs-icon-btn), .bbs-npc-acts:focus-within > :deep(.bbs-icon-btn) { opacity: 1; }
  .bbs-npc:hover .bbs-npc-acts > :deep(.bbs-icon-btn:disabled) { opacity: .45; }
  .bbs-npc-below :deep(.bbs-fold-actions) { opacity: 0; transition: opacity .15s; }
  .bbs-npc:hover .bbs-npc-below :deep(.bbs-fold-actions), .bbs-npc-below:focus-within :deep(.bbs-fold-actions) { opacity: 1; }
}
@media (max-width: 640px) { .bbs-npc { padding: 18px 0 22px; } }
</style>
