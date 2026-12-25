<script setup lang="ts">
/* 带数据创建新对话：打包当前聊天的近期全文、历史摘要和当前状态，带入新建的对话。 */
import Collapsible from '@/components/Collapsible.vue';
import ConfirmDialog from '@/components/ConfirmDialog.vue';
import InfoTip from '@/components/InfoTip.vue';
import { computeCarryoverPlan, createNewChatWithCarryover, type CarryoverPlan } from '@/memory/carryover';
import { openBook } from '@/state/ui';
import { computed, ref } from 'vue';
import { readableError } from '../notice';

const carrying = ref(false);
const carryMsg = ref('');
const carryConfirmOpen = ref(false);
// 携带计划:展开面板时实时算(纯读 chat,不缓存,避免切聊天后过期)
const carryPlan = computed<CarryoverPlan>(() => computeCarryoverPlan());
async function runCarryover() {
  carryConfirmOpen.value = false;
  carrying.value = true;
  carryMsg.value = '';
  try {
    const ok = await createNewChatWithCarryover();
    carryMsg.value = ok ? '已创建新对话。' : '未能创建新对话，原因见弹出的提示。';
  } catch (e) {
    carryMsg.value = `创建失败：${readableError(e, '请稍后重试')}`;
  } finally {
    carrying.value = false;
  }
}
</script>

<template>
  <Collapsible class="prism-settings-card" title="带数据创建新对话" :open="false">
    <p v-if="carryPlan.blockedReason" class="bbs-field-hint bbs-carry-blocked">暂时不能创建：{{ carryPlan.blockedReason }}</p>
    <template v-else>
      <p class="bbs-field-hint">
        将带入最近 {{ carryPlan.carryCount }} 条消息（AI 回复 {{ carryPlan.aiCount }} 条），{{ carryPlan.recapLen > 0 ? '以及更早剧情的摘要' : '没有更早剧情的摘要' }}<InfoTip label="带入的内容" text="带入最近的全文、合并后的历史摘要和当前状态（时间地点、场景、物品、角色、计划、信息差、变量）。启用向量记忆时，新对话还能召回旧聊天的内容。" />
      </p>
      <p v-if="carryPlan.pendingBefore" class="bbs-field-hint bbs-carry-warning">
        有 {{ carryPlan.pendingBefore }} 层还没有摘要，不会带入。
        <button class="bbs-btn bbs-btn-sm" type="button" @click="openBook('summary')">去补摘</button>
      </p>
    </template>
    <button
      class="bbs-btn bbs-btn-sm"
      type="button"
      :disabled="carrying || !carryPlan?.hasData"
      @click="carryConfirmOpen = true"
    >
      {{ carrying ? '创建中…' : '带数据创建新对话' }}
    </button>
    <p v-if="carryMsg" class="bbs-field-hint">{{ carryMsg }}</p>

    <ConfirmDialog
      v-model:open="carryConfirmOpen"
      title="带数据创建新对话"
      confirm-text="创建并切入"
      @confirm="runCarryover"
    >
      新建一个对话，带入当前聊天的记忆并切换过去。{{ carryPlan.pendingBefore ? `有 ${carryPlan.pendingBefore} 层还没有摘要，不会带入。` : '' }}
    </ConfirmDialog>
  </Collapsible>
</template>

<style scoped>
.bbs-carry-blocked,
.bbs-carry-warning { color: var(--bbs-warning); }
.bbs-carry-warning .bbs-btn { margin-left: 6px; }
</style>
