<script setup lang="ts">
/* 向量记忆：从旧剧情中检索相关片段注入正文。三个端点、召回参数与索引维护；上一次召回的过程见「召回调试」卡片。 */
import Collapsible from '@/components/Collapsible.vue';
import ConfirmDialog from '@/components/ConfirmDialog.vue';
import Icon from '@/components/Icon.vue';
import InfoTip from '@/components/InfoTip.vue';
import { apiSettings, type resolveVectorModel } from '@/api/settings';
import { clearVectorIndex, forgetRejectedLeaves, rebuildVectorIndex, syncVectorIndex, type VectorSyncResult } from '@/memory/vector';
import { indexModelIssue } from '@/memory/vector/indexModel';
import { normalizeRecallInjectionDepth } from '@/memory/vector/depth';
import { normalizeRecallCount, normalizeRecallStickyTurns, normalizeRecallThreshold, RECALL_PARAM_DEFAULTS } from '@/memory/vector/params';
import { currentChatScope, currentVectorDb } from '@/memory/vector/scope';
import { resetVectorStoreProbe, vectorBackendKind } from '@/memory/vector/store';
import { computed, onMounted, ref, watch } from 'vue';
import { readableError, TONE_CLASS, type Notice } from '../notice';
import SettingRow from '../SettingRow.vue';
import VectorEndpoint from './VectorEndpoint.vue';

/* —— 向量记忆:三个模型角色,embedding 为基准,后两者留空复用它 —— */
const VECTOR_ROLES: { key: Parameters<typeof resolveVectorModel>[0]; label: string }[] = [
  { key: 'embedding', label: 'Embedding（向量化，必填）' },
  { key: 'rerank', label: 'Rerank（重排，可选）' },
  { key: 'queryRewrite', label: 'Query 重写（必填）' },
];

/* —— 召回参数:输入框清空或越界时,失焦(或回车)后回填合法值,与召回读取时的规整规则相同 —— */
type RecallNumberKey = 'injectionDepth' | 'rerankCandidates' | 'embeddingThreshold' | 'rerankThreshold' | 'fullTextCount' | 'finalRecallCount' | 'minAiFloors' | 'stickyTurns';
function onRecallNumberChange(key: RecallNumberKey): void {
  const recall = apiSettings.vector.recall;
  const d = RECALL_PARAM_DEFAULTS;
  const v: unknown = recall[key];
  switch (key) {
    case 'injectionDepth': recall.injectionDepth = normalizeRecallInjectionDepth(v); break;
    case 'rerankCandidates': recall.rerankCandidates = normalizeRecallCount(v, d.rerankCandidates, 1); break;
    case 'embeddingThreshold': recall.embeddingThreshold = normalizeRecallThreshold(v, d.embeddingThreshold); break;
    case 'rerankThreshold': recall.rerankThreshold = normalizeRecallThreshold(v, d.rerankThreshold); break;
    case 'fullTextCount': recall.fullTextCount = normalizeRecallCount(v, d.fullTextCount); break;
    case 'finalRecallCount': recall.finalRecallCount = normalizeRecallCount(v, d.finalRecallCount); break;
    case 'minAiFloors': recall.minAiFloors = normalizeRecallCount(v, d.minAiFloors); break;
    case 'stickyTurns': recall.stickyTurns = normalizeRecallStickyTurns(v); break;
  }
}

/* —— 向量后端类型:'backend' 柏宝库后端 / 'local' 本地降级;探测一次,展示当前在用哪个。 —— */
const vecBackend = ref<'backend' | 'local' | 'unknown'>('unknown');
async function refreshVecBackend(): Promise<void> {
  try {
    vecBackend.value = await vectorBackendKind();
  } catch {
    vecBackend.value = 'unknown';
  }
}

const INDEX_TIP = '摘要生成后自动加入索引，已有的摘要在召回前自动补入；长聊天第一次补齐较慢，可以提前补齐。更换 Embedding 模型后需要清空并重建。\n清空只影响当前聊天，「带数据创建新对话」带来的旧档不受影响。';
const indexTip = computed(() => vecBackend.value === 'local'
  ? `${INDEX_TIP}\n本地模式：索引存在浏览器里，只在当前聊天召回，不跨设备。安装柏宝库后端后可使用完整功能。`
  : INDEX_TIP);

/* —— 换了 Embedding 模型:当前聊天的索引是用别的模型建立的,提示清空并重建 —— */
const modelWarning = ref('');
function refreshModelWarning(): void {
  const database = currentVectorDb();
  const scope = currentChatScope();
  modelWarning.value = database && scope ? indexModelIssue(database, scope, apiSettings.vector.embedding.model) : '';
}
onMounted(() => {
  void refreshVecBackend();
  refreshModelWarning();
});
watch(() => apiSettings.vector.embedding.model, refreshModelWarning);

/* —— 索引维护:补齐 / 清空并重建 / 清空当前聊天索引 —— */
const vecIndexing = ref(false);
const vecIndexMsg = ref<Notice | null>(null);

/** 把一次同步的结果写成提示:不能索引写原因,失败写原因与已写入的条数,成功写做了什么。 */
function describeSync(result: VectorSyncResult, prefix = ''): Notice {
  if (result.skipped) return { tone: 'warn', text: `${prefix}没有补齐索引：${result.skipped}` };
  const parts = [
    result.embedded > 0 ? `写入 ${result.embedded} 条向量` : '',
    result.payloadUpdated > 0 ? `更新 ${result.payloadUpdated} 条原文或时间` : '',
  ].filter(Boolean);
  const failed = result.failedLeaves ?? [];
  const failedText = failed.length
    ? `另有 ${failed.length} 条摘要被 Embedding 接口拒收，已跳过（${failed.slice(0, 5).map(f => `#${f.floor}`).join('、')}${failed.length > 5 ? ' 等' : ''}）：${failed[0].reason}`
    : '';
  if (result.error) {
    const done = parts.length ? `已${parts.join('，')}，下次会从剩下的继续。` : '';
    return { tone: 'error', text: `${prefix}补齐索引没有完成：${result.error}${done}${failedText}` };
  }
  const main = parts.length ? `${prefix}已${parts.join('，')}。` : `${prefix}索引已是最新。`;
  return { tone: failed.length ? 'warn' : 'ok', text: main + failedText };
}

async function doRebuildIndex() {
  if (vecIndexing.value) return;
  vecIndexing.value = true;
  vecIndexMsg.value = null;
  resetVectorStoreProbe(); // 重测后端,确保索引落到当前真实可用的 store
  forgetRejectedLeaves(); // 手动补齐时,之前被接口拒收的摘要再试一次
  try {
    vecIndexMsg.value = describeSync(await syncVectorIndex());
  } catch (e) {
    vecIndexMsg.value = { tone: 'error', text: `补齐索引失败：${readableError(e, '请检查本卡片中 Embedding 的地址、密钥和模型后重试')}` };
  } finally {
    vecIndexing.value = false;
    void refreshVecBackend();
    refreshModelWarning();
  }
}

// 清空并重建:换了 Embedding 模型后旧向量不可比,删掉当前聊天的索引后立即用当前模型重新生成。
const rebuildConfirmOpen = ref(false);
async function doClearAndRebuild() {
  rebuildConfirmOpen.value = false;
  if (vecIndexing.value) return;
  vecIndexing.value = true;
  vecIndexMsg.value = null;
  try {
    const { deleted, result } = await rebuildVectorIndex();
    vecIndexMsg.value = describeSync(result, `已清空 ${deleted} 条旧索引。`);
  } catch (e) {
    vecIndexMsg.value = { tone: 'error', text: `清空并重建失败：${readableError(e, '请稍后重试')}` };
  } finally {
    vecIndexing.value = false;
    void refreshVecBackend();
    refreshModelWarning();
  }
}

// 清空当前聊天向量索引:破坏性操作,先弹确认框,确认后才清空。
const vecClearing = ref(false);
const clearConfirmOpen = ref(false);
async function doClearIndex() {
  clearConfirmOpen.value = false;
  if (vecClearing.value) return;
  vecClearing.value = true;
  vecIndexMsg.value = null;
  try {
    const n = await clearVectorIndex();
    vecIndexMsg.value = { tone: 'ok', text: `已清空当前聊天的向量索引（${n} 条），下次召回前自动重新建立。` };
  } catch (e) {
    vecIndexMsg.value = { tone: 'error', text: `清空索引失败：${readableError(e, '请稍后重试')}` };
  } finally {
    vecClearing.value = false;
    void refreshVecBackend();
    refreshModelWarning();
  }
}
</script>

<template>
  <Collapsible class="prism-settings-card" title="向量记忆" section="vector-memory" :open="false">
    <SettingRow class="bbs-vec-enable" label="启用向量记忆" tip="从旧剧情中检索与当前剧情相关的片段，注入正文。需填写 Embedding 和 Query 重写两个模型。召回在正文生成前进行，等待时可点酒馆的停止键取消。">
      <input v-model="apiSettings.vector.enabled" type="checkbox" role="switch" class="bbs-checkbox bbs-switch" />
    </SettingRow>

    <!-- 三个端点:Embedding 必填;Rerank/Query 地址留空 = 整体复用 Embedding。 -->
    <VectorEndpoint v-for="role in VECTOR_ROLES" :key="role.key" :role="role.key" :label="role.label" />

    <!-- 召回参数:进阶旋钮整体折叠,默认收起,不淹没上方端点配置。 -->
    <Collapsible title="召回参数" :open="false">
      <div class="bbs-vec-recall" :class="{ 'is-disabled': !apiSettings.vector.enabled }">
        <SettingRow kind="num" label="召回注入深度" tip="召回内容插入聊天的位置：0 紧邻最新一条用户消息，数字越大越靠前。">
          <input
            v-model.number="apiSettings.vector.recall.injectionDepth"
            class="bbs-input bbs-num"
            type="number"
            min="0"
            step="1"
            :disabled="!apiSettings.vector.enabled"
            @change="onRecallNumberChange('injectionDepth')"
          />
        </SettingRow>

        <SettingRow kind="num" label="Rerank 候选数" tip="按 embedding 相似度取前多少条交给 rerank 打分。越多越准确，也越慢。">
          <input
            v-model.number="apiSettings.vector.recall.rerankCandidates"
            class="bbs-input bbs-num"
            type="number"
            min="1"
            :disabled="!apiSettings.vector.enabled"
            @change="onRecallNumberChange('rerankCandidates')"
          />
        </SettingRow>

        <SettingRow kind="num" label="Embedding 阈值" tip="没有达到 rerank 阈值的段落，embedding 相似度（0–1）不低于这个值时发送摘要。默认值按 Qwen3 系列设定，换用其他模型后，参考「召回调试」里的分数调整。">
          <input
            v-model.number="apiSettings.vector.recall.embeddingThreshold"
            class="bbs-input bbs-num"
            type="number"
            step="0.01"
            min="0"
            max="1"
            :disabled="!apiSettings.vector.enabled"
            @change="onRecallNumberChange('embeddingThreshold')"
          />
        </SettingRow>

        <SettingRow kind="num" label="Rerank 阈值" tip="rerank 得分（0–1）不低于这个值的段落发送原文，包括这一段里主角的发言和 AI 回复。没有重排时只发送摘要。">
          <input
            v-model.number="apiSettings.vector.recall.rerankThreshold"
            class="bbs-input bbs-num"
            type="number"
            step="0.01"
            min="0"
            max="1"
            :disabled="!apiSettings.vector.enabled"
            @change="onRecallNumberChange('rerankThreshold')"
          />
        </SettingRow>

        <SettingRow kind="num" label="召回全文数" tip="最多发送几段原文，超出的改发摘要。">
          <input
            v-model.number="apiSettings.vector.recall.fullTextCount"
            class="bbs-input bbs-num"
            type="number"
            min="0"
            :disabled="!apiSettings.vector.enabled"
            @change="onRecallNumberChange('fullTextCount')"
          />
        </SettingRow>

        <SettingRow kind="num" label="最终召回条数" tip="原文和摘要合计最多几条。填 0 时生成前不召回，后台仍会建索引。">
          <input
            v-model.number="apiSettings.vector.recall.finalRecallCount"
            class="bbs-input bbs-num"
            type="number"
            min="0"
            :disabled="!apiSettings.vector.enabled"
            @change="onRecallNumberChange('finalRecallCount')"
          />
        </SettingRow>

        <SettingRow kind="num" label="开始召回的 AI 楼数" tip="AI 回复少于这个数量时不召回，节省额度和时间；0 为不限制。「带数据创建新对话」带来的旧档不受限制。">
          <input
            v-model.number="apiSettings.vector.recall.minAiFloors"
            class="bbs-input bbs-num"
            type="number"
            min="0"
            :disabled="!apiSettings.vector.enabled"
            @change="onRecallNumberChange('minAiFloors')"
          />
        </SettingRow>

        <SettingRow label="关键词召回" tip="用名册、物品和地点的名字在本聊天的摘要里精确匹配，与向量检索的结果合并，减少自造人名、地名的漏召回。">
          <input v-model="apiSettings.vector.recall.keywordRoute" type="checkbox" role="switch" class="bbs-checkbox bbs-switch" :disabled="!apiSettings.vector.enabled" />
        </SettingRow>

        <SettingRow label="在场角色加权" tip="提到在场角色的摘要排在前面，不改变阈值。">
          <input v-model="apiSettings.vector.recall.presentBoost" type="checkbox" role="switch" class="bbs-checkbox bbs-switch" :disabled="!apiSettings.vector.enabled" />
        </SettingRow>

        <SettingRow kind="num" label="召回保留轮数" tip="上一轮注入的段落，在之后几轮里有空位时以摘要形式保留，减少召回内容逐轮变动。0 为关闭，最多 5。">
          <input
            v-model.number="apiSettings.vector.recall.stickyTurns"
            class="bbs-input bbs-num"
            type="number"
            min="0"
            max="5"
            :disabled="!apiSettings.vector.enabled"
            @change="onRecallNumberChange('stickyTurns')"
          />
        </SettingRow>
      </div>
    </Collapsible>

    <!-- 索引维护:把当前聊天的叶子摘要补建/对账进向量库 -->
    <div class="bbs-vec-recall bbs-vec-index" :class="{ 'is-disabled': !apiSettings.vector.enabled }">
      <div class="bbs-vec-head">
        <span class="bbs-field-label">索引维护<InfoTip label="索引维护" :text="indexTip" /></span>
        <span
          v-if="vecBackend !== 'unknown'"
          class="bbs-vec-backend"
          :class="vecBackend === 'backend' ? 'is-backend' : 'is-local'"
        >
          {{ vecBackend === 'backend' ? '柏宝库' : '本地' }}
        </span>
      </div>
      <p v-if="modelWarning" class="bbs-callout prism-inline-notice is-warning" role="status">{{ modelWarning }}</p>
      <div class="bbs-vec-index-actions">
        <button
          class="bbs-btn bbs-btn-sm"
          type="button"
          :disabled="!apiSettings.vector.enabled || vecIndexing || vecClearing"
          @click="doRebuildIndex"
        >
          {{ vecIndexing ? '索引中…' : '补齐当前聊天索引' }}
        </button>
        <button
          class="bbs-btn bbs-btn-sm"
          type="button"
          :disabled="!apiSettings.vector.enabled || vecIndexing || vecClearing"
          @click="rebuildConfirmOpen = true"
        >
          清空并重建
        </button>
        <button
          class="bbs-btn bbs-btn-sm bbs-btn-danger"
          type="button"
          :disabled="!apiSettings.vector.enabled || vecIndexing || vecClearing"
          @click="clearConfirmOpen = true"
        >
          <Icon name="trash" />
          {{ vecClearing ? '清空中…' : '清空当前聊天索引' }}
        </button>
      </div>
      <p v-if="vecIndexMsg" class="bbs-callout prism-inline-notice" :class="TONE_CLASS[vecIndexMsg.tone]" role="status">{{ vecIndexMsg.text }}</p>
    </div>

    <ConfirmDialog
      v-model:open="rebuildConfirmOpen"
      title="清空并重建当前聊天索引"
      confirm-text="清空并重建"
      tone="danger"
      @confirm="doClearAndRebuild"
    >
      删除当前聊天的向量索引，再用当前的 Embedding 模型重新生成。长聊天需要一些时间，期间先用已建好的部分召回。
    </ConfirmDialog>

    <ConfirmDialog
      v-model:open="clearConfirmOpen"
      title="清空当前聊天索引"
      confirm-text="清空"
      confirm-icon="trash"
      tone="danger"
      @confirm="doClearIndex"
    >
      删除当前聊天的向量索引，下次召回前自动重新生成，长聊天那一次要多等一会儿。
    </ConfirmDialog>
  </Collapsible>
</template>

<style scoped>
/* 关闭向量记忆时：输入框与开关各自显示停用状态（settings.css），这里只把「索引维护」标题改为次要色；
   不降整体透明度，保证说明文字的对比度。 */
.bbs-vec-recall.is-disabled .bbs-vec-head .bbs-field-label { color: var(--bbs-ink-muted); }
.bbs-vec-index { margin-top: 8px; padding-top: 14px; border-top: .5px solid var(--bbs-line); }
/* 向量存在哪里：后端中性，本地降级用提醒色 */
.bbs-vec-backend { padding: 1px 10px; border-radius: var(--bbs-radius-pill); background: var(--bbs-tint); font-size: 12.5px; white-space: nowrap; color: var(--bbs-ink-soft); }
.bbs-vec-backend.is-local { background: var(--bbs-warning-soft); color: var(--bbs-warning); }
/* 索引维护的按钮并排,窄屏自动换行 */
.bbs-vec-index-actions { display: flex; flex-wrap: wrap; gap: 8px; }
@container prism-settings (max-width: 520px) { .bbs-vec-index-actions .bbs-btn { width: 100%; white-space: normal; } }
</style>
