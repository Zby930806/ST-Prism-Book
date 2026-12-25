<script setup lang="ts">
/**
 * 召回速览:从快捷回复栏的「召回」按钮弹出,无需打开宝书即可查看上次召回的内容。
 * 只读 recallDebug(上次召回的快照,切聊天时清空)。点外面、按 Esc、再点按钮或打开宝书都会关掉;
 * 用 Esc 或关闭键关掉时,焦点回到「召回」按钮。
 */
import EmptyState from '@/components/EmptyState.vue';
import IconButton from '@/components/IconButton.vue';
import RecallList from '@/components/RecallList.vue';
import { bottomAt } from '@/composables/fixedAnchor';
import { useBackLayer } from '@/composables/useBackLayer';
import { recallDebug } from '@/memory/vector/debug';
import { recalledItems, recallPhase, recallStatusText } from '@/memory/vector/recallView';
import { recallButtonRect } from '@/recallQuickReply';
import { openPageSection } from '@/state/pageFocus';
import { ui } from '@/state/ui';
import { computed, nextTick, onUnmounted, ref, watch } from 'vue';

const panel = ref<HTMLElement | null>(null);
const pos = ref({ left: 8, bottom: '96px', width: 360 });

const items = computed(() => recalledItems(recallDebug));
const phase = computed(() => recallPhase(recallDebug));
const statusText = computed(() => recallStatusText(recallDebug));
const timeText = computed(() => {
  if (!recallDebug.at) return '';
  const t = new Date(recallDebug.at);
  return `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
});

/**
 * 贴着按钮上沿弹出。按钮不在或被隐藏(快捷回复栏被收起、按钮收进了 QR助手的菜单)时,
 * 改贴着输入框上沿居中;输入框也找不到时放在屏幕下方居中。
 */
function place(): void {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const width = Math.min(520, vw - 16);
  const rect = recallButtonRect();
  const form = rect ? null : document.getElementById('send_form')?.getBoundingClientRect();
  const left = rect ? Math.min(Math.max(8, rect.left), vw - width - 8) : Math.round((vw - width) / 2);
  const anchorTop = rect?.top ?? (form && form.height > 0 ? form.top : 0);
  const bottom = bottomAt(anchorTop > 0 ? Math.min(vh, anchorTop) - 8 : vh - 96);
  pos.value = { left, bottom, width };
}

/** 关闭速览。restoreFocus:焦点在速览里时(键盘操作)送回「召回」按钮;点外面关闭时不抢焦点。 */
function close(restoreFocus = false): void {
  const root = panel.value?.getRootNode() as Document | ShadowRoot | undefined;
  const active = root?.activeElement ?? null;
  const focusInside = !!panel.value && !!active && panel.value.contains(active);
  ui.recallPeekOpen = false;
  if (restoreFocus && focusInside) document.getElementById('bbs-qr-recall')?.focus({ preventScroll: true });
}
function onPointerDown(e: PointerEvent): void {
  const path = e.composedPath();
  if (panel.value && path.includes(panel.value)) return;
  // 点按钮由按钮自己开关,这里不抢;QR助手菜单里的「召回」项(data-dom-id 指向按钮)同样算按钮
  const btn = document.getElementById('bbs-qr-recall');
  if (btn && path.includes(btn)) return;
  if (path.some(node => node instanceof HTMLElement && node.dataset.domId === 'bbs-qr-recall')) return;
  close();
}
function onKey(e: KeyboardEvent): void {
  if (e.key === 'Escape') close(true);
}
function unbind(): void {
  window.removeEventListener('pointerdown', onPointerDown, true);
  window.removeEventListener('keydown', onKey);
  window.removeEventListener('resize', place);
}

watch(
  () => ui.recallPeekOpen,
  open => {
    unbind();
    if (!open) return;
    place();
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', place);
    void nextTick(() => panel.value?.focus({ preventScroll: true }));
  },
  { immediate: true },
);
// 打开宝书时收起速览,两层不叠在一起
watch(
  () => ui.open,
  open => {
    if (open) close();
  },
);
onUnmounted(unbind);
// 返回键先收起速览
useBackLayer(() => ui.recallPeekOpen, () => close(true));
</script>

<template>
  <div
    v-if="ui.recallPeekOpen"
    ref="panel"
    class="bbs-recall-peek"
    role="dialog"
    aria-label="上次召回"
    tabindex="-1"
    :style="{ left: `${pos.left}px`, bottom: pos.bottom, width: `${pos.width}px` }"
  >
    <header class="bbs-recall-peek-head">
      <span class="bbs-recall-peek-title">上次召回<template v-if="phase === 'done'"> · {{ items.length }} 段</template></span>
      <span v-if="timeText" class="bbs-recall-peek-time">{{ timeText }}</span>
      <IconButton class="bbs-recall-peek-close" icon="close" size="sm" label="关闭" @click="close(true)" />
    </header>
    <div class="bbs-recall-peek-body">
      <EmptyState v-if="phase === 'none'" compact title="暂无召回记录">
        <button class="bbs-btn bbs-btn-sm" type="button" @click="openPageSection('settings', 'vector-memory')">召回设置</button>
      </EmptyState>
      <p v-else class="bbs-recall-peek-status" :class="`is-${phase}`">{{ statusText }}</p>
      <RecallList v-if="items.length" :items="items" />
      <!-- 注入原文:行式折叠(与设置页等处的折叠行同一种),每次打开速览都是收起状态 -->
      <details v-if="phase === 'done' && recallDebug.injectedText" class="bbs-disclosure bbs-recall-peek-raw-fold">
        <summary>注入原文</summary>
        <pre class="bbs-recall-peek-raw">{{ recallDebug.injectedText }}</pre>
      </details>
      <button v-if="phase !== 'none'" class="bbs-btn bbs-btn-sm bbs-recall-peek-more" type="button" @click="openPageSection('settings', 'recall-debug')">查看召回过程</button>
    </div>
  </div>
</template>

<style scoped>
.bbs-recall-peek { position: fixed; z-index: 10000; display: flex; flex-direction: column; max-height: min(60vh, 520px); overflow: hidden; border: .5px solid var(--bbs-line-strong); border-radius: 24px; background: var(--bbs-surface); color: var(--bbs-ink); box-shadow: var(--bbs-float-shadow); outline: none; }
.bbs-recall-peek-head { flex: 0 0 auto; display: flex; align-items: center; gap: 10px; padding: 10px 10px 6px 20px; }
.bbs-recall-peek-title { font-size: 16px; font-weight: 600; }
.bbs-recall-peek-time { font-size: 13px; font-variant-numeric: tabular-nums; color: var(--bbs-ink-muted); }
.bbs-recall-peek-close { margin-left: auto; }
.bbs-recall-peek-body { flex: 1 1 auto; display: flex; flex-direction: column; gap: 10px; min-height: 0; padding: 4px 20px 18px; overflow-y: auto; }
.bbs-recall-peek-status { margin: 0; font-size: 14px; line-height: 1.75; color: var(--bbs-ink-soft); }
.bbs-recall-peek-status.is-failed { color: var(--bbs-danger); }
/* 折叠行在小弹层里收紧一些,行高仍不低于点按尺寸 */
.bbs-recall-peek-raw-fold { border-top: .5px solid var(--bbs-line); }
.bbs-recall-peek-raw-fold > summary { min-height: 44px; padding: 6px 0; font-size: 14px; color: var(--bbs-ink-soft); }
.bbs-recall-peek-raw { max-height: 220px; margin: 2px 0 6px; padding: 12px 14px; overflow: auto; border-radius: 14px; background: var(--bbs-tint); font: 13px/1.7 var(--bbs-font-sans); white-space: pre-wrap; overflow-wrap: anywhere; color: var(--bbs-ink-soft); }
.bbs-recall-peek-more { align-self: flex-start; }
</style>
