<script setup lang="ts">
/**
 * 旧记忆兼容提示：需要转换时给出说明和「备份并转换」，只读保护时列出原因；转换前另有确认框。
 * 只因总结引用了当前聊天里不存在的楼层而保护时(多为删除楼层后残留),提供「先导出、再清理残缺总结」。
 * TT 酒馆还在读入没载入的回复分页时(见 memory/coldPages.ts)另有说明,不提供清理。
 */
import ConfirmDialog from '@/components/ConfirmDialog.vue';
import InfoTip from '@/components/InfoTip.vue';
import { engineState } from '@/memory/engine';
import { compatibilityState } from '@/memory/store';
import { computed } from 'vue';
import { useSummaryPage } from './pageCtx';

const page = useSummaryPage();
const { conversionBusy } = page;
const {
  convertConfirmOpen, conversionError, openConversionConfirm, confirmConversion,
  backupConflict, replaceBackupConfirmOpen, openReplaceBackupConfirm, confirmReplaceBackup,
  repairConfirmOpen, repairPending, openRepairConfirm, confirmRepair,
} = page.conversion;
const convertTip = computed(() => '只改变存储格式，不请求 AI，也不改动摘要内容，旧记录另存一份备份。'
  + `上次检查：待转换 ${compatibilityState.conversion.length} 条，逐楼摘要 ${compatibilityState.leaves} 条，总结 ${compatibilityState.summaries} 条。`);
</script>

<template>
  <aside v-if="compatibilityState.mode !== 'ready'" class="bbs-callout is-warning bbs-compatibility" aria-label="旧记忆兼容状态" aria-live="polite">
    <template v-if="compatibilityState.mode === 'convert'">
      <strong class="bbs-callout-title">旧记忆需要转换<InfoTip label="转换旧记忆" :text="convertTip" /></strong>
      <p>当前聊天使用旧版存储格式，转换后才能摘要和编辑。请先用酒馆的「管理聊天文件」导出聊天备份。</p>
      <button class="bbs-btn bbs-btn-primary" type="button" :disabled="conversionBusy || engineState.running" @click="openConversionConfirm">{{ conversionBusy ? '正在转换…' : '备份并转换…' }}</button>
      <button v-if="backupConflict" class="bbs-btn" type="button" :disabled="conversionBusy || engineState.running" @click="openReplaceBackupConfirm">替换旧备份并转换…</button>
      <p v-if="engineState.running" class="bbs-compat-note">当前的摘要任务结束后才能转换。</p>
    </template>
    <template v-else-if="compatibilityState.coldPending">
      <strong class="bbs-callout-title">{{ compatibilityState.coldError ? '没能读入 TT 酒馆未载入的回复分页' : '正在读入 TT 酒馆未载入的回复分页' }}<InfoTip label="读入回复分页" text="TT 酒馆打开了「按需加载历史滑动」，部分楼层的其他回复分页还没载入，有总结引用的摘要可能就在那些分页上。原数据不会改动。" /></strong>
      <p>读完会自动核对记忆，这期间补摘、总结、导入和编辑暂停。</p>
      <p v-if="compatibilityState.coldError" class="bbs-compatibility-error" role="alert">读取失败：{{ compatibilityState.coldError }}。可以重新载入聊天再试；不要清理总结或全部重新摘要。</p>
    </template>
    <template v-else>
      <strong class="bbs-callout-title">旧记忆处于只读保护</strong>
      <p>无法确认旧记忆能否安全写入，补摘、总结、导入和编辑均已暂停，原数据保留。</p>
      <ul v-if="compatibilityState.issues.length">
        <li v-for="(issue, index) in compatibilityState.issues" :key="index">{{ issue }}</li>
      </ul>
      <p v-else>兼容检查尚未完成。</p>
      <template v-if="compatibilityState.repairable.length">
        <p class="bbs-compat-note">有 {{ compatibilityState.repairable.length }} 条总结引用了已经不存在的楼层，清理后即可恢复。请先用酒馆的「管理聊天文件」导出聊天备份。</p>
        <button class="bbs-btn bbs-btn-primary" type="button" :disabled="conversionBusy || engineState.running" @click="openRepairConfirm">{{ repairPending ? '正在清理…' : '清理残缺的总结…' }}</button>
      </template>
      <p v-else class="bbs-compat-note">请先用酒馆的「管理聊天文件」导出聊天备份，再对照上面的原因检查。不要用全部重新摘要或导入解除保护。</p>
    </template>
    <p v-if="conversionBusy && !repairPending" role="status">正在保存，请不要切换聊天。</p>
    <p v-if="conversionError" class="bbs-compatibility-error" role="alert">{{ backupConflict ? '没有转换' : '转换没有成功' }}：{{ conversionError }}</p>
  </aside>
  <ConfirmDialog
    v-model:open="convertConfirmOpen"
    title="转换旧记忆"
    confirm-text="备份并转换"
    :busy="conversionBusy || engineState.running"
    busy-text="请等当前操作完成…"
    @confirm="confirmConversion"
  >
    只改变存储格式，不请求 AI，摘要和各层总结都保留，旧记录另存一份备份。请先导出聊天备份，保存期间不要切换聊天。
  </ConfirmDialog>
  <ConfirmDialog
    v-model:open="replaceBackupConfirmOpen"
    title="替换旧备份并转换"
    tone="danger"
    confirm-text="已导出，替换并转换"
    :busy="conversionBusy || engineState.running"
    busy-text="请等当前操作完成…"
    @confirm="confirmReplaceBackup"
  >
    已有一份与当前旧记录不同的旧格式备份（多为上次转换留下的），继续会用当前旧记录替换它。请先用酒馆的「管理聊天文件」导出聊天备份。
  </ConfirmDialog>
  <ConfirmDialog
    v-model:open="repairConfirmOpen"
    title="清理残缺的总结"
    tone="danger"
    confirm-text="已导出，清理"
    :busy="repairPending || engineState.running"
    busy-text="正在清理…"
    @confirm="confirmRepair"
  >
    删除 {{ compatibilityState.repairable.length }} 条引用了缺失楼层的总结，连同包含它们的上层总结。逐楼摘要和其余总结保留，之后按设置重新合并，可能产生总结请求。请先用酒馆的「管理聊天文件」导出聊天备份。
  </ConfirmDialog>
</template>

<style scoped>
/* 兼容警告：沿用共享提示条，只补间距。 */
.bbs-compatibility { margin-bottom: 18px; }
.bbs-compatibility ul { margin: 6px 0; padding-left: 20px; }
.bbs-compatibility .bbs-btn { margin-top: 8px; }
.bbs-compatibility .bbs-btn + .bbs-btn { margin-left: 8px; }
.bbs-compat-note { font-size: 13px; color: var(--bbs-ink-soft); }
.bbs-compatibility-error { color: var(--bbs-danger); }
</style>
