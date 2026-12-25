<script setup lang="ts">
/* 注入设置：生成正文时注入的记忆，预算总量及包含的状态。份额的分配见 memory/budget.ts 的 budgetLayout。 */
import Collapsible from '@/components/Collapsible.vue';
import InfoTip from '@/components/InfoTip.vue';
import { apiSettings, normalizeMemoryBudgetTokens } from '@/api/settings';
import { fitTimeTagPrompt } from '@/memory/budget';
import { timeTagPrompt } from '@/memory/timeTag';
import { computed } from 'vue';
import SettingRow from '../SettingRow.vue';

/** 时间标签提示词超出预算中留给它的上限（启用自动摘要时才发送，才需要提醒）。内置版本总能放下，只有过长的自定义版本会超出。 */
const timeTagOverBudget = computed(() => apiSettings.autoSummaryEnabled && !fitTimeTagPrompt(timeTagPrompt()));
/** 预算输完（失焦或回车）再规整：清空按 0（不限制），其他值钳到 2000–50000。 */
function onBudgetChange() {
  apiSettings.memoryBudgetTokens = normalizeMemoryBudgetTokens(apiSettings.memoryBudgetTokens);
}
</script>

<template>
  <!-- 卡片默认收起；只有时间标签提示词超出预算时自动展开，免得警告藏在收起的卡片里 -->
  <Collapsible class="prism-settings-card" title="注入设置" :open="timeTagOverBudget">
    <p v-if="timeTagOverBudget" class="bbs-callout is-warning">自定义的时间标签提示词太长，放不进注入预算，目前整段未发送。请改短，或把预算填 0。</p>
    <SettingRow
      kind="num"
      label="记忆注入预算"
      tip="每次注入正文的记忆最多多少 token（粗略估算）。0 为不限制（默认），填写时最少按 2000 计算。&#10;历史、状态、召回约占 45%、40%、15%，超出时整条省略，不删除存档。填写后，双子札记的安排和创作规划读取的内容也有上限。"
    >
      <input v-model.number="apiSettings.memoryBudgetTokens" class="bbs-input bbs-num" type="number" min="0" max="50000" step="500" @change="onBudgetChange" />
    </SettingRow>
    <SettingRow
      label="仅注入剧情摘要"
      tip="适合自带变量系统的角色卡。开启后，时间地点、人物、物品、计划、变量等当前状态都不再注入正文，下面的开关随之失效；这些内容照常记录，可在棱镜宝书中查看。"
    >
      <input v-model="apiSettings.summaryOnlyMode" type="checkbox" role="switch" class="bbs-checkbox bbs-switch" />
    </SettingRow>

    <hr class="bbs-rule" />

    <div class="bbs-field-head prism-injection-head">
      <span class="bbs-field-label">注入的状态<InfoTip label="注入的状态" text="只影响正文模型看到的内容，摘要照常分析和记录；「角色对主角的了解」和「亲密记录」例外，关闭后也不再记录。时间地点、计划悬念和自定义变量没有单独的开关。" /></span>
    </div>

    <SettingRow label="眼下局势" tip="当前局面、在场人物、互动张力和即将发生的事，用于衔接当前场面。">
      <input v-model="apiSettings.injection.sceneFocus" type="checkbox" role="switch" class="bbs-checkbox bbs-switch" :disabled="apiSettings.summaryOnlyMode" />
    </SettingRow>

    <SettingRow label="生活档案" tip="主角和主要角色的生活档案。置顶条目（最多 5 条）始终发送，其余每轮补到合计 6 条（置顶多时至少再发 3 条），关键词出现在最近正文中的优先。">
      <input v-model="apiSettings.injection.lifeDetails" type="checkbox" role="switch" class="bbs-checkbox bbs-switch" :disabled="apiSettings.summaryOnlyMode" />
    </SettingRow>

    <SettingRow label="主角信息">
      <input v-model="apiSettings.injection.protagonist" type="checkbox" role="switch" class="bbs-checkbox bbs-switch" :disabled="apiSettings.summaryOnlyMode" />
    </SettingRow>

    <SettingRow label="场景信息" tip="当前地点及其上级地点发送详情，其他地点只发送名称。NPC 名册、物品信息和信息差要靠它判断谁在场，关闭后这三项也不发送。">
      <input v-model="apiSettings.injection.scenes" type="checkbox" role="switch" class="bbs-checkbox bbs-switch" :disabled="apiSettings.summaryOnlyMode" />
    </SettingRow>

    <SettingRow label="NPC 名册" tip="主要角色发送档案与当前状态；NPC 在场的发送完整信息，同一区域的从简，不在场的只发送一行（最近正文提到的优先，按最近出场补足到 24 人）。需开启场景信息。">
      <input v-model="apiSettings.injection.npcs" type="checkbox" role="switch" class="bbs-checkbox bbs-switch" :disabled="apiSettings.summaryOnlyMode || !apiSettings.injection.scenes" />
    </SettingRow>

    <SettingRow label="角色好感估计" tip="NPC 名册附带的五档好感（内心好感、外在态度和说明）。角色卡自带好感系统时可以关闭，好感照常记录。需开启 NPC 名册和场景信息。">
      <input v-model="apiSettings.injection.npcAffinity" type="checkbox" role="switch" class="bbs-checkbox bbs-switch" :disabled="apiSettings.summaryOnlyMode || !apiSettings.injection.npcs || !apiSettings.injection.scenes" />
    </SettingRow>

    <SettingRow label="物品信息" tip="随身和可及的物品发送完整信息，存放在别处的只发送名字和数量。需开启场景信息。">
      <input v-model="apiSettings.injection.items" type="checkbox" role="switch" class="bbs-checkbox bbs-switch" :disabled="apiSettings.summaryOnlyMode || !apiSettings.injection.scenes" />
    </SettingRow>

    <SettingRow label="信息差" tip="提醒正文模型在场的角色对哪些事不知情，避免角色说出自己不知道的事。每次最多 12 条。需开启 NPC 名册和场景信息。">
      <input v-model="apiSettings.injection.secrets" type="checkbox" role="switch" class="bbs-checkbox bbs-switch" :disabled="apiSettings.summaryOnlyMode || !apiSettings.injection.npcs || !apiSettings.injection.scenes" />
    </SettingRow>

    <SettingRow
      label="角色对主角的了解"
      tip="开启后，摘要时记录每个角色知道或以为的主角的事，并注入正文（每人最近 15 条）。没有记下的主角私事按角色不知道处理，避免角色凭人设或世界书说出不该知道的事。&#10;关闭后不再记录也不注入，已有记录保留。默认关闭。"
    >
      <input v-model="apiSettings.injection.knowledge" type="checkbox" role="switch" class="bbs-checkbox bbs-switch" />
    </SettingRow>

    <SettingRow
      label="亲密记录"
      tip="开启后，摘要时在角色档案里记录该角色与主角发生性行为的次数、避孕措施和事后约定，并注入正文，使前后一致；每次摘要请求多约 1200 字。注入需开启 NPC 名册和场景信息。&#10;关闭后不再记录也不注入，已有记录保留。默认关闭。"
    >
      <input v-model="apiSettings.injection.intimacy" type="checkbox" role="switch" class="bbs-checkbox bbs-switch" />
    </SettingRow>

    <SettingRow
      label="伤势进展提醒"
      tip="主角、主要角色及在场、同区域角色的伤情超过一天没有更新时，提醒正文模型写到伤处时按轻重写出进展。伤情记录更新后重新计时。&#10;主角需开启「主角信息」，其他角色需开启「NPC 名册」。"
    >
      <input v-model="apiSettings.injection.injuryReminder" type="checkbox" role="switch" class="bbs-checkbox bbs-switch" :disabled="apiSettings.summaryOnlyMode" />
    </SettingRow>
  </Collapsible>
</template>

<style scoped>
.prism-injection-head { margin: 10px 0 2px; }
.prism-injection-head > .bbs-field-label { font-size: 13px; color: var(--bbs-ink-muted); }
</style>
