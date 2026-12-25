<script setup lang="ts">
/**
 * 更新窗口：有新版本时显示版本号和更新说明，「立即更新」后由酒馆拉取新版本并自动刷新页面；
 * 刷新后再用「更新完成」窗口列出这次更新的内容（读本机 README，见 update.ts 的 announceUpdated）。
 * 酒馆连不上安装来源时，改由「改用线路」窗口从另一条线路（GitHub 或码云）重新安装；
 * 网络恢复后点「重新检查」，让酒馆再连一次安装来源，连上了就能照常更新。
 * 挂在 App 上，打开宝书时自动弹出一次（见 update.ts 的 showUpdateDialogOnce），设置页的「更新」也打开它。
 */
import ModalShell from '@/components/ModalShell.vue';
import UpdateNotes from '@/components/UpdateNotes.vue';
import {
  checkUpdateNow,
  closeSwitchDialog,
  closeUpdateDialog,
  closeUpdatedDialog,
  defaultSwitchTarget,
  LINE_LABEL,
  LINE_URL,
  openSwitchDialog,
  otherLine,
  performUpdate,
  spaced,
  switchLine,
  updateState,
  type UpdateLine,
} from '@/memory/update';
import { toast } from '@/st/toast';
import { computed } from 'vue';

/* 更新窗口：酒馆连不上安装来源时的说明和「改从…安装」按钮（认不出安装来源时说「安装来源」，改用码云） */
const text = computed(() => {
  const target = LINE_LABEL[defaultSwitchTarget()];
  const source = updateState.line ? LINE_LABEL[updateState.line] : '安装来源';
  return {
    switchButton: spaced(`改从${target}安装…`),
    unreachable: spaced(`酒馆服务器连不上${source}，可以改从${target}安装，内容相同，聊天和设置不受影响。`),
    stillUnreachable: spaced(`酒馆服务器还是连不上${source}，可以改从${target}安装。`),
    changelog: spaced(`在${updateState.changelogUrl.includes('gitee.com') ? '码云' : 'GitHub'}上查看更新记录`),
  };
});

/* 改用线路窗口：要改用的线路，和旧安装删除后没装上时可以换的另一条 */
const switching = computed(() => {
  const target = LINE_LABEL[updateState.switchTarget];
  return {
    title: spaced(`改用${target}线路`),
    lead: spaced(`从${target}重新安装棱镜宝书，之后都从这里更新：`),
    confirm: spaced(`改用${target}`),
    other: spaced(`改从${LINE_LABEL[otherLine(updateState.switchTarget)]}安装`),
  };
});

async function update() {
  try {
    const result = await performUpdate();
    if (result === 'updated') toast('更新完成，正在刷新酒馆…', 'success');
    else {
      toast('已经是最新版本。', 'success');
      closeUpdateDialog();
    }
  } catch {
    /* 失败原因已写进 updateState.error，显示在窗口里 */
  }
}

/* 酒馆连不上安装来源时：网络恢复后让酒馆再连一次；还是连不上就提示一句，窗口照旧 */
async function recheck() {
  const result = await checkUpdateNow();
  if (result === 'available' && updateState.sourceUnreachable) toast(text.value.stillUnreachable, 'warning');
}

async function switchTo(target: UpdateLine) {
  try {
    await switchLine(target);
    toast('安装完成，正在刷新酒馆…', 'success');
  } catch {
    /* 失败原因已写进 updateState.error，显示在窗口里 */
  }
}
</script>

<template>
  <ModalShell :open="updateState.dialogOpen" title="棱镜宝书有新版本" close-label="以后再说" @close="closeUpdateDialog">
    <div class="bbs-update" aria-live="polite">
      <p class="bbs-update-versions">
        {{ updateState.latest ? `当前 v${updateState.current} → 最新 v${updateState.latest}` : `当前 v${updateState.current}，安装来源有新版本。` }}
      </p>
      <UpdateNotes :notes="updateState.notes" />
      <p v-if="updateState.notesLoading && !updateState.notes.length" class="bbs-field-hint">正在读取更新说明…</p>
      <p v-else-if="!updateState.notes.length" class="bbs-field-hint">
        没能读取更新说明，不影响更新。<a v-if="updateState.changelogUrl" :href="updateState.changelogUrl" target="_blank" rel="noopener noreferrer">{{ text.changelog }}</a>
      </p>
      <p v-if="updateState.sourceUnreachable" class="bbs-callout is-warning">{{ text.unreachable }}</p>
      <p v-else class="bbs-field-hint">更新后自动刷新酒馆，聊天和设置不受影响。</p>
      <div v-if="updateState.error" class="bbs-callout is-danger" role="alert">{{ updateState.error }}</div>
    </div>
    <template #footer>
      <button class="bbs-btn" type="button" :disabled="updateState.updating" @click="closeUpdateDialog">以后再说</button>
      <button
        v-if="updateState.sourceUnreachable"
        class="bbs-btn"
        type="button"
        :disabled="updateState.checking || updateState.updating"
        title="让酒馆再连一次安装来源"
        @click="recheck"
      >{{ updateState.checking ? '检查中…' : '重新检查' }}</button>
      <button
        v-if="updateState.sourceUnreachable || updateState.offerSwitch"
        class="bbs-btn"
        :class="{ 'bbs-btn-primary': updateState.sourceUnreachable }"
        type="button"
        :disabled="updateState.checking || updateState.updating"
        @click="openSwitchDialog()"
      >{{ text.switchButton }}</button>
      <button v-if="!updateState.sourceUnreachable" class="bbs-btn bbs-btn-primary" type="button" :disabled="updateState.updating" @click="update">
        {{ updateState.updating ? '更新中…' : '立即更新' }}
      </button>
    </template>
  </ModalShell>

  <ModalShell :open="updateState.switchDialogOpen" :title="switching.title" tip="GitHub 和码云（国内镜像）内容相同，每次发布同时更新。连不上 GitHub 时用码云。" close-label="取消" @close="closeSwitchDialog">
    <div class="bbs-update" aria-live="polite">
      <p class="bbs-update-lead">{{ switching.lead }}</p>
      <p class="bbs-update-url">{{ LINE_URL[updateState.switchTarget] }}</p>
      <p class="bbs-field-hint">会先删除现有的安装目录，再下载最新版本并刷新酒馆。聊天、记忆和设置不受影响。</p>
      <div v-if="updateState.error" class="bbs-callout is-danger" role="alert">{{ updateState.error }}</div>
    </div>
    <template #footer>
      <button
        v-if="updateState.reinstallPending"
        class="bbs-btn"
        type="button"
        :disabled="updateState.updating"
        @click="switchTo(otherLine(updateState.switchTarget))"
      >{{ switching.other }}</button>
      <button v-else class="bbs-btn" type="button" :disabled="updateState.updating" @click="closeSwitchDialog">取消</button>
      <button class="bbs-btn bbs-btn-primary" type="button" :disabled="updateState.updating" @click="switchTo(updateState.switchTarget)">
        {{ updateState.updating ? '安装中…' : updateState.reinstallPending ? '重新安装' : switching.confirm }}
      </button>
    </template>
  </ModalShell>

  <ModalShell :open="updateState.updatedDialogOpen" :title="`棱镜宝书已更新到 v${updateState.current}`" close-label="知道了" @close="closeUpdatedDialog">
    <div class="bbs-update">
      <UpdateNotes :notes="updateState.updatedNotes" />
    </div>
    <template #footer>
      <button class="bbs-btn bbs-btn-primary" type="button" @click="closeUpdatedDialog">知道了</button>
    </template>
  </ModalShell>
</template>

<style scoped>
.bbs-update { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.bbs-update-versions { margin: 0; font-size: 15px; font-weight: 600; font-variant-numeric: tabular-nums; color: var(--bbs-ink); }
.bbs-update-lead { margin: 0; font-size: 14px; line-height: 1.75; color: var(--bbs-ink); }
.bbs-update-url { margin: 0; padding: 10px 14px; border-radius: 12px; background: var(--bbs-tint); color: var(--bbs-ink); font: 12.5px/1.6 var(--bbs-font-mono); overflow-wrap: anywhere; user-select: all; }
.bbs-update .bbs-field-hint { margin: 0; }
</style>
