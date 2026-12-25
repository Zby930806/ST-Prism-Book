<script setup lang="ts">
/* 从旧版 Horae 迁移：将当前聊天中 Horae 的摘要、物品和计划转为棱镜宝书记忆。 */
import Collapsible from '@/components/Collapsible.vue';
import ConfirmDialog from '@/components/ConfirmDialog.vue';
import InfoTip from '@/components/InfoTip.vue';
import { computeMigrationPlan, runHoraeMigration, type MigrationPlan } from '@/memory/migrate';
import { computed, ref } from 'vue';
import { readableError } from '../notice';

const migrating = ref(false);
const migrateMsg = ref('');
const migrateConfirmOpen = ref(false);
// 迁移计划:展开面板时实时算(纯读当前 chat 的 horae_meta,不缓存)
const migratePlan = computed<MigrationPlan>(() => computeMigrationPlan());
// 确认文案随「是否覆盖」和「迁移后是否有待补摘楼层」变化
const migrateConfirmText = computed(() =>
  (migratePlan.value.willOverwrite
    ? '迁移会覆盖当前聊天已有的棱镜宝书数据。'
    : '把当前聊天的 Horae 数据转换为棱镜宝书的记忆。')
  + (migratePlan.value.pendingFloors ? `另有 ${migratePlan.value.pendingFloors} 层要补摘，补齐之前会拦截生成。` : ''),
);
async function runMigrate() {
  migrateConfirmOpen.value = false;
  migrating.value = true;
  migrateMsg.value = '';
  try {
    const ok = await runHoraeMigration();
    migrateMsg.value = ok ? '迁移完成。' : '迁移未完成，原因见弹出的提示。';
  } catch (e) {
    migrateMsg.value = `迁移失败：${readableError(e, '请稍后重试')}`;
  } finally {
    migrating.value = false;
  }
}
</script>

<template>
  <Collapsible class="prism-settings-card" title="从旧版 Horae 迁移" :open="false">
    <p v-if="migratePlan.blockedReason" class="bbs-field-hint bbs-migrate-warning">暂时不能迁移：{{ migratePlan.blockedReason }}</p>
    <template v-else-if="migratePlan.hasData">
      <p class="bbs-field-hint">
        可建摘要 {{ migratePlan.leafFloors }} 层，旧总结 {{ migratePlan.summaryCount }} 条，物品 {{ migratePlan.itemCount }} 个，计划悬念 {{ migratePlan.planCount }} 条<InfoTip label="从 Horae 迁移" text="迁移摘要、物品和计划，角色、好感、着装等暂不迁移。每个聊天要分别迁移一次，Horae 的原数据不会改动。" />
      </p>
      <p v-if="migratePlan.willOverwrite" class="bbs-field-hint bbs-migrate-warning">迁移会覆盖当前聊天已有的棱镜宝书数据。</p>
      <p v-if="migratePlan.pendingFloors" class="bbs-field-hint bbs-migrate-warning">另有 {{ migratePlan.pendingFloors }} 层没有 Horae 记录，迁移后要补摘，补齐之前会拦截生成。</p>
    </template>
    <p v-else class="bbs-field-hint">当前聊天没有 Horae 数据</p>
    <button
      class="bbs-btn bbs-btn-sm"
      type="button"
      :disabled="migrating || !migratePlan?.hasData"
      @click="migrateConfirmOpen = true"
    >
      {{ migrating ? '迁移中…' : '迁移当前聊天的 Horae 数据' }}
    </button>
    <p v-if="migrateMsg" class="bbs-field-hint">{{ migrateMsg }}</p>

    <ConfirmDialog
      v-model:open="migrateConfirmOpen"
      title="从旧版 Horae 迁移"
      confirm-text="开始迁移"
      @confirm="runMigrate"
    >
      {{ migrateConfirmText }}
    </ConfirmDialog>
  </Collapsible>
</template>

<style scoped>
.bbs-migrate-warning { color: var(--bbs-warning); }
</style>
