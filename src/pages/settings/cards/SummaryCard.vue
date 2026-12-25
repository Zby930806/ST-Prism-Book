<script setup lang="ts">
/* 摘要设置：摘要时机、摘要与总结的篇幅、全文保留范围、总结合并频率、失败重试次数、总结写完后的核对、跟随主 API 时的请求参数和回看原文补全角色档案。 */
import BbsSelect from '@/components/BbsSelect.vue';
import Collapsible from '@/components/Collapsible.vue';
import { mainApiTokenState } from '@/api/client';
import {
  apiSettings,
  MAIN_API_FALLBACK_TOKENS,
  MAIN_API_MAX_TOKENS_MAX,
  MAIN_API_MAX_TOKENS_MIN,
  normalizeKeepRecent,
  normalizeMainApiMaxTokens,
  normalizeNonNegativeInt,
  normalizeResummary2MaxChars,
  normalizeResummaryMaxChars,
  normalizeSummaryDelay,
  normalizeSummaryMaxChars,
  normalizeSummaryThreshold,
  RESUMMARY2_MAX_CHARS_MAX,
  RESUMMARY2_MAX_CHARS_MIN,
  RESUMMARY_MAX_CHARS_MAX,
  RESUMMARY_MAX_CHARS_MIN,
  SUMMARY_DELAY_MAX,
  SUMMARY_MAX_CHARS_MAX,
  SUMMARY_MAX_CHARS_MIN,
  type Verbosity,
} from '@/api/settings';
import { RESUMMARY2_AUTO_FACTOR, resummary2MaxChars, resummaryWordsRange } from '@/memory/prompts';
import { computed } from 'vue';
import SettingRow from '../SettingRow.vue';

const VERBOSITY_OPTIONS: { value: Verbosity; label: string }[] = [
  { value: 'detailed', label: '详细' },
  { value: 'concise', label: '精简' },
];

/* 延后摘要：设置里存的是数字（0–2），下拉的值是字符串，这里互相转换。 */
const SUMMARY_DELAY_OPTIONS = Array.from({ length: SUMMARY_DELAY_MAX + 1 }, (_, n) => ({ value: String(n), label: n ? `延后 ${n} 条回复` : '不延后' }));
const summaryDelay = computed({
  get: () => String(normalizeSummaryDelay(apiSettings.summaryDelayFloors)),
  set: (value: string) => { apiSettings.summaryDelayFloors = normalizeSummaryDelay(Number(value)); },
});
/* 延后时，发消息那一刻还没写摘要的回复有几条：延后的条数加最新一条；打开「回复结束后立即摘要」时少一条（上一条回复结束时已经写到往前数的那条）。
   多于「保留最近 AI 消息数」时提示一句：没写摘要的回复不会隐藏，实际以全文发送的比保留数多。 */
const summaryDelayPending = computed(() => normalizeSummaryDelay(apiSettings.summaryDelayFloors) + (apiSettings.summarizeOnReplyEnd ? 0 : 1));
const summaryDelayExceedsKeep = computed(() => apiSettings.autoSummaryEnabled && normalizeSummaryDelay(apiSettings.summaryDelayFloors) > 0
  && summaryDelayPending.value > 1 && summaryDelayPending.value > normalizeKeepRecent(apiSettings.keepRecent));

/* 数字输入框输完（失焦或回车）再规整：清空或填了范围外的数时回到有效值，输入过程中不打断。
   与载入设置时的规整相同（settings.ts）；总结阈值填 1 与 0 一样不会总结，统一改成 0；总结字数清空时为 0（自动）。 */
function onSummaryMaxCharsChange() {
  apiSettings.summaryMaxChars = normalizeSummaryMaxChars(apiSettings.summaryMaxChars, apiSettings.verbosity);
}
const commit = {
  resummaryMaxChars: () => { apiSettings.resummaryMaxChars = normalizeResummaryMaxChars(apiSettings.resummaryMaxChars); },
  resummary2MaxChars: () => { apiSettings.resummary2MaxChars = normalizeResummary2MaxChars(apiSettings.resummary2MaxChars); },
  keepRecent: () => { apiSettings.keepRecent = normalizeKeepRecent(apiSettings.keepRecent); },
  leafBatchThreshold: () => { apiSettings.leafBatchThreshold = normalizeSummaryThreshold(apiSettings.leafBatchThreshold, 12); },
  leafKeepRecent: () => { apiSettings.leafKeepRecent = normalizeNonNegativeInt(apiSettings.leafKeepRecent, 3); },
  resummaryThreshold: () => { apiSettings.resummaryThreshold = normalizeSummaryThreshold(apiSettings.resummaryThreshold, 6); },
  higherResummaryThreshold: () => { apiSettings.higherResummaryThreshold = normalizeSummaryThreshold(apiSettings.higherResummaryThreshold, 3); },
  recentResolvedPlansCount: () => { apiSettings.recentResolvedPlansCount = normalizeNonNegativeInt(apiSettings.recentResolvedPlansCount, 5); },
  summaryMaxRetries: () => { apiSettings.summaryMaxRetries = normalizeNonNegativeInt(apiSettings.summaryMaxRetries, 1); },
  mainApiMaxTokens: () => { apiSettings.mainApiMaxTokens = normalizeMainApiMaxTokens(apiSettings.mainApiMaxTokens); },
};

/**
 * 当前总结（L1）的目标字数和二次总结的字数上限，直接取内置提示词用的值（prompts.ts 的 resummaryWordsRange、resummary2MaxChars）：
 * 总结字数为 0（自动）时按字数档位，摘要字数高于 300 时按同一比例放大，最多 3 倍；二次总结字数为 0 时取总结字数上限的 1.5 倍。
 */
const resummaryRange = computed(() => {
  const { min, max } = resummaryWordsRange();
  return `${min}–${max}`;
});
const resummary2Cap = computed(() => resummary2MaxChars());
</script>

<template>
  <Collapsible class="prism-settings-card" title="摘要设置" section="summary-settings" :open="false">
    <SettingRow label="启用自动摘要" tip="自动摘要并隐藏旧楼层，同时启用正文时间标签（剧情时间的锚点）和积压拦截（有楼层漏摘时拦截发送，提示补摘）。">
      <input v-model="apiSettings.autoSummaryEnabled" type="checkbox" role="switch" class="bbs-checkbox bbs-switch" />
    </SettingRow>
    <SettingRow
      label="回复结束后立即摘要"
      tip="默认在发送下一条消息时，才写上一条回复的摘要；打开后，回复一结束就在后台写。之后重抽、翻页或续写这条回复时要重写，每次多用一个请求。"
    >
      <input v-model="apiSettings.summarizeOnReplyEnd" type="checkbox" role="switch" class="bbs-checkbox bbs-switch" :disabled="!apiSettings.autoSummaryEnabled" />
    </SettingRow>
    <SettingRow
      kind="num"
      as="div"
      label="延后摘要"
      tip="默认在第 2 条回复开始生成时，写第 1 条回复的摘要；延后 1 条则等到第 3 条，延后 2 条再晚一条。适合经常回头重抽、修改或删掉最近的回复，不会白写摘要。&#10;请求次数不变。没写摘要的回复照常以全文发送，物品、变量、计划等当前状态相应晚一到两条回复更新。需开启「启用自动摘要」。"
    >
      <BbsSelect v-model="summaryDelay" :options="SUMMARY_DELAY_OPTIONS" class="bbs-select-narrow bbs-select-delay" aria-label="延后摘要" />
    </SettingRow>
    <p v-if="summaryDelayExceedsKeep" class="bbs-callout is-warning" role="status">
      最近 {{ summaryDelayPending }} 条回复会以全文发送，多于「保留最近 AI 消息数」的 {{ apiSettings.keepRecent }} 条，建议调到 {{ summaryDelayPending }}。
    </p>
    <SettingRow
      kind="num"
      label="摘要字数"
      :tip="`要求每楼摘要不超过这个字数（含标点），信息较少时会更短。可填 ${SUMMARY_MAX_CHARS_MIN}–${SUMMARY_MAX_CHARS_MAX}，默认 300。只对内置摘要提示词生效；模型写超或手动改长时照常保存。`"
    >
      <input v-model.number="apiSettings.summaryMaxChars" class="bbs-input bbs-num" type="number" :min="SUMMARY_MAX_CHARS_MIN" :max="SUMMARY_MAX_CHARS_MAX" @change="onSummaryMaxCharsChange" />
    </SettingRow>
    <SettingRow
      kind="num"
      as="div"
      label="字数档位"
      tip="详细：总结 600–1000 字，二次总结约为输入的 40%–50%。&#10;精简：总结 300–600 字，二次总结约为输入的 30%–40%。&#10;「摘要字数」高于 300 时，总结字数按同一比例放大，最多 3 倍。「总结字数」填了数值时以数值为准。只影响内置提示词，已生成的总结不会重写。"
    >
      <BbsSelect v-model="apiSettings.verbosity" :options="VERBOSITY_OPTIONS" class="bbs-select-narrow" aria-label="字数档位" />
    </SettingRow>
    <SettingRow
      kind="num"
      label="总结字数"
      :tip="`每条总结（L1）的字数上限，可填 ${RESUMMARY_MAX_CHARS_MIN}–${RESUMMARY_MAX_CHARS_MAX}。填 0 按字数档位和摘要字数自动计算，当前为 ${resummaryRange} 字；内置提示词用精简版时，上限放宽到输入的一半（精简档四成）。已生成的总结不会重写。`"
    >
      <input v-model.number="apiSettings.resummaryMaxChars" class="bbs-input bbs-num" type="number" min="0" :max="RESUMMARY_MAX_CHARS_MAX" @change="commit.resummaryMaxChars" />
    </SettingRow>
    <SettingRow
      kind="num"
      label="二次总结字数"
      :tip="`每条二次总结（L2 及以上）的字数上限，可填 ${RESUMMARY2_MAX_CHARS_MIN}–${RESUMMARY2_MAX_CHARS_MAX}。填 0 取总结字数上限的 ${RESUMMARY2_AUTO_FACTOR} 倍，当前为 ${resummary2Cap} 字。内置提示词用精简版时只作参考，场合多时会超过。已生成的二次总结不会重写。`"
    >
      <input v-model.number="apiSettings.resummary2MaxChars" class="bbs-input bbs-num" type="number" min="0" :max="RESUMMARY2_MAX_CHARS_MAX" @change="commit.resummary2MaxChars" />
    </SettingRow>
    <SettingRow kind="num" label="保留最近 AI 消息数" tip="最近这些 AI 回复以全文发送；更早的楼层自动隐藏，改为发送摘要。默认 4。">
      <input v-model.number="apiSettings.keepRecent" class="bbs-input bbs-num" type="number" min="0" @change="commit.keepRecent" />
    </SettingRow>
    <SettingRow kind="num" label="每次总结几条摘要" tip="摘要达到这个数量时合并为一条总结（不计用户楼层）。填 0 关闭自动总结，默认 12。">
      <input v-model.number="apiSettings.leafBatchThreshold" class="bbs-input bbs-num" type="number" min="0" @change="commit.leafBatchThreshold" />
    </SettingRow>
    <SettingRow
      kind="num"
      label="总结时保留摘要数"
      tip="总结时，最新的若干条摘要不合并。例如每次总结 12 条、此处填 3：摘要达到 15 条时合并最旧的 12 条。填 0 时达到数量后全部合并，默认 3。"
    >
      <input v-model.number="apiSettings.leafKeepRecent" class="bbs-input bbs-num" type="number" min="0" @change="commit.leafKeepRecent" />
    </SettingRow>
    <SettingRow kind="num" label="二次总结" tip="总结（L1）达到这个数量时，合并为一条二次总结（L2）。填 0 关闭，默认 6。">
      <input v-model.number="apiSettings.resummaryThreshold" class="bbs-input bbs-num" type="number" min="0" @change="commit.resummaryThreshold" />
    </SettingRow>
    <SettingRow kind="num" label="高层总结" tip="L2 及更高层的总结达到这个数量时，再向上合并一层，字数上限同「二次总结字数」。填 0 关闭，默认 3。">
      <input v-model.number="apiSettings.higherResummaryThreshold" class="bbs-input bbs-num" type="number" min="0" @change="commit.higherResummaryThreshold" />
    </SettingRow>
    <SettingRow
      kind="num"
      label="附带近期已完成计划"
      tip="在状态中附上最近了结的计划和悬念（各取这么多条），避免模型把已了结的事当作未完成。填 0 不附带，默认 5。"
    >
      <input v-model.number="apiSettings.recentResolvedPlansCount" class="bbs-input bbs-num" type="number" min="0" @change="commit.recentResolvedPlansCount" />
    </SettingRow>
    <SettingRow kind="num" label="失败重试次数" tip="摘要或总结报错、返回内容无法解析或没有通过校验时，最多重试这么多次。密钥错误、额度不足、输出被截断等重试无效的错误不重试。填 0 不重试，默认 1。">
      <input v-model.number="apiSettings.summaryMaxRetries" class="bbs-input bbs-num" type="number" min="0" @change="commit.summaryMaxRetries" />
    </SettingRow>
    <SettingRow
      label="总结写完后核对"
      tip="每次总结写完后多用一个请求（默认设置下大约每 12 楼一次），让模型对照输入，改正写错的人物、日期、数量、地点和结果。只替换写错的句子；核对失败时总结照原样保存。逐楼摘要不核对。"
    >
      <input v-model="apiSettings.resummarySelfCheck" type="checkbox" role="switch" class="bbs-checkbox bbs-switch" />
    </SettingRow>
    <SettingRow
      kind="num"
      label="跟随主 API 时的最大回复"
      :tip="`摘要或总结跟随主 API 时，请求期间把酒馆的最大回复临时设为这个值（tokens，包含思考过程），不影响正文的回复长度。可填 ${MAIN_API_MAX_TOKENS_MIN}–${MAIN_API_MAX_TOKENS_MAX}，默认 32000，不能超过模型的单次输出上限；大于 ${MAIN_API_FALLBACK_TOKENS} 时，请求失败后改用 ${MAIN_API_FALLBACK_TOKENS} 重试一次。`"
    >
      <input v-model.number="apiSettings.mainApiMaxTokens" class="bbs-input bbs-num" type="number" :min="MAIN_API_MAX_TOKENS_MIN" :max="MAIN_API_MAX_TOKENS_MAX" step="1024" @change="commit.mainApiMaxTokens" />
    </SettingRow>
    <p v-if="mainApiTokenState.fallback" class="bbs-callout is-warning" role="status">
      最大回复为 {{ apiSettings.mainApiMaxTokens }} 时请求失败，本次会话改用 {{ mainApiTokenState.fallback }}。修改上面的数值后恢复。
    </p>
    <SettingRow
      label="跟随主 API 时发送预填充"
      tip="请求末尾附带一条 assistant 消息，引导模型先写核对过程。默认开启；报错提到 prefill，或要求最后一条是用户消息时关闭。"
    >
      <input v-model="apiSettings.mainApiPrefill" type="checkbox" role="switch" class="bbs-checkbox bbs-switch" />
    </SettingRow>
    <SettingRow
      label="回看原文补全角色档案"
      tip="摘要时，新登场或被提到的角色缺外貌、身份或性别，就从首次记录之前最近 40 个回复楼层里查找原文补全，每个角色多用一个请求。关闭后，仍可在角色卡上手动补全。"
    >
      <input v-model="apiSettings.npcEnrichAuto" type="checkbox" role="switch" class="bbs-checkbox bbs-switch" />
    </SettingRow>
  </Collapsible>
</template>

<style scoped>
/* 短选项下拉(如字数档位):贴合文字的窄宽,和右侧数字框对齐,不撑满半行。
   带父级压过组件根的 width:100%——两者同特异度时靠样式表先后决定胜负,那取决于打包顺序,不可靠 */
.bbs-num-row .bbs-select-narrow { width: auto; min-width: 110px; max-width: 170px; }
/* 延后摘要的选项比字数档位长:弹出的菜单与触发器同宽,加宽到放得下选中项和它的勾 */
.bbs-num-row .bbs-select-delay { min-width: 160px; }
</style>
