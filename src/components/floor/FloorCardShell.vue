<script setup lang="ts">
/**
 * 楼层卡片外壳:卡片头(锚点)+ 抽屉。从 FloorPanel.vue 拆出;楼层札记卡片(NotesCard)也可套用,两者头部与抽屉保持一致。
 *
 * - 头部:主区是一个按钮(Enter、空格可展开/收起,读屏播报展开状态);点按头部空白处同样切换。
 *   head 插槽的内容纵向排列(每个子元素一行),需要同行显示的内容请包在一个 span 里。
 *   caret 为 true 时主区右端显示展开箭头。右侧操作键放 actions 插槽,按钮上要写 @click.stop,避免同时触发展开。
 *   主区最小高 32px(手机与触屏 40px),没有操作键时也便于点按。
 * - 抽屉:grid 0fr↔1fr 高度过渡(内容常驻不脱流,无闪烁);收起时 inert,里面的按钮和输入框不会被 Tab 选中。
 * - 外观类:卡片根节点带 .bbs-summary-card .bbs-fp-card,展开时加 .is-expanded;调用方写的 class 合并到根节点。
 */
import Icon from '@/components/Icon.vue';

const props = defineProps<{
  expanded: boolean;
  /** 抽屉的 id(每个 shadow 内唯一,头部 aria-controls 指向它) */
  drawerId: string;
  /** 主区右端显示展开箭头 */
  caret?: boolean;
}>();
const emit = defineEmits<{ (e: 'update:expanded', value: boolean): void }>();

function toggle(): void {
  emit('update:expanded', !props.expanded);
}
</script>

<template>
  <article class="bbs-fp-card" :class="{ 'is-expanded': expanded }">
    <!-- 主区按钮的点击(含键盘 Enter、空格触发的点击)冒泡到头部统一切换;头部空白处也可点 -->
    <header class="bbs-fp-head" @click="toggle">
      <button class="bbs-fp-head-main" type="button" :aria-expanded="expanded" :aria-controls="drawerId">
        <span class="bbs-fp-head-content"><slot name="head" /></span>
        <Icon v-if="caret" name="chevron" class="bbs-fp-caret" :class="{ 'is-open': expanded }" />
      </button>
      <slot name="actions" />
    </header>

    <div class="bbs-fp-drawer" :class="{ 'is-open': expanded }">
      <!-- 收起时 inert:里面的按钮和输入框不会被 Tab 选中,读屏也不读 -->
      <div :id="drawerId" class="bbs-fp-drawer-inner" :inert="!expanded" :aria-hidden="!expanded">
        <div class="bbs-fp-drawer-body">
          <slot />
        </div>
      </div>
    </div>
  </article>
</template>

<style scoped>
/* 一张小纸贴在聊天楼层下面：纸色底、一圈细边。收起时只有一行高 */
.bbs-fp-card { min-width: 0; padding: 8px 8px 8px 16px; border-radius: 18px; background: var(--bbs-bg); box-shadow: inset 0 0 0 .5px var(--bbs-line-strong); }
.bbs-fp-card.is-expanded { padding-bottom: 14px; }

/* 卡片头：左侧主区 + 右侧操作键 */
.bbs-fp-head { display: flex; align-items: center; gap: 2px; cursor: pointer; }
/* 主区按钮：去掉按钮外观，只保留可聚焦与焦点环；纵向撑满头部，点按区域与头部同高 */
.bbs-fp-head-main { display: flex; flex: 1 1 auto; align-items: center; align-self: stretch; gap: 10px; min-width: 0; min-height: var(--bbs-control-h-sm); margin: 0; padding: 0; border: 0; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.bbs-fp-head-content { display: flex; flex: 1 1 auto; flex-direction: column; justify-content: center; gap: 1px; min-width: 0; }
/* 展开箭头：收起时朝右，展开时朝下 */
.bbs-fp-caret { flex: 0 0 auto; margin-right: 6px; font-size: 13px; color: var(--bbs-ink-muted); transform: rotate(-90deg); transition: transform var(--bbs-dur) var(--bbs-ease); }
.bbs-fp-caret.is-open { transform: none; }
.bbs-fp-head:hover .bbs-fp-caret { color: var(--bbs-accent); }
.bbs-fp-head-main:focus-visible { outline: 2px solid var(--bbs-accent); outline-offset: 2px; border-radius: var(--bbs-radius-sm); }

/* 抽屉 */
.bbs-fp-drawer { display: grid; grid-template-rows: 0fr; transition: grid-template-rows var(--bbs-dur) var(--bbs-ease); }
.bbs-fp-drawer.is-open { grid-template-rows: 1fr; }
/* 抽屉向左右外扩、内容再缩回来：裁剪框比内容宽一圈，贴边控件的底色和焦点环不被裁掉 */
.bbs-fp-drawer-inner { min-height: 0; margin: 0 -8px 0 -16px; overflow: hidden; }
.bbs-fp-drawer-body { padding: 8px 16px 6px; opacity: 0; transform: translateY(-8px); transition: opacity var(--bbs-dur) var(--bbs-ease), transform var(--bbs-dur) var(--bbs-ease); }
.bbs-fp-drawer.is-open .bbs-fp-drawer-body { opacity: 1; transform: none; }

@media (max-width: 640px), (pointer: coarse) { .bbs-fp-head-main { min-height: 40px; } }
@media (prefers-reduced-motion: reduce) { .bbs-fp-drawer, .bbs-fp-drawer-body, .bbs-fp-caret { transition: none; } }
</style>
