<script lang="ts">
interface Size { view: number; width: number; height: number; pad: number; narrow: boolean }
/** 上次量到的大小。切回摘要页时先照它排，不用等量完再排一遍；窗口宽度变了就作废 */
const measured: { last?: Size } = {};
</script>

<script setup lang="ts">
/**
 * 题头里的光带：从窗口右缘照进来，越往左越久远；每层 AI 回复按保留的细节分档（发原文、逐楼摘要、总结、二次总结）。
 * 鼠标停在某一段上显示楼层范围。数据见 spectrum.ts，形状和上色见 band.ts。
 */
import { isRealAiReply, resolveKeepStart } from '@/memory/engine';
import { derivedMeta, memory } from '@/memory/store';
import { getContext } from '@/st/context';
import { tone } from '@/state/ui';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { bandPainted, layoutBand, outline, paintedBand, type BandCanvas } from './band';
import { useSummaryPage } from './pageCtx';
import { FLOOR_STATE_LABEL, FLOOR_STATES, floorSpectrum, type SpectrumRun } from './spectrum';

const { pendingGroups } = useSummaryPage();
const spectrum = computed(() => {
  // chat 不是响应式：derivedMeta.rev 在每次重算派生（摘要、删改、切聊天）后递增
  void derivedMeta.rev;
  const chat = getContext()?.chat ?? [], floors: number[] = [], omit = new Set<number>();
  chat.forEach((message, index) => {
    if (!isRealAiReply(message)) return;
    floors.push(index);
    if (message.extra?.bbs_omit) omit.add(index);
  });
  const leafOf = new Map(derivedMeta.leaves.filter(leaf => !leaf.stale).map(leaf => [leaf.msgIndex, leaf.id]));
  return floorSpectrum({
    floors, omit, pending: new Set(derivedMeta.pendingFloors), waiting: new Set(pendingGroups.value.waiting), keepStart: resolveKeepStart(chat),
    leafOf, summaries: memory.summaries,
  });
});
const ariaLabel = computed(() => `各楼层的记忆：共 ${spectrum.value.total} 层 AI 回复，`
  + FLOOR_STATES.filter(state => spectrum.value.counts[state] > 0).map(state => `${FLOOR_STATE_LABEL[state]} ${spectrum.value.counts[state]} 层`).join('，'));

/** 画布上下各多出一截：右端会探到上面去，光晕也不会被切边。和样式里 .bbs-band-clip 的上下外扩一致 */
const UP = 84, DOWN = 30;
const box = ref<HTMLElement | null>(null);
const place = ref<HTMLElement | null>(null);
const known = measured.last?.view === window.innerWidth ? measured.last : undefined;
const width = ref(known?.width ?? 0), height = ref(known?.height ?? 0), pad = ref(known?.pad ?? 0), narrow = ref(known?.narrow ?? false);
const flowing = ref(false);
const band = computed(() => (width.value && spectrum.value.total >= 2 ? layoutBand(spectrum.value, width.value, narrow.value, pad.value) : null));
const hits = computed(() => (band.value?.spans ?? []).map(span => ({ span, d: outline(band.value!.points.filter(p => p.u >= span.u0 - .004 && p.u <= span.u1 + .004), 14) })));

function measure() {
  const el = box.value;
  if (!el?.offsetWidth) return;
  width.value = el.offsetWidth;
  height.value = el.offsetHeight;
  pad.value = parseFloat(getComputedStyle(el).paddingLeft) || 0;
  narrow.value = window.matchMedia('(max-width: 640px)').matches;
  measured.last = { view: window.innerWidth, width: width.value, height: height.value, pad: pad.value, narrow: narrow.value };
}
const sheet = (): BandCanvas => ({
  w: width.value, h: height.value + UP + DOWN, top: UP, scale: Math.min(2, Math.max(1.5, window.devicePixelRatio || 1)), dark: tone.value === 'dark',
  id: `${narrow.value}|${pad.value}|${spectrum.value.runs.map(r => r.state + r.count).join()}`,
});
let ready = false;
function draw() {
  if (!place.value) return;
  ready = true;
  if (!band.value) { place.value.replaceChildren(); return; }
  const made = paintedBand(band.value, sheet()), had = place.value.firstChild;
  if (had === made) return;
  if (!had) flowing.value = true;
  place.value.replaceChildren(made);
}
let ro: ResizeObserver | undefined, soon = 0;
onMounted(() => {
  const watched = typeof ResizeObserver !== 'undefined';
  // 开始观察时会先报一次，那时排版已经做完，量起来不费事；没有上次的大小、或浏览器不支持时才当场量
  if (!known || !watched) measure();
  if (box.value && watched) { ro = new ResizeObserver(measure); ro.observe(box.value); }
  // 等窗口打开的动画过去再画，不和它抢
  soon = window.setTimeout(draw, 200);
});
onBeforeUnmount(() => { ro?.disconnect(); clearTimeout(soon); });
const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
watch([band, tone], async () => {
  if (!ready) return;
  await nextTick();
  // 头一次换昼夜要重画：先让新颜色和题头的景出来，光带隔两帧再画，不挤在同一帧里
  if (band.value && !bandPainted(sheet())) { await frame(); await frame(); }
  draw();
});

function spanTitle(run: SpectrumRun): string {
  const where = run.count > 1 ? `#${run.firstFloor}–#${run.lastFloor}` : `#${run.firstFloor}`;
  return `${where}　${FLOOR_STATE_LABEL[run.state]} ${run.count} 层`;
}
</script>

<template>
  <!-- 不足两层时也占着位置，题头高度不变 -->
  <div ref="box" class="bbs-band" :role="band ? 'img' : undefined" :aria-label="band ? ariaLabel : undefined">
    <div class="bbs-band-clip"><div class="bbs-band-draw" :class="{ 'is-flowing': flowing }" @animationend.self="flowing = false"><div ref="place" class="bbs-band-stay"></div></div></div>
    <template v-if="band">
      <svg :viewBox="`0 0 ${width} ${height}`" :width="width" :height="height"><path v-for="hit in hits" :key="hit.span.start" class="bbs-band-hit" :d="hit.d"><title>{{ spanTitle(hit.span) }}</title></path></svg>
      <ul class="bbs-band-labels">
        <li v-for="label in band.labels" :key="label.state" :class="`is-${label.side}`" :style="narrow ? undefined : { left: label.x + 'px' }"><b>{{ label.count }}</b>{{ FLOOR_STATE_LABEL[label.state] }}</li>
      </ul>
    </template>
  </div>
</template>

<style scoped>
.bbs-band { position: relative; z-index: 1; height: 118px; padding: 0 var(--bbs-page-pad); }
.bbs-band svg { position: absolute; top: 0; left: 0; display: block; overflow: visible; }
.bbs-band-clip { position: absolute; top: -84px; right: 0; bottom: -30px; left: 0; overflow: hidden; pointer-events: none; }
.bbs-band-draw { height: 100%; overflow: hidden; }
.bbs-band-stay { height: 100%; }
.bbs-band-stay > :deep(canvas) { display: block; width: 100%; height: 100%; }
.bbs-band-hit { fill: transparent; }
.bbs-band-hit:hover { fill: rgba(255,255,255,.16); }

/* 字排在同一条线上，各在自己那一段的正下方 */
.bbs-band-labels { position: absolute; top: 0; right: 0; bottom: 0; left: 0; margin: 0; padding: 0; list-style: none; pointer-events: none; }
.bbs-band-labels li { position: absolute; bottom: 24px; display: flex; align-items: baseline; gap: 6px; font-size: 13px; line-height: 1; white-space: nowrap; color: var(--bbs-title-soft); text-shadow: var(--bbs-title-shadow); transform: translateX(-50%); }
.bbs-band-labels li.is-start { transform: none; }
.bbs-band-labels b { font-size: 18px; font-weight: 600; font-variant-numeric: tabular-nums; color: var(--bbs-title); }

/* 光从右边流进来：外框往左移、里面反着移，露出来的部分就从右向左展开；只有位移，不重画。
   反着移的是包着画布的这一层，不是画布自己：展开到一半时换画布（换昼夜、摘要刚写完），新画布也和外框对得上 */
@media (prefers-reduced-motion: no-preference) {
  .bbs-band-draw.is-flowing { animation: bbs-band-flow 1.5s cubic-bezier(.4,.1,.2,1) both; }
  .bbs-band-draw.is-flowing > .bbs-band-stay { animation: bbs-band-stay 1.5s cubic-bezier(.4,.1,.2,1) both; }
}
@keyframes bbs-band-flow { from { transform: translateX(100%); } to { transform: none; } }
@keyframes bbs-band-stay { from { transform: translateX(-100%); } to { transform: none; } }

/* 窄屏：字在光带下面排成一行，左远右近，和光带同向 */
@media (max-width: 640px) {
  .bbs-band { height: 92px; }
  .bbs-band-labels { top: auto; right: var(--bbs-page-pad); bottom: 14px; left: var(--bbs-page-pad); display: flex; flex-flow: row-reverse wrap-reverse; justify-content: space-between; gap: 6px 10px; }
  .bbs-band-labels li { position: static; transform: none; gap: 5px; font-size: 12.5px; }
  .bbs-band-labels b { font-size: 16px; }
}
</style>
