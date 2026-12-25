<script setup lang="ts">
/* 副 API：摘要和总结分别指定渠道；渠道列表只读展示，编辑/新建都在弹窗里进行，避免一长列表平铺误触。 */
import BbsSelect from '@/components/BbsSelect.vue';
import Collapsible from '@/components/Collapsible.vue';
import Icon from '@/components/Icon.vue';
import InfoTip from '@/components/InfoTip.vue';
import { apiSettings } from '@/api/settings';
import { computed, ref } from 'vue';
import ChannelDialog from './ChannelDialog.vue';

/** 任务指派下拉:空串 = 跟随主 API,其余为副渠道 id(未命名渠道给个占位名,免空白选项) */
const channelOptions = computed(() => [
  { value: '', label: '跟随主 API' },
  ...apiSettings.channels.map(c => ({ value: c.id, label: c.name || '未命名渠道' })),
]);

const ASSIGN_TIP = '「跟随主 API」使用酒馆当前连接的 API，最大回复和预填充在「摘要设置」里调整。\n副 API 推荐 DeepSeek 或豆包；不推荐 Gemini（安全过滤较严）。';

const dialog = ref<InstanceType<typeof ChannelDialog> | null>(null);
</script>

<template>
  <Collapsible class="prism-settings-card" title="副 API" :open="false">
    <!-- 任务指派 -->
    <div class="bbs-field bbs-assign">
      <div class="bbs-assign-row">
        <span class="bbs-field-label">摘要使用<InfoTip label="摘要和总结使用的 API" :text="ASSIGN_TIP" /></span>
        <BbsSelect v-model="apiSettings.assignments.summary" :options="channelOptions" class="bbs-assign-select" aria-label="摘要使用的渠道" />
      </div>
      <div class="bbs-assign-row">
        <span class="bbs-field-label">总结使用</span>
        <BbsSelect v-model="apiSettings.assignments.resummary" :options="channelOptions" class="bbs-assign-select" aria-label="总结使用的渠道" />
      </div>
    </div>

    <hr class="bbs-rule" />

    <!-- 渠道:顶部添加按钮 + 紧凑只读列表(点行进弹窗编辑),不再一长列表单平铺 -->
    <div class="bbs-channel-bar">
      <span class="bbs-field-label">渠道</span>
      <button class="bbs-btn bbs-btn-sm" type="button" @click="dialog?.openNew()">
        <Icon name="plus" /> 添加渠道
      </button>
    </div>

    <ul v-if="apiSettings.channels.length" class="bbs-channel-list">
      <li v-for="ch in apiSettings.channels" :key="ch.id" class="bbs-channel-item">
        <button class="bbs-channel-open" type="button" :title="'编辑渠道：' + (ch.name || '未命名渠道')" @click="dialog?.openExisting(ch.id)">
          <span class="bbs-channel-item-name">{{ ch.name || '未命名渠道' }}</span>
          <span class="bbs-channel-item-model" :title="ch.model || '未设模型'">{{ ch.model || '未设模型' }}</span>
          <Icon name="edit" class="prism-channel-edit" />
        </button>
      </li>
    </ul>
    <p v-else class="bbs-field-hint">暂无渠道</p>

    <ChannelDialog ref="dialog" />
  </Collapsible>
</template>

<style scoped>
/* 任务指派：标签与下拉同行，宽度不足时换到下一行 */
.bbs-assign { display: flex; flex-direction: column; gap: 10px; }
.bbs-assign-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px 20px; }
.bbs-assign-row > .bbs-field-label { flex: 0 0 90px; }
/* 带上父级选择器是为了压过 BbsSelect 根节点自带的 width:100%——两者同特异度时靠
   样式表先后决定胜负,那取决于打包顺序,不可靠 */
.bbs-assign-row .bbs-assign-select { flex: 1 1 190px; min-width: 0; max-width: 100%; }

/* 渠道：一行一个，点行进弹窗编辑，之间一条细线 */
.bbs-channel-bar { margin: 0; }
.bbs-channel-list { margin: 0; padding: 0; list-style: none; }
.bbs-channel-item { border-top: .5px solid var(--bbs-line); }
.bbs-channel-list { margin-top: 12px; }
.bbs-channel-open { display: flex; align-items: center; justify-content: space-between; gap: 14px; width: 100%; min-width: 0; min-height: 54px; padding: 10px 0; border: 0; background: transparent; color: var(--bbs-ink); text-align: left; cursor: pointer; }
.bbs-channel-open:hover .bbs-channel-item-name { color: var(--bbs-accent); }
/* 渠道名完整显示，允许换行；模型名次要，过长截断，不挤占名字 */
.bbs-channel-item-name { flex: 1 1 auto; min-width: 0; font-size: 14.5px; font-weight: 500; word-break: break-word; }
.bbs-channel-item-model { flex: 0 1 auto; min-width: 0; max-width: 48%; overflow: hidden; font-size: 13px; white-space: nowrap; text-overflow: ellipsis; color: var(--bbs-ink-muted); }
.prism-channel-edit { flex: 0 0 auto; font-size: 15px; color: var(--bbs-ink-muted); }
.bbs-channel-open:hover .prism-channel-edit { color: var(--bbs-accent); }
.bbs-field-hint { margin: 12px 0 0; }
@container prism-settings (max-width: 520px) {
  .bbs-assign-row { flex-direction: column; align-items: stretch; gap: 6px; }
  .bbs-assign-row > .bbs-field-label { flex: 0 0 auto; }
  .bbs-assign-row .bbs-assign-select { flex: initial; width: 100%; }
  .bbs-channel-open { flex-wrap: wrap; gap: 0 8px; }
  .bbs-channel-item-name { flex-basis: calc(100% - 30px); }
  .bbs-channel-item-model { order: 3; flex-basis: 100%; max-width: 100%; white-space: normal; overflow-wrap: anywhere; }
}
</style>
