<script setup lang="ts">
/**
 * 本楼的状态变动:按类目分区,每条一行(徽标 + 主文本 + 副文本);点一条就地展开编辑表单(DeltaTagEditor)。
 * 从 FloorPanel.vue 拆出,行为不变。番外楼只读。
 */
import { inject } from 'vue';
import FloorSection from './FloorSection.vue';
import DeltaTagEditor from './DeltaTagEditor.vue';
import { DELTA_OP_LABEL, type DeltaTagGroup } from '@/memory/deltaTags';
import { LEAF_EDIT } from './useLeafEdit';

defineProps<{ groups: DeltaTagGroup[]; omit: boolean }>();

const leafEdit = inject(LEAF_EDIT);
if (!leafEdit) throw new Error('DeltaGroups 需要在 FloorPanel 内使用');
const { editKey, editTag } = leafEdit;
</script>

<template>
  <div class="bbs-fp-groups">
    <template v-for="g in groups" :key="g.title">
      <FloorSection v-if="g.tags.length" :title="g.title">
        <div class="bbs-fp-flow">
          <template v-for="tag in g.tags" :key="tag.key">
            <DeltaTagEditor v-if="editKey === tag.key" :tag="tag" />
            <!-- 只读态:徽标钉左上 + 主文本一行 + 副文本(细节)另起淡色一行 -->
            <button
              v-else
              class="bbs-fp-tagline is-btn"
              :class="'op-' + tag.op"
              type="button"
              :disabled="omit"
              :title="omit ? '' : '编辑此条变动'"
              @click="editTag(tag)"
            >
              <span class="bbs-op-badge bbs-fp-op" :class="`is-${tag.op}`">{{ DELTA_OP_LABEL[tag.op] }}</span>
              <span class="bbs-fp-tagbody">
                <span class="bbs-fp-tagmain">{{ tag.text }}</span>
                <span v-if="tag.sub" class="bbs-fp-tagsub">{{ tag.sub }}</span>
              </span>
            </button>
          </template>
        </div>
      </FloorSection>
    </template>
  </div>
</template>

<style scoped>
.bbs-fp-groups { display: flex; flex-direction: column; gap: 16px; margin-top: 16px; }
.bbs-fp-flow { display: flex; flex-direction: column; min-width: 0; }
/* 一条变动一行，整行可点编辑：平时没有底色，停上去才亮；左右外扩，文字仍和标题对齐 */
.bbs-fp-tagline { display: flex; align-items: flex-start; gap: 10px; width: calc(100% + 24px); margin: 0 -12px; padding: 7px 12px; border: 0; border-radius: 12px; background: transparent; color: var(--bbs-ink); text-align: left; transition: background var(--bbs-dur) var(--bbs-ease); }
.bbs-fp-tagline.is-btn { cursor: pointer; }
.bbs-fp-tagline.is-btn:hover:not(:disabled) { background: var(--bbs-tint); }
.bbs-fp-tagline:disabled { cursor: default; }
/* 变动徽标的外观在 base.css 的 .bbs-op-badge（与重新生成对比共用），这里只管与右侧文字的对齐 */
.bbs-fp-op { margin-top: 1px; }
.bbs-fp-tagbody { display: flex; flex: 1 1 auto; flex-direction: column; gap: 1px; min-width: 0; }
.bbs-fp-tagmain { font-size: 14px; line-height: 1.6; color: var(--bbs-ink); word-break: break-word; }
.bbs-fp-tagsub { font-size: 13px; line-height: 1.65; color: var(--bbs-ink-muted); word-break: break-word; }
/* 手机与触屏：条目加高到 40px 以上，便于点按 */
@media (max-width: 640px), (pointer: coarse) { .bbs-fp-tagline { padding-top: 10px; padding-bottom: 10px; } }
</style>
