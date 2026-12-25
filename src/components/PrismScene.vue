<script setup lang="ts">
/**
 * 题头的「景」：借酒馆当前的壁纸，并和窗口外面的壁纸对齐，所以窗口上半截像一块透明的玻璃，往下慢慢化成纸。
 * 怎么画见 scenePaint.ts；没有壁纸时用自带的昼、夜天色。滚动时由 App.vue 改根节点的透明度。
 */
import { stRevision } from '@/state/stTheme';
import { tone, ui } from '@/state/ui';
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { keepScene, loadWall, paintedScene, paintScene, sceneKey, type Rect, type SceneJob } from './scenePaint';

const props = defineProps<{
  win: HTMLElement | null;
  /** 摘要页的题头高一些 */
  tall?: boolean;
}>();
const root = ref<HTMLElement | null>(null);
const place = ref<HTMLElement | null>(null);
const wall = ref(true);
const shown = ref(false);

/** 老一些的酒馆把聊天里锁定的壁纸另放在 #bg_custom，盖在 #bg1 上面 */
const wallpapers = () => ['bg_custom', 'bg1'].map(id => document.getElementById(id)).filter(el => el !== null);
function job(): SceneJob | null {
  const win = props.win, el = root.value;
  if (!win || !el) return null;
  let bg: HTMLElement | undefined, url: string | undefined;
  for (bg of wallpapers()) {
    // 酒馆换壁纸时有一段渐变，这期间算出来的是新旧两张的混合；先看写在元素上的那张
    url = /url\(["']?(.*?)["']?\)/.exec(bg.style.backgroundImage || getComputedStyle(bg).backgroundImage)?.[1];
    if (url) break;
  }
  if (!bg || !url || /__transparent/.test(url)) return null;
  const css = getComputedStyle(bg);
  // 窗口打开时带着缩放动画，位置一律用不受变换影响的 offset 量
  const b = bg.getBoundingClientRect(), o = win.offsetParent?.getBoundingClientRect();
  const left = (o?.left ?? 0) + win.offsetLeft, top = (o?.top ?? 0) + win.offsetTop, pills: Rect[] = [];
  for (const e of win.querySelectorAll<HTMLElement>('.bbs-nav.is-top, .bbs-head-actions')) {
    let x = 0, y = 0;
    for (let n: HTMLElement | null = e; n && n !== win; n = n.offsetParent as HTMLElement | null) { x += n.offsetLeft; y += n.offsetTop; }
    // 宽屏的导航靠 translateX(-50%) 居中，offsetLeft 量不到这一截
    if (e.matches('.bbs-nav:not(.is-narrow)')) x -= e.offsetWidth / 2;
    pills.push({ x, y, w: e.offsetWidth, h: e.offsetHeight });
  }
  const own = getComputedStyle(el);
  return {
    url: new URL(url, document.baseURI).href,
    wall: { x: b.left - left, y: b.top - top, w: b.width, h: b.height },
    size: css.backgroundSize, position: css.backgroundPosition,
    w: win.offsetWidth, h: el.offsetHeight,
    dark: tone.value === 'dark', paper: own.getPropertyValue('--bbs-paper').trim(),
    pills, scale: Math.min(2, Math.max(1, window.devicePixelRatio || 1)),
  };
}

let turn = 0;
async function paint() {
  const mine = ++turn, j = job();
  wall.value = !!j;
  if (!j || !j.w || !j.h) { shown.value = false; return; }
  const key = sceneKey(j);
  let made = paintedScene(key);
  if (!made) {
    try {
      const img = await loadWall(j.url);
      // 已经有画面时（换主题、改窗口大小）先让别的变化出来，下一帧再画
      if (place.value?.firstChild) await new Promise(resolve => requestAnimationFrame(resolve));
      if (mine !== turn) return;
      made = paintScene(img, j);
      keepScene(key, made);
    } catch { if (mine === turn) wall.value = false; return; }
  }
  if (place.value && place.value.firstChild !== made) place.value.replaceChildren(made);
  shown.value = true;
}

let ro: ResizeObserver | undefined, mo: MutationObserver | undefined, soon = 0;
const later = () => { cancelAnimationFrame(soon); soon = requestAnimationFrame(() => void paint()); };
onMounted(async () => {
  await nextTick();
  void paint();
  if (props.win && typeof ResizeObserver !== 'undefined') {
    let first = true; // 开始观察时会先报一次，那次已经画了
    ro = new ResizeObserver(() => { if (first) first = false; else later(); });
    ro.observe(props.win);
  }
  mo = new MutationObserver(later);
  for (const el of wallpapers()) mo.observe(el, { attributes: true, attributeFilter: ['style', 'class'] });
});
watch(() => [ui.theme, tone.value, stRevision.value, props.tall, ui.navPosition], () => void nextTick(paint));
onBeforeUnmount(() => { turn++; ro?.disconnect(); mo?.disconnect(); cancelAnimationFrame(soon); });
defineExpose({ root });
</script>

<template>
  <div ref="root" class="prism-scene" :class="{ 'is-tall': tall }" aria-hidden="true">
    <div v-show="wall" ref="place" class="prism-scene-wall" :class="{ 'is-shown': shown }"></div>
    <div v-if="!wall" class="prism-scene-sky" :class="`is-${tone}`"></div>
  </div>
</template>

<style scoped>
.prism-scene {
  position: absolute;
  z-index: 0;
  top: 0;
  left: 0;
  right: 0;
  height: calc(var(--bbs-head-h) + 186px);
  overflow: hidden;
  pointer-events: none;
  will-change: opacity;
}
.prism-scene.is-tall { height: calc(var(--bbs-head-h) + 336px); }
.prism-scene-wall { height: 100%; opacity: 0; transition: opacity .2s; }
.prism-scene-wall.is-shown { opacity: 1; }
.prism-scene-wall > :deep(canvas) { display: block; width: 100%; height: 100%; }
/* 没有壁纸时的天色，下半截同样化进纸色 */
.prism-scene-sky { position: relative; height: 100%; }
.prism-scene-sky.is-dark { background: radial-gradient(1px 1px at 18% 22%,#fff,transparent), radial-gradient(1.4px 1.4px at 34% 12%,#fff,transparent), radial-gradient(1px 1px at 52% 28%,rgba(255,255,255,.8),transparent), radial-gradient(1.2px 1.2px at 71% 16%,#fff,transparent), radial-gradient(1px 1px at 86% 30%,rgba(255,255,255,.7),transparent), linear-gradient(180deg,#0A1C45,#1B3A6B 48%,#41608A 78%,#7C7F94); }
.prism-scene-sky.is-light { background: linear-gradient(180deg,#8FB9D8,#BFD6E2 46%,#EBDDCB 78%,#F3E4D2); }
.prism-scene-sky::after { content: ''; position: absolute; top: 0; right: 0; bottom: 0; left: 0; }
.prism-scene-sky.is-dark::after { background: linear-gradient(180deg,rgba(8,14,24,.36) 0,rgba(8,14,24,.1) 26%,rgba(var(--bbs-paper),.34) 47%,rgba(var(--bbs-paper),.56) 60%,rgba(var(--bbs-paper),.82) 76%,rgb(var(--bbs-paper)) 94%); }
.prism-scene-sky.is-light::after { background: linear-gradient(180deg,rgba(255,255,255,.2) 0,rgba(255,255,255,.12) 30%,rgba(var(--bbs-paper),.36) 50%,rgba(var(--bbs-paper),.84) 74%,rgb(var(--bbs-paper)) 94%); }
@media (max-width: 640px) { .prism-scene.is-tall { height: calc(var(--bbs-head-h) + 266px); } }
</style>
