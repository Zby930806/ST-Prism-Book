<script setup lang="ts">
/**
 * 重新摘要的对比弹窗:新结果生成后先不写入,和现在的摘要并排放着,用户选一份保留。
 * 只负责展示和发出选择;写入与否由调用方交给 engine 的 applyFloorPreview / discardFloorPreview。
 * 变动标签与楼层面板共用 memory/deltaTags,两处说法一致。
 */
import Icon from '@/components/Icon.vue';
import ModalMask from '@/components/ModalMask.vue';
import { DELTA_OP_LABEL, deltaTagGroups } from '@/memory/deltaTags';
import type { FloorPreview } from '@/memory/engine';
import type { StoredDelta } from '@/memory/types';
import { computed } from 'vue';

const props = defineProps<{ preview: FloorPreview | null; busy?: boolean }>();
const emit = defineEmits<{ (e: 'keep'): void; (e: 'replace'): void }>();

interface Side {
  key: 'current' | 'next';
  label: string;
  text: string;
  chars: number;
  time: string;
  location: string;
  groups: ReturnType<typeof deltaTagGroups>;
}

function timeOf(start?: string, end?: string, label?: string): string {
  const s = start?.trim();
  const e = end?.trim();
  if (s && e && s !== e) return `${s} → ${e}`;
  return s || e || label?.trim() || '';
}

function sideOf(key: Side['key'], label: string, text: string, delta: StoredDelta | undefined, time: string, floor: number): Side {
  const body = text.trim();
  return {
    key, label, time,
    text: body,
    chars: Array.from(body).length,
    location: delta?.location?.trim() ?? '',
    groups: deltaTagGroups(delta, floor).filter(g => g.tags.length > 0),
  };
}

const sides = computed<Side[]>(() => {
  const p = props.preview;
  if (!p) return [];
  return [
    sideOf('current', '现在的', p.current.text ?? '', p.current.delta, timeOf(p.current.timeStart, p.current.timeEnd, p.current.timeLabel), p.floor),
    sideOf('next', '新生成的', p.next.text, p.next.delta, timeOf(p.next.timeStart, p.next.timeEnd), p.floor),
  ];
});

function keep() {
  if (!props.busy) emit('keep');
}
</script>

<template>
  <ModalMask :open="!!preview" @close="keep">
    <div v-if="preview" class="bbs-modal prism-compare" role="dialog" aria-modal="true" :aria-label="`楼层 #${preview.floor} 摘要对比`">
      <header class="bbs-modal-head">
        <span class="bbs-modal-title">楼层 #{{ preview.floor }}：选一份保留</span>
      </header>
      <p class="prism-compare-note">用新的会替换本楼摘要和它带来的状态变化，包含本楼的总结之后重新生成。</p>
      <div class="prism-compare-cols">
        <section v-for="side in sides" :key="side.key" class="prism-compare-col" :class="`is-${side.key}`" :aria-label="side.label">
          <h3 class="prism-compare-label">{{ side.label }}<span class="prism-compare-count">{{ side.chars }} 字</span></h3>
          <p v-if="side.time" class="prism-compare-meta"><Icon name="clock" class="prism-compare-icon" />{{ side.time }}</p>
          <p class="prism-compare-text" :class="{ 'is-muted': !side.text }">{{ side.text || '（没有摘要正文）' }}</p>
          <div class="prism-compare-changes">
            <p v-if="side.location" class="prism-compare-meta">地点：{{ side.location }}</p>
            <div v-for="g in side.groups" :key="g.title" class="prism-compare-group">
              <span class="prism-compare-group-title">{{ g.title }}</span>
              <ul>
                <li v-for="t in g.tags" :key="t.key" :class="`op-${t.op}`">
                  <span class="bbs-op-badge prism-compare-op" :class="`is-${t.op}`">{{ DELTA_OP_LABEL[t.op] }}</span>
                  <span class="prism-compare-tag">
                    <span>{{ t.text }}</span>
                    <span v-if="t.sub" class="prism-compare-sub">{{ t.sub }}</span>
                  </span>
                </li>
              </ul>
            </div>
            <p v-if="!side.groups.length && !side.location" class="prism-compare-none">没有状态变化</p>
          </div>
        </section>
      </div>
      <footer class="bbs-modal-foot">
        <button class="bbs-btn" type="button" :disabled="busy" @click="keep">保留现在的</button>
        <button class="bbs-btn bbs-btn-primary" type="button" :disabled="busy" @click="emit('replace')">{{ busy ? '替换中…' : '用新的' }}</button>
      </footer>
    </div>
  </ModalMask>
</template>

<style scoped>
.prism-compare { max-width: 880px; }
/* 内容长时弹窗内部滚动;两个选择按钮贴在底部,不用滚到最后才能点 */
.prism-compare .bbs-modal-foot { position: sticky; bottom: calc(var(--bbs-modal-pad) * -1); margin: 0 calc(var(--bbs-modal-pad) * -1) calc(var(--bbs-modal-pad) * -1); padding: 14px var(--bbs-modal-pad) 18px; border-top: .5px solid var(--bbs-line); background: var(--bbs-surface); }
.prism-compare-note { margin: 0; font-size: 13.5px; line-height: 1.7; color: var(--bbs-ink-muted); }
/* 两份并排，中间一条细线；弹窗是可滚动的纵向 flex：两栏不能被压扁，否则内容会盖到下面的按钮上 */
.prism-compare-cols { flex-shrink: 0; display: grid; grid-template-columns: 1fr 1fr; }
.prism-compare-col { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.prism-compare-col:first-child { padding-right: 24px; }
.prism-compare-col + .prism-compare-col { padding-left: 24px; border-left: .5px solid var(--bbs-line-strong); }
.prism-compare-label { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; margin: 0; font-size: 15px; font-weight: 600; color: var(--bbs-ink); }
/* 新结果的标题用强调色,一眼分清哪份是新的 */
.prism-compare-col.is-next .prism-compare-label { color: var(--bbs-accent); }
.prism-compare-count { font-size: 13px; font-weight: 400; font-variant-numeric: tabular-nums; color: var(--bbs-ink-muted); }
.prism-compare-meta { margin: 0; font-size: 13px; color: var(--bbs-ink-muted); overflow-wrap: anywhere; }
.prism-compare-icon { margin-right: 4px; vertical-align: -0.15em; }
.prism-compare-text { margin: 0; font: 400 16px/1.85 var(--bbs-font-reading); color: var(--bbs-ink); white-space: pre-wrap; overflow-wrap: anywhere; }
.prism-compare-text.is-muted, .prism-compare-none { color: var(--bbs-ink-muted); }
.prism-compare-changes { display: flex; flex-direction: column; gap: 10px; padding-top: 12px; border-top: .5px solid var(--bbs-line); }
.prism-compare-none { margin: 0; font-size: 13px; }
.prism-compare-group-title { display: block; margin-bottom: 4px; font-size: 13px; color: var(--bbs-ink-muted); }
.prism-compare-group ul { display: flex; flex-direction: column; gap: 6px; margin: 0; padding: 0; list-style: none; }
.prism-compare-group li { display: flex; align-items: flex-start; gap: 8px; font-size: 13.5px; line-height: 1.65; color: var(--bbs-ink); }
/* 徽标外观在 base.css 的 .bbs-op-badge（与楼层面板共用），这里只管与右侧文字的对齐 */
.prism-compare-op { margin-top: 1px; }
.prism-compare-tag { display: flex; flex-direction: column; min-width: 0; overflow-wrap: anywhere; }
.prism-compare-sub { font-size: 12.5px; color: var(--bbs-ink-muted); }
@media (max-width: 640px) {
  .prism-compare-cols { grid-template-columns: 1fr; }
  .prism-compare-col:first-child { padding: 0 0 20px; }
  .prism-compare-col + .prism-compare-col { padding: 18px 0 0; border-left: 0; border-top: .5px solid var(--bbs-line-strong); }
}
</style>
