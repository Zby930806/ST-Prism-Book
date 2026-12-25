<script setup lang="ts">
import Icon from '@/components/Icon.vue';
import BrandMark from '@/components/BrandMark.vue';
import { useDialogFocus } from '@/composables/useDialogFocus';
import { useBackLayer } from '@/composables/useBackLayer';
import NavBar from '@/components/NavBar.vue';
import FloatingOrb from '@/components/FloatingOrb.vue';
import RecallPeek from '@/components/RecallPeek.vue';
import PrismScene from '@/components/PrismScene.vue';
import UpdateDialog from '@/components/UpdateDialog.vue';
import { hasUpdatePrompt, showUpdateDialogOnce } from '@/memory/update';
import { getPage } from '@/pages/registry';
import { closeBook, cycleTheme, lastOpenedAt, modalHost, THEMES, tone, ui } from '@/state/ui';
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';

// 题首主题按钮:显示「下一个」主题的图标与名,点击即切换到它
const nextTheme = computed(() => {
  const i = THEMES.findIndex(t => t.value === ui.theme);
  return THEMES[(i + 1) % THEMES.length];
});

// 是否窄屏(移动端):用于 nav 'auto' 的方向判定 + 抽屉手势开关。
// matchMedia 变化 Vue 不会自动追踪,用 ref 桥接成响应式。
const isNarrow = window.matchMedia('(max-width: 640px)');
const narrowFlag = ref(isNarrow.matches);
const onMq = (e: MediaQueryListEvent) => (narrowFlag.value = e.matches);
onMounted(() => isNarrow.addEventListener('change', onMq));
onUnmounted(() => isNarrow.removeEventListener('change', onMq));

const navPlacement = computed<'top' | 'bottom'>(() => {
  if (ui.navPosition === 'top') return 'top';
  if (ui.navPosition === 'bottom') return 'bottom';
  return narrowFlag.value ? 'bottom' : 'top';
});

const current = computed(() => getPage(ui.activePage));
const bodyEl = ref<HTMLElement | null>(null);

// 内容往上滚时,题头的「景」慢慢隐进纸色,顶部的渐隐先到位:大标题滚到导航后面之前,那一条已经是纸色,两处字不会叠在一起。
// 直接改这两层的透明度,不经过 Vue、也不改窗口上的变量——那样每滚一下整个窗口都要重算样式
const sceneEl = ref<InstanceType<typeof PrismScene> | null>(null);
const topFadeEl = ref<HTMLElement | null>(null);
const FADE = 170;
let scrolled = 0;
function onScroll() {
  const y = Math.min(FADE, bodyEl.value?.scrollTop ?? 0);
  if (y === scrolled) return;
  scrolled = y;
  if (sceneEl.value?.root) sceneEl.value.root.style.opacity = String(1 - y / FADE);
  // 不降到 0:完全透明的层浏览器会丢掉,第一次露面时要现准备,会停一下
  if (topFadeEl.value) topFadeEl.value.style.opacity = String(Math.max(.004, Math.min(1, y / 44)));
}
watch(() => ui.open, () => { scrolled = 0; });

// 换主题的那一下关掉全部过渡(base.css 的 .is-switching):几百个元素各自渐变会拖慢。
// 加上、去掉这个类都要重算一遍样式,所以等题头的景重画完再去掉,不挤在一起;窄屏和触屏本来就没有颜色过渡(见 base.css),不必多算
const switching = ref(false);
let calm = 0;
watch(() => ui.theme, () => {
  if (window.matchMedia('(max-width: 640px), (hover: none) and (pointer: coarse)').matches) return;
  switching.value = true;
  clearTimeout(calm);
  calm = window.setTimeout(() => { switching.value = false; }, 260);
});
onUnmounted(() => clearTimeout(calm));

const windowEl = ref<HTMLElement | null>(null);
const { onDialogKeydown } = useDialogFocus(windowEl, () => ui.open, closeBook);
// 返回键（安卓返回键、浏览器后退）先关最上层的弹窗、菜单，最后关宝书窗口；全部关掉后恢复浏览器默认行为
useBackLayer(() => ui.open, closeBook);
watch(() => ui.activePage, async () => { await nextTick(); bodyEl.value?.scrollTo({ top: 0 }); });
// 有新版本时，打开宝书弹出更新窗口（每次打开酒馆最多自动弹一次）；打开宝书时还没查完的，查到后再弹。安装地址换了时同样提醒
watch(() => ui.open && hasUpdatePrompt(), show => { if (show) showUpdateDialogOnce(); }, { immediate: true });

// —— 遮罩点击关闭:仅当按下与松开都在遮罩本身。
// 避免:1) 移动端打开手势的合成 click 穿透秒关;2) 窗内按下拖到窗外误关。
let pressedOnOverlay = false;

function onOverlayPointerDown(e: PointerEvent) {
  pressedOnOverlay = e.target === e.currentTarget;
}

function onOverlayClick(e: MouseEvent) {
  const justOpened = performance.now() - lastOpenedAt < 350;
  if (!justOpened && pressedOnOverlay && e.target === e.currentTarget) closeBook();
  pressedOnOverlay = false;
}

// —— 移动端:下滑关闭抽屉 ——
const dragY = ref(0); // 当前下拉位移(px)
const dragging = ref(false);
let startY = 0;
let activePointer: number | null = null;
const CLOSE_THRESHOLD = 110; // 超过此位移松手即关闭

function onHandleDown(e: PointerEvent) {
  if (!narrowFlag.value) return;
  activePointer = e.pointerId;
  startY = e.clientY;
  dragging.value = true;
  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
}

function onHandleMove(e: PointerEvent) {
  if (!dragging.value || e.pointerId !== activePointer) return;
  // 只跟随向下的位移
  dragY.value = Math.max(0, e.clientY - startY);
}

function onHandleUp(e: PointerEvent) {
  if (!dragging.value || e.pointerId !== activePointer) return;
  dragging.value = false;
  activePointer = null;
  if (dragY.value > CLOSE_THRESHOLD) {
    closeBook();
  }
  dragY.value = 0;
}

// 抽屉跟手样式:拖动时禁用过渡,松手时回弹有过渡
const windowStyle = computed(() => {
  if (!narrowFlag.value || dragY.value === 0) return undefined;
  return {
    transform: `translateY(${dragY.value}px)`,
    transition: dragging.value ? 'none' : undefined,
  };
});
</script>

<template>
  <div class="bbs-root" :class="{ 'is-switching': switching }" :data-theme="ui.theme" :data-tone="tone">
    <!-- 弹窗 Teleport 宿主:.bbs-root 直接子级,在 .bbs-body 滚动容器之外。
         各页弹窗 Teleport 到此,避开 iOS「可滚动祖先内 fixed 后代定位错乱」(详见 state/ui.ts)。 -->
    <div ref="modalHost"></div>
    <!-- 悬浮球:留在 shadow 内才能用 --bbs-* 主题变量;自身 position:fixed 贴边,不受 host 影响 -->
    <FloatingOrb v-if="ui.showOrb" />
    <!-- 召回速览:从快捷回复栏的「召回」按钮弹出,不打开宝书也能看上次召回了什么 -->
    <RecallPeek />
    <!-- 更新窗口:有新版本时打开宝书自动弹出,设置页的「更新」也打开它 -->
    <UpdateDialog />
    <Transition name="bbs-fade">
      <div
        v-if="ui.open"
        class="bbs-overlay"
        @pointerdown="onOverlayPointerDown"
        @click="onOverlayClick"
        tabindex="-1"
      >
        <!-- 窗口常驻于遮罩内(不独立 v-if、不嵌套 Transition):
             嵌套 Transition 在父子 v-if 同时翻转时,子的 leave 不会触发(实测窗口直接随父被移除,
             无任何动画)。改由遮罩 Transition 的 class 作后代选择器驱动窗口的进出场动画
             (见 <style> 里 .bbs-fade-enter-from/.bbs-fade-leave-to 下的 .bbs-window)。 -->
        <div
          ref="windowEl"
          class="bbs-window"
          :class="{ 'has-dock': navPlacement === 'bottom' }"
          tabindex="-1"
          :style="windowStyle"
          role="dialog"
          aria-modal="true"
          aria-label="棱镜宝书"
          @keydown="onDialogKeydown"
        >
            <!-- 题头的景,和顶部的一层渐隐(正文从导航下面穿过时不打架) -->
            <PrismScene ref="sceneEl" :win="windowEl" :tall="current.id === 'summary'" />
            <div ref="topFadeEl" class="bbs-topfade" aria-hidden="true"></div>
            <!-- 移动端抓手:可下滑关闭 -->
            <div
              v-if="navPlacement !== 'top' || narrowFlag"
              class="bbs-grabber"
              @pointerdown="onHandleDown"
              @pointermove="onHandleMove"
              @pointerup="onHandleUp"
              @pointercancel="onHandleUp"
            >
              <span class="bbs-grabber-bar"></span>
            </div>

            <!-- 题首 -->
            <header class="bbs-head">
              <div class="bbs-brand"><BrandMark :size="34" /><span class="bbs-brand-name">棱镜宝书</span></div>
              <div class="bbs-head-actions">
                <button class="bbs-head-btn" type="button" :title="`切换主题:${nextTheme.label}`" :aria-label="`切换主题:${nextTheme.label}`" @click="cycleTheme">
                  <Icon :name="nextTheme.icon" />
                </button>
                <button class="bbs-head-btn" type="button" title="关闭棱镜宝书" aria-label="关闭棱镜宝书" @click="closeBook">
                  <Icon name="close" />
                </button>
              </div>
            </header>

            <NavBar v-if="navPlacement === 'top'" placement="top" :narrow="narrowFlag" />

            <main ref="bodyEl" class="bbs-body" :aria-label="current.label" @scroll.passive="onScroll">
              <Transition name="bbs-page" mode="out-in">
                <component :is="current.component" :key="current.id" />
              </Transition>
            </main>

            <NavBar v-if="navPlacement === 'bottom'" placement="bottom" :narrow="narrowFlag" />
        </div>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
/* 题首和导航浮在内容上面:--bbs-head-h 是它们占的高度,各页页头据此往下让;
   --bbs-dock-h 是底部导航占的高度,内容末尾据此留白。 */
.bbs-window {
  --bbs-head-h: 64px;
  /* 进出场（transform + opacity）与拖动回弹（transform）共用；
     拖动跟手时由内联 style 的 transition:none 覆盖，松手回弹再走这条。 */
  transition:
    transform var(--bbs-dur) var(--bbs-ease),
    opacity var(--bbs-dur) var(--bbs-ease);
}
.bbs-window.has-dock { --bbs-dock-h: 76px; }

/* —— 题首:左边品牌,右边一块磨砂里放按钮。整条不挡点按,只有里面的东西能点 —— */
.bbs-head {
  position: absolute;
  z-index: 5;
  top: 0;
  left: 0;
  right: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 18px;
  pointer-events: none;
}
.bbs-head > * { pointer-events: auto; }

.bbs-brand {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  height: 44px;
}
.bbs-brand-name {
  font: 600 15px/1 var(--bbs-font-sans);
  letter-spacing: .02em;
  color: var(--bbs-title);
  text-shadow: var(--bbs-title-shadow);
}

.bbs-head-actions {
  display: flex;
  align-items: center;
  padding: 4px;
  border-radius: var(--bbs-radius-pill);
  background: var(--bbs-glass);
  box-shadow: var(--bbs-glass-edge);
}

/* 题首按钮（切换主题、关闭）。与各页的 .bbs-icon-btn 区分。 */
.bbs-head-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
  border: 0;
  border-radius: 50%;
  background: transparent;
  color: var(--bbs-glass-ink);
  font-size: 17px;
  cursor: pointer;
  transition: transform .3s var(--bbs-spring), background .15s;
}
.bbs-head-btn:hover { background: var(--bbs-glass-on); }
.bbs-head-btn:active { transform: scale(.9); transition-duration: .08s; }
.bbs-head-btn:focus-visible {
  outline: 2px solid var(--bbs-accent);
  outline-offset: 2px;
}

/* 顶部的渐隐:随滚动显出来(见 onScroll) */
.bbs-topfade {
  position: absolute;
  z-index: 3;
  top: 0;
  left: 0;
  right: 0;
  height: calc(var(--bbs-head-h) + 40px);
  pointer-events: none;
  opacity: .004;
  will-change: opacity;
  background: linear-gradient(rgb(var(--bbs-paper)) calc(100% - 68px), rgba(var(--bbs-paper),.86) calc(100% - 42px), rgba(var(--bbs-paper),0));
}
/* 底部导航后面的渐隐 */
.bbs-window.has-dock::after {
  content: '';
  position: absolute;
  z-index: 5;
  left: 0;
  right: 0;
  bottom: 0;
  height: calc(var(--bbs-dock-h) + 26px);
  pointer-events: none;
  background: linear-gradient(rgba(var(--bbs-paper),0), rgba(var(--bbs-paper),.9) 62%, rgb(var(--bbs-paper)));
}

/* —— 移动端抓手：桌面隐藏 —— */
.bbs-grabber {
  display: none;
}

/* —— 过渡：遮罩淡入淡出，窗口靠遮罩的过渡 class 联动（见下） —— */
.bbs-fade-enter-active,
.bbs-fade-leave-active {
  transition: opacity var(--bbs-dur) var(--bbs-ease);
}
.bbs-fade-enter-from,
.bbs-fade-leave-to {
  opacity: 0;
}

/* 窗口进出场：由遮罩 Transition 的 class 作后代选择器驱动（窗口自身不再套 Transition——
   父子 v-if 同时翻转时子 Transition 的 leave 不触发，实测窗口会无动画直接被移除）。
   进出场两端同款 transform，前后对称。PC 微升并略放大；触屏和窄屏仅切换可见状态。 */
.bbs-fade-enter-from .bbs-window,
.bbs-fade-leave-to .bbs-window {
  opacity: 0;
  transform: translateY(16px) scale(0.985);
}

.bbs-page-enter-active,
.bbs-page-leave-active {
  transition:
    opacity 0.13s var(--bbs-ease),
    transform 0.13s var(--bbs-ease);
}
.bbs-page-enter-from {
  opacity: 0;
  transform: translateY(6px);
}
.bbs-page-leave-to {
  opacity: 0;
  transform: translateY(-6px);
}

/* ============ 移动端：保留抓手与真实下拉手势 ============ */
@media (max-width: 640px) {
  /* 导航在顶部时占第二行 */
  .bbs-window { --bbs-head-h: 124px; }
  .bbs-window.has-dock { --bbs-head-h: 64px; --bbs-dock-h: 84px; }
  .bbs-grabber {
    position: absolute;
    z-index: 7;
    top: 0;
    left: 0;
    right: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    height: 20px;
    cursor: grab;
    touch-action: none;
  }
  .bbs-grabber-bar {
    width: 36px;
    height: 4px;
    border-radius: var(--bbs-radius-pill);
    background: var(--bbs-glass-ink);
    opacity: .4;
  }
  .bbs-head { padding: 18px 14px 0 18px; }
  .bbs-head-btn { width: 40px; height: 40px; }
  .bbs-topfade { height: calc(var(--bbs-head-h) + 34px); }
  .bbs-window.has-dock::after { height: calc(var(--bbs-dock-h) + 26px + env(safe-area-inset-bottom, 0px)); }
}
/* 窄窗口:品牌只留小狐狸,给导航让位 */
@media (min-width: 641px) and (max-width: 1000px) {
  .bbs-brand-name { display: none; }
}

/* 移动端不再滑动整张长内容页或延迟退场；不覆盖 windowStyle 的拖动位移。
   桌面减少动效同样直接到终态，避免 0.001ms 的循环/延迟仍被调度。 */
@media (max-width: 640px), (hover: none) and (pointer: coarse), (prefers-reduced-motion: reduce) {
  .bbs-window,
  .bbs-head-btn,
  .bbs-fade-enter-active,
  .bbs-fade-leave-active,
  .bbs-page-enter-active,
  .bbs-page-leave-active {
    transition: none;
  }
  .bbs-fade-enter-from,
  .bbs-fade-leave-to,
  .bbs-fade-enter-from .bbs-window,
  .bbs-fade-leave-to .bbs-window,
  .bbs-page-enter-from,
  .bbs-page-leave-to {
    opacity: 1;
    transform: none;
  }
}
</style>
