<script setup lang="ts">
/**
 * 全部重新摘要的确认弹窗：新开一次时写明范围和请求次数，可选起始楼层，保留和替换什么收在标题的 ⓘ 里；
 * 有未完成的记录时先问继续还是重新开始。状态与动作在 pageCtx 的 rebuild 一组。
 */
import InfoTip from '@/components/InfoTip.vue';
import ModalShell from '@/components/ModalShell.vue';
import { computed } from 'vue';
import { useSummaryPage } from './pageCtx';

const page = useSummaryPage();
const { editingBlocked } = page;
const { rebuildOpen, rebuildStep, rebuildFromInput, rebuildHasHorae, rebuildProgressView, rebuildAll, rebuildFloors, chooseRebuildRestart, runRebuild, resumeRebuild } = page.rebuild;

const unfinished = computed(() => {
  const p = rebuildProgressView.value;
  return p && p.next !== null ? p : null;
});
const resuming = computed(() => rebuildStep.value === 'resume' && !!unfinished.value);
const first = computed(() => rebuildAll.value[0]);
const last = computed(() => rebuildAll.value[rebuildAll.value.length - 1]);
const start = computed(() => rebuildFloors.value[0]);
// 填的楼层不是可以重新摘要的 AI 回复时，从它之后的第一个开始；之后没有就不能开始
const startNote = computed(() => {
  const input = rebuildFromInput.value;
  if (input === '' || !Number.isFinite(input)) return '';
  if (!rebuildFloors.value.length) return `#${input} 及之后没有可以重新摘要的楼层。`;
  return start.value !== input ? `#${input} 不是可以重新摘要的 AI 回复，从之后的 #${start.value} 开始。` : '';
});
const remaining = computed(() => (unfinished.value ? unfinished.value.total - unfinished.value.done : 0));
// 范围内还没有摘要的楼层一并摘要，计入请求次数
const unsummarized = computed(() => {
  const pending = new Set(page.pendingFloors.value);
  return rebuildFloors.value.filter(f => pending.has(f)).length;
});
const tip = computed(() => '每层完成后，用新结果替换这层的摘要（包括手动改写过的正文）和模型记录的状态，包含它的旧总结作废后重新合并。在各页面手动添加、修改的物品、角色、计划等保留（1.4.0 之前改的除外）。'
  + (rebuildHasHorae.value ? '从 Horae 迁移来的状态按正文重新推算。' : '')
  + '\n番外楼、没有正文的楼层、导入的旧总结覆盖的楼层和带数据新建对话继承的数据不处理。'
  + '\n可以随时取消，之后从停下的楼层继续。');
</script>

<template>
  <ModalShell v-if="!editingBlocked" :open="rebuildOpen" title="全部重新摘要" :tip="tip" class="bbs-rebuild-modal" @close="rebuildOpen = false">
    <template v-if="resuming && unfinished">
      <p class="bbs-field-hint bbs-rebuild-lead">上次的全部重新摘要没有完成：已完成 {{ unfinished.done }}/{{ unfinished.total }} 层，停在 #{{ unfinished.next }}。继续还需 {{ remaining }} 次摘要请求，失败重试和合并总结另计。</p>
    </template>
    <template v-else>
      <p class="bbs-field-hint bbs-rebuild-lead" role="status">
        <template v-if="rebuildFloors.length">按楼层顺序重新摘要 #{{ start }}–#{{ last }} 的 {{ rebuildFloors.length }} 层 AI 回复<template v-if="unsummarized">（其中 {{ unsummarized }} 层还没有摘要）</template>，共 {{ rebuildFloors.length }} 次摘要请求，失败重试和合并总结另计。</template>
        <template v-else>没有可以重新摘要的楼层。</template>
      </p>
      <label v-if="rebuildAll.length" class="bbs-modal-field">
        <span class="bbs-modal-label">从第几楼开始<InfoTip label="从第几楼开始" text="填写 AI 回复的楼层号，留空从最早的一层开始；之前的楼层保留现有摘要。" /></span>
        <input v-model.number="rebuildFromInput" class="bbs-input" type="number" :min="first" :max="last" step="1" :placeholder="first === undefined ? '' : String(first)" aria-label="从第几楼开始" />
        <span v-if="startNote" class="bbs-field-hint bbs-rebuild-warning" role="status">{{ startNote }}</span>
      </label>
      <p v-if="unfinished" class="bbs-field-hint bbs-rebuild-warning">开始后放弃上次未完成的进度（已完成 {{ unfinished.done }}/{{ unfinished.total }} 层）。</p>
      <p class="bbs-field-hint bbs-rebuild-warning">升级插件不需要全部重新摘要。开始前请先用酒馆的「管理聊天文件」导出聊天备份。</p>
    </template>
    <template #footer>
      <button class="bbs-btn" type="button" @click="rebuildOpen = false">取消</button>
      <template v-if="resuming">
        <button class="bbs-btn" type="button" @click="chooseRebuildRestart">重新开始…</button>
        <button class="bbs-btn bbs-btn-primary" type="button" @click="resumeRebuild">继续</button>
      </template>
      <button v-else class="bbs-btn bbs-btn-danger" type="button" :disabled="!rebuildFloors.length" @click="runRebuild">开始全部重新摘要</button>
    </template>
  </ModalShell>
</template>

<style scoped>
/* 全部重新摘要弹窗：首段写范围和请求次数，警示语用警告色（间隔由弹窗统一给） */
.bbs-rebuild-lead { color: var(--bbs-ink); }
.bbs-rebuild-warning { color: var(--bbs-warning); }
.bbs-rebuild-modal .bbs-modal-field .bbs-field-hint { margin: 0; }
</style>
