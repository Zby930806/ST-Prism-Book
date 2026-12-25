<script setup lang="ts">
/**
 * 向量记忆的一个端点（Embedding / Rerank / Query 重写）：直接填地址、密钥、模型，模型可一键拉取。
 * 卡片自身可折叠（点标题栏），默认收起只露标题；副标显示当前模型，收起也看得出配没配。
 * Rerank/Query 的地址、密钥留空时整体复用 Embedding；模型三者各自填写，从不复用。
 * Query 重写另有「请求方式」：浏览器直连（默认）或经酒馆后端转发；Embedding 和 Rerank 始终由浏览器直连。
 */
import BbsSelect from '@/components/BbsSelect.vue';
import Icon from '@/components/Icon.vue';
import IconButton from '@/components/IconButton.vue';
import InfoTip from '@/components/InfoTip.vue';
import { fetchModels } from '@/api/client';
import { describeFailure } from '@/api/errors';
import { apiSettings, resolveVectorModel, type QueryRewriteRoute } from '@/api/settings';
import { normalizeEndpointRetries, normalizeEndpointTimeout, normalizeQueryRewriteContextChars, normalizeQueryRewriteMaxTokens } from '@/memory/vector/params';
import { ref, useId } from 'vue';
import ModelCombo from '../ModelCombo.vue';
import { TONE_CLASS, type Notice } from '../notice';
import SettingRow from '../SettingRow.vue';

/** 端点角色：embedding / rerank / queryRewrite */
type VectorRole = Parameters<typeof resolveVectorModel>[0];

const ROUTE_OPTIONS: { value: QueryRewriteRoute; label: string }[] = [
  { value: 'direct', label: '浏览器直连' },
  { value: 'backend', label: '酒馆后端转发' },
];

const MODEL_TIP: Record<VectorRole, string> = {
  embedding: '更换模型后，旧向量不能再用，要在下方清空并重建索引。',
  rerank: '服务商不支持重排（如没有 /rerank 接口）时清空模型，召回改按 embedding 相似度排序，只发送摘要。',
  queryRewrite: '填写对话模型，用来把当前剧情写成检索语句（最多 5 条）。没有填写或重写失败时，本轮不召回。不思考的模型更快。',
};

const props = defineProps<{ role: VectorRole; label: string }>();

const showKey = ref(false);
const open = ref(false);
const models = ref<string[]>([]);
const loadingModels = ref(false);
const modelMsg = ref<Notice | null>(null);
const bodyId = useId();

/* 超时、重试与最大输出:输入框清空或越界时,失焦(或回车)后回填合法值,与请求时的规整规则相同 */
function onTimeoutChange(): void {
  const ep = apiSettings.vector[props.role];
  ep.timeoutSec = normalizeEndpointTimeout(ep.timeoutSec, props.role);
}
function onRetriesChange(): void {
  const ep = apiSettings.vector[props.role];
  ep.retries = normalizeEndpointRetries(ep.retries, props.role);
}
function onMaxTokensChange(): void {
  apiSettings.vector.queryRewriteMaxTokens = normalizeQueryRewriteMaxTokens(apiSettings.vector.queryRewriteMaxTokens);
}
function onContextCharsChange(): void {
  apiSettings.vector.queryRewriteContextChars = normalizeQueryRewriteContextChars(apiSettings.vector.queryRewriteContextChars);
}

/**
 * 拉取到的列表是服务商的全部模型,没有按类型区分,第一项常常不是本角色需要的模型。
 * Embedding 只在列表里有名字含 embed 的模型时自动选它;Rerank 和 Query 重写只填充下拉选项,不自动选择。
 */
function autoPickModel(role: VectorRole, list: string[]): string {
  if (role !== 'embedding') return '';
  return list.find(name => /embed/i.test(name)) ?? '';
}

async function pullModels() {
  const role = props.role;
  // 解析回落后的地址/密钥:rerank/query 留空时自动用 Embedding 的去拉(模型仍写回本角色)
  const ep = resolveVectorModel(role);
  if (!ep.url.trim()) {
    modelMsg.value = {
      tone: 'warn',
      text: role === 'embedding'
        ? '未填写 API 地址，无法拉取模型列表。请先在上方「API 地址」中填写。'
        : '未填写 API 地址，无法拉取模型列表。请填写本项的「API 地址」，或先填写 Embedding 的地址（本项留空时沿用）。',
    };
    return;
  }
  loadingModels.value = true;
  modelMsg.value = null;
  try {
    const list = await fetchModels({ url: ep.url, key: ep.key, timeoutSec: normalizeEndpointTimeout(ep.timeoutSec, role) });
    models.value = list;
    const picked = !apiSettings.vector[role].model ? autoPickModel(role, list) : '';
    if (picked) apiSettings.vector[role].model = picked;
    modelMsg.value = list.length
      ? { tone: 'ok', text: picked ? `已获取 ${list.length} 个模型，已选择「${picked}」，可在模型输入框中更换。` : `已获取 ${list.length} 个模型，可在模型输入框中选择。` }
      : { tone: 'warn', text: '接口未返回模型列表，可直接填写模型名。' };
  } catch (e) {
    modelMsg.value = { tone: 'error', text: `拉取模型列表失败：${describeFailure(e, '请检查 API 地址、网络或超时设置后重试').message}` };
  } finally {
    loadingModels.value = false;
  }
}
</script>

<template>
  <div
    class="bbs-vec-ep"
    :class="{ 'is-disabled': !apiSettings.vector.enabled, 'is-collapsed': !open }"
  >
    <button
      type="button"
      class="bbs-vec-head bbs-vec-toggle"
      :aria-expanded="open"
      :aria-controls="bodyId"
      @click="open = !open"
    >
      <span class="prism-endpoint-heading">
        <span class="bbs-field-label">{{ label }}</span>
        <span class="prism-endpoint-model">{{ apiSettings.vector[role].model || '未填写模型' }}</span>
      </span>
      <Icon name="chevron" class="bbs-vec-chevron" />
    </button>

    <div :id="bodyId" class="bbs-vec-ep-outer" :inert="!open" :aria-hidden="!open">
      <div class="bbs-vec-ep-inner">
        <div class="bbs-vec-ep-body">
          <label class="bbs-modal-field">
            <span class="bbs-modal-label">API 地址</span>
            <input
              v-model="apiSettings.vector[role].url"
              class="bbs-input"
              :placeholder="role === 'embedding' ? '如 https://api.openai.com/v1' : '留空 = 复用 Embedding 的地址'"
              :disabled="!apiSettings.vector.enabled"
            />
          </label>

          <label class="bbs-modal-field">
            <span class="bbs-modal-label">API 密钥</span>
            <div class="bbs-model-row">
              <input
                v-model="apiSettings.vector[role].key"
                class="bbs-input"
                :type="showKey ? 'text' : 'password'"
                :placeholder="role === 'embedding' ? 'API 密钥' : '留空 = 复用 Embedding 的密钥（限同一服务器）'"
                :disabled="!apiSettings.vector.enabled"
              />
              <IconButton
                :icon="showKey ? 'eye-off' : 'eye'"
                label="显示密钥"
                :pressed="showKey"
                @click="showKey = !showKey"
              />
            </div>
          </label>

          <!-- 模型:三个角色各自独立(embedding/rerank/query 模型本就不同),都要单独选,从不复用。
               拉取走「该角色的地址/密钥」,留空则自动用 Embedding 的地址/密钥去拉。 -->
          <label class="bbs-modal-field">
            <span class="bbs-modal-label">模型<InfoTip :label="label.replace(/（.*/, '').replace(/([a-z])$/i, '$1 ') + '模型'" :text="MODEL_TIP[role]" /></span>
            <div class="bbs-model-row">
              <ModelCombo
                v-model="apiSettings.vector[role].model"
                :options="models"
                placeholder="模型名"
                :disabled="!apiSettings.vector.enabled"
              />
              <IconButton
                icon="refresh"
                :label="loadingModels ? '拉取中…' : '拉取模型列表'"
                :disabled="!apiSettings.vector.enabled || loadingModels"
                @click="pullModels"
              />
            </div>
          </label>
          <p v-if="modelMsg" class="bbs-callout prism-inline-notice" :class="TONE_CLASS[modelMsg.tone]" role="status">{{ modelMsg.text }}</p>

          <!-- 超时/重试(+ Query 重写的最大 token):各角色独立(默认 embedding 10s / rerank 20s / query 90s),不随地址复用回落。
               grid auto-fit:空间够就一行排开,不够自动换行。 -->
          <div class="bbs-vec-io">
            <label class="bbs-vec-io-item">
              <span class="bbs-modal-label">超时（秒）<InfoTip v-if="role === 'queryRewrite'" label="超时" text="超时后不再重试。公网地址 12 秒没有返回时补发一次，用先返回的那次。" /></span>
              <input
                v-model.number="apiSettings.vector[role].timeoutSec"
                class="bbs-input bbs-num-sm"
                type="number"
                aria-label="超时（秒）"
                min="1"
                :disabled="!apiSettings.vector.enabled"
                @change="onTimeoutChange"
              />
            </label>
            <label class="bbs-vec-io-item">
              <span class="bbs-modal-label">失败重试次数</span>
              <input
                v-model.number="apiSettings.vector[role].retries"
                class="bbs-input bbs-num-sm"
                type="number"
                min="0"
                :disabled="!apiSettings.vector.enabled"
                @change="onRetriesChange"
              />
            </label>
            <label v-if="role === 'queryRewrite'" class="bbs-vec-io-item">
              <span class="bbs-modal-label">最大输出（tokens）<InfoTip label="最大输出" text="包含思考过程，设得太小会得到空回复。" /></span>
              <input
                v-model.number="apiSettings.vector.queryRewriteMaxTokens"
                class="bbs-input bbs-num-sm"
                type="number"
                aria-label="最大输出（tokens）"
                min="256"
                :disabled="!apiSettings.vector.enabled"
                @change="onMaxTokensChange"
              />
            </label>
            <label v-if="role === 'queryRewrite'" class="bbs-vec-io-item">
              <span class="bbs-modal-label">附带上下文上限（字）<InfoTip label="附带上下文上限" text="重写时一起发送的历史摘要、最近几楼全文和状态的总字数，越多越慢；超出时先保留最近几楼。默认 16000，最少 2000，填 0 不限制。" /></span>
              <input
                v-model.number="apiSettings.vector.queryRewriteContextChars"
                class="bbs-input bbs-num-sm"
                type="number"
                aria-label="附带上下文上限（字）"
                min="0"
                step="1000"
                :disabled="!apiSettings.vector.enabled"
                @change="onContextCharsChange"
              />
            </label>
          </div>

          <!-- 请求方式:仅 Query 重写。默认由浏览器直连;对话接口可以改成交给酒馆后端转发。Embedding、Rerank 始终由浏览器直连:酒馆没有专门转发这两类请求的接口,这里没有给它们做这个选项。 -->
          <SettingRow
            v-if="role === 'queryRewrite'"
            kind="num"
            as="div"
            label="请求方式"
            tip="默认由网页直接请求服务商。用本地模型（如 Ollama），或报「浏览器无法访问这个地址」时，改用酒馆后端转发；转发走不通时会自动改由浏览器直连再试。实际用的是哪种方式，可在「召回调试」的查询重写一步查看。"
          >
            <BbsSelect v-model="apiSettings.vector.queryRewriteRoute" :options="ROUTE_OPTIONS" class="prism-route-select" aria-label="Query 重写的请求方式" />
          </SettingRow>

          <!-- 破限:仅 Query 重写(三角色里只有它生成文本)。 -->
          <SettingRow
            v-if="role === 'queryRewrite'"
            label="附加任务说明"
            tip="沿用「提示词」里的任务说明；任务说明禁用或自定义内容为空时不附加。"
          >
            <input
              v-model="apiSettings.vector.queryRewriteJailbreak"
              type="checkbox"
              role="switch"
              class="bbs-checkbox bbs-switch"
              :disabled="!apiSettings.vector.enabled"
            />
          </SettingRow>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* 向量端点(Embedding/Rerank/Query 各一段)：收着是一行，标题下写模型名；展开后填地址、密钥、模型 */
.bbs-vec-ep { border-top: .5px solid var(--bbs-line); }
/* 关闭向量记忆时不降透明度(文字对比度不够),只把标题改为次要色。 */
.bbs-vec-ep.is-disabled .prism-endpoint-heading { color: var(--bbs-ink-muted); }
.bbs-vec-toggle.bbs-vec-head { width: 100%; min-height: 60px; margin: 0; padding: 8px 0; border: 0; background: transparent; color: var(--bbs-ink); text-align: left; cursor: pointer; }
.prism-endpoint-heading { display: flex; flex-direction: column; min-width: 0; }
.prism-endpoint-model { font-size: 13px; line-height: 1.6; color: var(--bbs-ink-muted); overflow-wrap: anywhere; }
.bbs-vec-chevron { flex: none; font-size: 18px; color: var(--bbs-ink-muted); transform: rotate(180deg); transition: transform var(--bbs-dur) var(--bbs-ease); }
.bbs-vec-toggle:hover .bbs-vec-chevron { color: var(--bbs-accent); }
.bbs-vec-ep.is-collapsed .bbs-vec-chevron { transform: none; }
.bbs-vec-ep-body { padding: 4px 0 20px; }
.bbs-vec-ep-body > .bbs-modal-field + .bbs-modal-field { margin-top: 14px; }
/* 展开动画:照搬 Collapsible 的 grid 0fr<->1fr,内容自适应高度,无需测量。 */
.bbs-vec-ep-outer { display: grid; grid-template-rows: 1fr; transition: grid-template-rows var(--bbs-dur) var(--bbs-ease); }
.bbs-vec-ep.is-collapsed .bbs-vec-ep-outer { grid-template-rows: 0fr; }
/* 展开态放开 overflow,否则会裁掉里面模型 combobox 绝对定位的下拉菜单(拉取模型后「点不开」);
   折叠动画期间仍需 hidden 来平滑揭示——用离散过渡延迟到动画结束才切 visible,收起时立即变回 hidden。
   allow-discrete 不支持的旧浏览器降级为立即切换:展开瞬间内容略溢出(小瑕疵),但下拉可用,不再点不开。 */
.bbs-vec-ep-inner { min-height: 0; overflow: visible; transition: overflow 0s var(--bbs-dur); transition-behavior: allow-discrete; }
.bbs-vec-ep.is-collapsed .bbs-vec-ep-inner { overflow: hidden; transition-delay: 0s; }
/* 超时/重试:短输入并排,label 在上、输入框在下；每列至少 130px,空间不够时自动折行；标签换行时输入框仍按底边对齐。 */
.bbs-vec-io { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 130px), 1fr)); align-items: end; gap: 14px; margin-top: 14px; }
.bbs-vec-io-item { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.bbs-num-sm { width: 100%; text-align: left; }
.bbs-vec-io + :deep(.bbs-num-row) { margin-top: 8px; }
/* 请求方式下拉:按选项文字定宽,靠右。带父级压过 BbsSelect 根节点的 width:100% */
.bbs-num-row .prism-route-select { width: auto; min-width: 160px; max-width: 100%; }
</style>
