<script setup lang="ts">
import Icon from '@/components/Icon.vue';
import { pageFocus, takePageFocus, type PageFocusSection } from '@/state/pageFocus';
import { nextTick, ref, watch } from 'vue';

const props = withDefaults(
  defineProps<{
    title: string;
    /** 初始是否展开 */
    open?: boolean;
    /** 跨页定位的名字（见 pageFocus）：被请求时展开、滚动到位，焦点放在标题上 */
    section?: PageFocusSection;
  }>(),
  { open: true },
);

const expanded = ref(props.open);
// 收着的内容先不渲染，第一次展开时才渲染，之后留着：设置页十几张卡片一起渲染，切过去会卡住
const mounted = ref(props.open);
watch(expanded, open => { if (open) mounted.value = true; }, { flush: 'sync' });
const root = ref<HTMLElement | null>(null);
watch(() => pageFocus.section, async () => {
  if (!props.section || !takePageFocus(props.section)) return;
  expanded.value = true;
  await nextTick();
  // 切页时窗口会先回到顶部，等它做完再滚动，否则会被盖掉
  requestAnimationFrame(() => {
    root.value?.scrollIntoView({ block: 'start', behavior: 'auto' });
    root.value?.querySelector('button')?.focus({ preventScroll: true });
  });
}, { immediate: true });

// 用 grid-template-rows 0fr<->1fr 做高度过渡,无需测量 scrollHeight,内容自适应。
</script>

<template>
  <section ref="root" class="bbs-collapsible" :class="{ 'is-open': expanded }">
    <button class="bbs-collapsible-head" type="button" :aria-expanded="expanded" @click="expanded = !expanded">
      <span class="bbs-collapsible-title">{{ title }}</span>
      <Icon name="chevron" class="bbs-collapsible-chevron" />
    </button>
    <div class="bbs-collapsible-outer" :inert="!expanded" :aria-hidden="!expanded">
      <div class="bbs-collapsible-inner">
        <div class="bbs-collapsible-body">
          <slot v-if="mounted" />
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
/* 一行标题加可收展的内容；外框由所在的地方给（设置页一组卡片共用一个面） */
.bbs-collapsible-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; width: 100%; min-height: 58px; padding: 10px 20px; border: 0; background: transparent; color: var(--bbs-ink); font-size: 15px; font-weight: 500; text-align: left; cursor: pointer; }
.bbs-collapsible.is-open > .bbs-collapsible-head { font-weight: 600; }
.bbs-collapsible-head:focus-visible { outline: 2px solid var(--bbs-accent); outline-offset: -3px; border-radius: var(--bbs-radius); }
.bbs-collapsible-title { min-width: 0; overflow-wrap: anywhere; }
.bbs-collapsible-chevron { flex: none; font-size: 18px; color: var(--bbs-ink-muted); transition: transform var(--bbs-dur) var(--bbs-ease); }
.bbs-collapsible-head:hover .bbs-collapsible-chevron { color: var(--bbs-accent); }
/* 用直接子代 > 限定:嵌套 Collapsible 时,外层 .is-open 不得波及内层的 outer/chevron,
   否则内层会被外层钉死在展开态、永远收不起来。 */
.bbs-collapsible.is-open > .bbs-collapsible-head > .bbs-collapsible-chevron { transform: rotate(180deg); }

/* 高度过渡:grid 0fr -> 1fr */
.bbs-collapsible-outer { display: grid; grid-template-rows: 0fr; transition: grid-template-rows var(--bbs-dur) var(--bbs-ease); }
.bbs-collapsible.is-open > .bbs-collapsible-outer { grid-template-rows: 1fr; }
.bbs-collapsible-inner { min-height: 0; overflow: hidden; }
.bbs-collapsible-body { padding: 4px 20px 22px; }
/* 卡片里再折叠一层（召回参数、屏幕悬浮球）：不另画框，和上面的设置行一样排，隔一条细线 */
.bbs-collapsible-body :deep(.bbs-collapsible) { margin-top: 8px; border-top: .5px solid var(--bbs-line); }
.bbs-collapsible-body :deep(.bbs-collapsible > .bbs-collapsible-head) { min-height: 54px; padding: 8px 0; font-size: 14px; }
.bbs-collapsible-body :deep(.bbs-collapsible > .bbs-collapsible-outer .bbs-collapsible-body) { padding: 0 0 6px; }
@media (max-width: 640px) { .bbs-collapsible-head { min-height: 54px; padding: 8px 16px; } .bbs-collapsible-body { padding: 4px 16px 18px; } }
</style>
