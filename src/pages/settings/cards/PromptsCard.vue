<script setup lang="ts">
/* 自定义提示词：列表（摘要/总结/二次总结/任务说明/时间标签，以及创作规划的生成、注入指引、推进条件检查），点开在弹窗里编辑。 */
import BbsSelect from '@/components/BbsSelect.vue';
import Collapsible from '@/components/Collapsible.vue';
import Icon from '@/components/Icon.vue';
import { apiSettings, type ApiSettings } from '@/api/settings';
import { ref } from 'vue';
import { isCustom, promptSync, PROMPT_METAS } from '../promptMeta';
import PromptDialog from './PromptDialog.vue';
import SettingRow from '../SettingRow.vue';

const TASK_MODE_OPTIONS: { value: ApiSettings['taskContextMode']; label: string }[] = [
  { value: 'default', label: '内置中性说明' },
  { value: 'custom', label: '自定义（可留空）' },
  { value: 'disabled', label: '禁用' },
];

const BOUNDARY_OPTIONS: { value: ApiSettings['contentBoundary']; label: string }[] = [
  { value: 'auto', label: '自动（按模型名）' },
  { value: 'always', label: '始终发送' },
  { value: 'never', label: '不发送' },
];

const STYLE_OPTIONS: { value: ApiSettings['promptStyle']; label: string }[] = [
  { value: 'compact', label: '精简版' },
  { value: 'classic', label: '旧版' },
];

const dialog = ref<InstanceType<typeof PromptDialog> | null>(null);
</script>

<template>
  <Collapsible class="prism-settings-card" title="自定义提示词" :open="false">
    <SettingRow
      kind="num" as="div" label="内置提示词版本"
      tip="「精简」指提示词本身：规则篇幅约为旧版的三分之一，写出的总结反而更长，留下的事实更多。旧版是 1.4.17 及以前的文本。&#10;切换后只影响新写的摘要和总结，已自定义的提示词不受影响。"
    >
      <BbsSelect v-model="apiSettings.promptStyle" :options="STYLE_OPTIONS" class="prism-mode-select" aria-label="内置提示词版本" />
    </SettingRow>
    <SettingRow kind="num" as="div" label="任务说明模式" tip="切换模式时，自定义内容会保留。「禁用」只是不发送这段说明，输出格式要求照常发送。">
      <BbsSelect v-model="apiSettings.taskContextMode" :options="TASK_MODE_OPTIONS" class="prism-mode-select" aria-label="任务说明模式" />
    </SettingRow>
    <SettingRow
      kind="num" as="div" label="内容边界"
      tip="内置规则开头的一段，说明各类虚构剧情（包括亲密内容、冲突与非自愿情节等）都按正文如实记录。「自动」在模型名含 deepseek 时不发送，其他模型发送；中转站给 DeepSeek 起了别名时，请选「不发送」。"
    >
      <BbsSelect v-model="apiSettings.contentBoundary" :options="BOUNDARY_OPTIONS" class="prism-mode-select" aria-label="内容边界" />
    </SettingRow>
    <ul class="bbs-prompt-list">
      <li v-for="m in PROMPT_METAS" :key="m.key" class="bbs-prompt-item">
        <button class="bbs-prompt-open" type="button" @click="dialog?.open(m)">
          <span class="bbs-prompt-name">{{ m.label }}</span>
          <span class="bbs-prompt-state" :class="{ 'is-custom': isCustom(m.key), 'is-outdated': promptSync(m) === 'outdated' }">
            {{ m.key === 'jailbreak' && apiSettings.taskContextMode === 'disabled' ? '已禁用' : promptSync(m) === 'outdated' ? '内置已更新' : isCustom(m.key) ? '已自定义' : '默认' }}
          </span>
          <Icon name="edit" class="bbs-prompt-edit" />
        </button>
      </li>
    </ul>

    <PromptDialog ref="dialog" />
  </Collapsible>
</template>

<style scoped>
/* 三个下拉：按选项文字定宽，与其他设置行的控件同在右侧。带父级压过 BbsSelect 根节点的 width:100% */
.bbs-num-row .prism-mode-select { width: auto; min-width: 176px; max-width: 100%; }

/* —— 自定义提示词列表：一行一项，点行进弹窗编辑；宽时两列 —— */
.bbs-prompt-list { display: grid; grid-template-columns: minmax(0, 1fr); column-gap: 40px; margin: 12px 0 0; padding: 0; list-style: none; }
.bbs-prompt-item { min-width: 0; border-top: .5px solid var(--bbs-line); }
.bbs-prompt-open { display: flex; align-items: center; gap: 12px; width: 100%; min-height: 54px; padding: 8px 0; border: 0; background: transparent; color: var(--bbs-ink); text-align: left; cursor: pointer; }
.bbs-prompt-name { flex: 1 1 auto; min-width: 0; font-size: 14px; line-height: 1.6; overflow-wrap: anywhere; }
.bbs-prompt-open:hover .bbs-prompt-name { color: var(--bbs-accent); }
/* 状态：默认次要色，改过的用强调色，内置在改过之后又更新了用提醒色（点开编辑能看差异） */
.bbs-prompt-state { flex: 0 0 auto; font-size: 13px; white-space: nowrap; color: var(--bbs-ink-muted); }
.bbs-prompt-state.is-custom { color: var(--bbs-accent); }
.bbs-prompt-state.is-outdated { color: var(--bbs-warning); }
.bbs-prompt-edit { flex: 0 0 auto; font-size: 15px; color: var(--bbs-ink-muted); }
.bbs-prompt-open:hover .bbs-prompt-edit { color: var(--bbs-accent); }
@container prism-settings (min-width: 760px) { .bbs-prompt-list { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
</style>
