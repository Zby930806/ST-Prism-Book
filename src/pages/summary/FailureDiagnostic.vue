<script setup lang="ts">
/**
 * 摘要报错卡里的诊断：预览白名单快照、一键复制。
 * 浏览器不让写剪贴板时（手机经局域网 http 打开酒馆时常见）换成选中的只读文本框，手动复制。
 */
import { formatSummaryDiagnostic, type SummaryDiagnostic } from '@/memory/summaryDiagnostic';
import { copyText } from '@/st/clipboard';
import { computed, nextTick, onUnmounted, ref, watch } from 'vue';

const props = defineProps<{ diagnostic: SummaryDiagnostic }>();

const text = computed(() => formatSummaryDiagnostic(props.diagnostic));
// 定位有二三十行：文本框最多 14 行高，多的在框里滚动
const rows = computed(() => Math.min(text.value.split('\n').length, 14));
const copied = ref(false);
const manual = ref(false);
const area = ref<HTMLTextAreaElement | null>(null);
let copiedTimer: ReturnType<typeof setTimeout> | undefined;

watch(text, () => {
  copied.value = false;
  manual.value = false;
});

function selectAll(): void {
  const el = area.value;
  if (!el) return;
  try {
    el.focus({ preventScroll: true });
    el.select();
    el.setSelectionRange(0, el.value.length);
  } catch {
    /* 选不中时仍可长按或拖动手动选择 */
  }
}

async function copy(): Promise<void> {
  const value = text.value;
  if (await copyText(value)) {
    manual.value = false;
    copied.value = true;
    clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => { copied.value = false; }, 1600);
    return;
  }
  copied.value = false;
  manual.value = true;
  await nextTick();
  selectAll();
}

onUnmounted(() => clearTimeout(copiedTimer));
</script>

<template>
  <div class="bbs-diagnostic">
    <div class="bbs-diagnostic-head">
      <span class="bbs-diagnostic-label">诊断信息</span>
      <button type="button" class="bbs-btn bbs-btn-sm bbs-diagnostic-copy" @click="copy">{{ copied ? '已复制' : '复制诊断' }}</button>
    </div>
    <pre v-if="!manual" class="bbs-diagnostic-text">{{ text }}</pre>
    <template v-else>
      <span class="bbs-diagnostic-hint" role="status">浏览器不允许自动复制，下面的文字已全部选中，请手动复制（手机上长按后选「复制」）。</span>
      <textarea ref="area" class="bbs-diagnostic-text bbs-diagnostic-area" readonly :rows="rows" :value="text" aria-label="诊断信息" @focus="selectAll" @click="selectAll" />
    </template>
  </div>
</template>

<style scoped>
.bbs-diagnostic { margin-top: 8px; padding: 8px 10px; border-radius: 8px; background: var(--bbs-surface-2); color: var(--bbs-ink-soft); }
.bbs-diagnostic-head { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 6px 10px; }
.bbs-diagnostic-label { font-size: 12px; color: var(--bbs-ink-muted); }
.bbs-diagnostic-copy { flex: none; }
.bbs-diagnostic-text { display: block; margin: 6px 0 0; font: 12px/1.7 var(--bbs-font-mono); color: var(--bbs-ink-soft); white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; -webkit-user-select: text; }
pre.bbs-diagnostic-text { max-height: 24em; overflow-y: auto; overscroll-behavior: contain; }
.bbs-diagnostic-area { width: 100%; box-sizing: border-box; padding: 6px 8px; border: 1px solid var(--bbs-line); border-radius: 6px; background: var(--bbs-surface); resize: none; }
.bbs-diagnostic-hint { display: block; margin-top: 6px; font-size: 12px; color: var(--bbs-ink-soft); }
</style>
