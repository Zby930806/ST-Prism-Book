<script lang="ts">
// 楼层面板每层是一个独立的 Vue 应用，useId 在各应用里会重号，而气泡都挂到同一个宿主下，所以自己编号
let seq = 0;
</script>

<script setup lang="ts">
/**
 * 说明气泡：标签或标题旁的 ⓘ，内容默认不显示。鼠标停留、键盘聚焦时浮出；点按后固定，
 * 再点一次、点别处、按 Esc 或返回键、滚动时收起。内容用 text（可用换行分段），带代码、加粗时用默认插槽。
 *
 * 触发器是 span[role=button] 而不是 <button>：外层常是 <label>，label 会把里面的第一个 button 当成自己的控件，
 * 点标签文字就成了点 ⓘ，而不是切换开关、聚焦输入框。
 * 气泡 Teleport 到 modalHost，按视口定位，不会被折叠区和滚动容器裁掉（与 BbsSelect 的菜单相同）。
 */
import Icon from '@/components/Icon.vue';
import { bottomAt } from '@/composables/fixedAnchor';
import { useBackLayer } from '@/composables/useBackLayer';
import { modalHost } from '@/state/ui';
import { nextTick, onBeforeUnmount, ref } from 'vue';

defineProps<{
  /** 说明的是什么，读屏读作「说明：<label>」 */
  label: string;
  text?: string;
}>();

const GAP = 6;
const MARGIN = 8;
const HOVER_IN = 150;
const HOVER_OUT = 120;

const id = `bbs-tip-${++seq}`;
const trigger = ref<HTMLElement | null>(null);
const bubble = ref<HTMLElement | null>(null);
const open = ref(false);
/** 点按打开的：鼠标移开后仍显示 */
const pinned = ref(false);
const place = ref<Record<string, string>>({});
let hoverTimer: ReturnType<typeof setTimeout> | undefined;
let scrollRoot: Node | null = null;
let openedAt = 0;

async function show() {
  clearTimeout(hoverTimer);
  if (open.value) return;
  open.value = true;
  openedAt = performance.now();
  place.value = { visibility: 'hidden' };
  document.addEventListener('pointerdown', onOutside, true);
  document.addEventListener('keydown', onEscape, true);
  // scroll 事件不会传出 shadow root：宝书窗口里的滚动在 shadow root 上听，聊天区的在 document 上听
  scrollRoot = trigger.value?.getRootNode() ?? null;
  scrollRoot?.addEventListener('scroll', onScroll, true);
  document.addEventListener('scroll', onScroll, true);
  // 手机上正在打字时点 ⓘ，键盘收起会改变窗口高度：跟着重新定位，不收起
  window.addEventListener('resize', position);
  await nextTick();
  position();
}

function hide() {
  clearTimeout(hoverTimer);
  pinned.value = false;
  if (!open.value) return;
  open.value = false;
  document.removeEventListener('pointerdown', onOutside, true);
  document.removeEventListener('keydown', onEscape, true);
  scrollRoot?.removeEventListener('scroll', onScroll, true);
  scrollRoot = null;
  document.removeEventListener('scroll', onScroll, true);
  window.removeEventListener('resize', position);
}

/** 以 ⓘ 为中心放在下方，下方放不下且上方更宽裕时放上方；左右不超出屏幕，太长时在气泡里滚动。 */
function position() {
  const at = trigger.value?.getBoundingClientRect();
  const box = bubble.value;
  if (!at || !box) return;
  const below = window.innerHeight - at.bottom - GAP - MARGIN;
  const above = at.top - GAP - MARGIN;
  const up = box.offsetHeight > below && above > below;
  const left = Math.min(at.left + at.width / 2 - box.offsetWidth / 2, window.innerWidth - MARGIN - box.offsetWidth);
  place.value = {
    left: `${Math.round(Math.max(MARGIN, left))}px`,
    maxHeight: `${Math.round(Math.max(80, up ? above : below))}px`,
    ...(up ? { bottom: bottomAt(Math.round(at.top - GAP)) } : { top: `${Math.round(at.bottom + GAP)}px` }),
  };
}

function toggle() {
  if (pinned.value) { hide(); return; }
  pinned.value = true;
  void show();
}
function onHover(event: PointerEvent, inside: boolean) {
  if (event.pointerType !== 'mouse') return;
  clearTimeout(hoverTimer);
  hoverTimer = setTimeout(() => {
    if (pinned.value) return;
    if (inside) void show();
    else hide();
  }, inside ? HOVER_IN : HOVER_OUT);
}
function onFocus() {
  if (trigger.value?.matches(':focus-visible')) void show();
}
function onBlur() {
  if (!pinned.value) hide();
}
function touches(event: Event, el: HTMLElement | null) {
  return !!el && event.composedPath().includes(el);
}
function onOutside(event: Event) {
  if (!touches(event, trigger.value) && !touches(event, bubble.value)) hide();
}
function onScroll(event: Event) {
  if (touches(event, bubble.value)) return;
  // 用键盘移到屏幕外的 ⓘ 时，浏览器会先把它滚进来：刚打开就到的滚动只重新定位
  if (performance.now() - openedAt < 200) position();
  else hide();
}
function onEscape(event: KeyboardEvent) {
  if (event.key !== 'Escape') return;
  // 只收起气泡，不让 Esc 传到弹窗或窗口
  event.preventDefault();
  event.stopPropagation();
  hide();
}

onBeforeUnmount(hide);
// 返回键先收起气泡，不关所在的弹窗或窗口
useBackLayer(() => pinned.value, hide);
</script>

<template>
  <span
    ref="trigger"
    class="bbs-tip"
    :class="{ 'is-open': open }"
    role="button"
    tabindex="0"
    :aria-label="`说明：${label}`"
    :aria-expanded="open"
    :aria-describedby="open ? id : undefined"
    @click.prevent.stop="toggle"
    @keydown.enter.prevent.stop="toggle"
    @keydown.space.prevent.stop="toggle"
    @keydown.tab="hide"
    @pointerenter="onHover($event, true)"
    @pointerleave="onHover($event, false)"
    @focus="onFocus"
    @blur="onBlur"
  >
    <Icon name="info" />
    <Teleport :to="modalHost" :disabled="!modalHost">
      <div
        v-if="open"
        :id="id"
        ref="bubble"
        class="bbs-tip-bubble"
        role="tooltip"
        :style="place"
        @pointerenter="onHover($event, true)"
        @pointerleave="onHover($event, false)"
      ><slot>{{ text }}</slot></div>
    </Teleport>
  </span>
</template>

<style scoped>
.bbs-tip {
  position: relative;
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  margin-left: 5px;
  border-radius: 50%;
  color: var(--bbs-ink-muted);
  font-size: 15px;
  line-height: 1;
  vertical-align: -0.25em;
  cursor: help;
}
/* 图标小，点按区域另外撑大：桌面 30px，窄屏与触屏 40px */
.bbs-tip::after {
  content: '';
  position: absolute;
  top: -6px;
  right: -6px;
  bottom: -6px;
  left: -6px;
}
.bbs-tip:hover,
.bbs-tip.is-open {
  color: var(--bbs-accent);
}
@media (max-width: 640px), (pointer: coarse) {
  .bbs-tip::after { top: -11px; right: -11px; bottom: -11px; left: -11px; }
}

.bbs-tip-bubble {
  position: fixed;
  /* 与 BbsSelect 的菜单同级：盖在弹窗（10001）和叠加弹窗（10002）之上 */
  z-index: 10003;
  width: max-content;
  max-width: min(320px, calc(100vw - 16px));
  padding: 12px 16px;
  overflow-y: auto;
  overscroll-behavior: contain;
  border: .5px solid var(--bbs-line-strong);
  border-radius: 16px;
  background: var(--bbs-surface);
  box-shadow: var(--bbs-float-shadow);
  color: var(--bbs-ink-soft);
  font: 400 13.5px/1.75 var(--bbs-font-sans);
  letter-spacing: normal;
  text-align: left;
  white-space: pre-line;
  overflow-wrap: anywhere;
  cursor: auto;
}
.bbs-tip-bubble :deep(code) {
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--bbs-tint);
  font-family: var(--bbs-font-mono);
  font-size: 12.5px;
}
</style>
