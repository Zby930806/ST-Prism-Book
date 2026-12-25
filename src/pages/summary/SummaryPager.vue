<script setup lang="ts">
import { computed } from 'vue';
import { pageNumber } from './view';
const props = defineProps<{ page: number; total: number; size: number; label: string }>();
const emit = defineEmits<{ 'update:page': [page: number] }>();
const pages = computed(() => Math.max(1, Math.ceil(props.total / props.size)));
function jump(event: Event) {
  const input = event.target as HTMLInputElement;
  const page = pageNumber(Number(input.value), props.total, props.size);
  input.value = String(page);
  emit('update:page', page);
}
</script>
<template>
  <nav v-if="total > size" class="bbs-summary-pager" :aria-label="`${label}分页`">
    <button class="bbs-btn bbs-btn-sm" type="button" :disabled="page <= 1" @click="emit('update:page', page - 1)">上一页</button>
    <label>第 <input class="bbs-input" type="number" min="1" :max="pages" :value="page" :aria-label="`${label}页码`" @change="jump" /> / {{ pages }} 页</label>
    <span class="bbs-pager-total">共 {{ total }} 条</span>
    <button class="bbs-btn bbs-btn-sm" type="button" :disabled="page >= pages" @click="emit('update:page', page + 1)">下一页</button>
  </nav>
</template>
<style scoped>
/* 像书的页码：居中一行，不画框 */
.bbs-summary-pager { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 4px 18px; padding: 18px 0; font-size: 13px; color: var(--bbs-ink-muted); }
.bbs-summary-pager label { display: flex; align-items: center; gap: 6px; }
.bbs-summary-pager input { width: 44px; min-height: 32px; padding: 0; border-radius: 10px; font-size: 14px; text-align: center; }
.bbs-summary-pager .bbs-btn { min-height: var(--bbs-control-h); background: transparent; font-size: 13.5px; color: var(--bbs-ink-soft); }
.bbs-summary-pager .bbs-btn:hover:not(:disabled) { background: var(--bbs-tint); color: var(--bbs-ink); }
@media (max-width: 640px) { .bbs-summary-pager { gap: 4px 8px; } }
@media (max-width: 400px) { .bbs-pager-total { display: none; } }
</style>
