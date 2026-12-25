<script setup lang="ts">
/**
 * 设置页：页头、总开关、分组目录与各分组。每张设置卡片在 cards/ 下单独成文件；
 * 多个卡片共用的样式在 settings.css，最先导入，排在各卡片的 scoped 样式之前。
 * 卡片默认收起；「注入设置」在时间标签提示词超出预算时自动展开（见 InjectionCard）。
 */
import './settings.css';
import InfoTip from '@/components/InfoTip.vue';
import PageHeader from '@/components/PageHeader.vue';
import { API_KEY_STORAGE_NOTE, apiSettings } from '@/api/settings';
import { checkUpdateNow, defaultSwitchTarget, INTERNAL_UPDATE_NOTICE, LINE_LABEL, openSwitchDialog, openUpdateDialog, spaced, updateState } from '@/memory/update';
import { computed, ref, useId } from 'vue';
import ApiChannelsCard from './cards/ApiChannelsCard.vue';
import OtherApiCard from './cards/OtherApiCard.vue';
import BasicCard from './cards/BasicCard.vue';
import SummaryCard from './cards/SummaryCard.vue';
import InjectionCard from './cards/InjectionCard.vue';
import VectorCard from './cards/VectorCard.vue';
import RecallDebugCard from './cards/RecallDebugCard.vue';
import PromptsCard from './cards/PromptsCard.vue';
import ExcludeCharsCard from './cards/ExcludeCharsCard.vue';
import ExcludeWorldCard from './cards/ExcludeWorldCard.vue';
import StripTagsCard from './cards/StripTagsCard.vue';
import CarryoverCard from './cards/CarryoverCard.vue';
import MigrateCard from './cards/MigrateCard.vue';
import DataApiCard from './cards/DataApiCard.vue';
import SettingsBackupCard from './cards/SettingsBackupCard.vue';
import RestoreHiddenFloors from './RestoreHiddenFloors.vue';

/* 总开关：读屏名称固定为功能名，开关状态由 aria-checked 表达，说明作为描述。 */
const masterDescId = useId();
const MASTER_TIP = '停用后不再摘要和注入，也不再隐藏新的楼层，已有记忆保留。之前隐藏的旧楼层仍保持隐藏，停用后可在这里恢复显示。';

/* —— 版本与更新：有新版本时「更新」打开更新窗口（App 上的 UpdateDialog）；没有时可以手动检查一次（checkUpdateNow，结果用提示告知） —— */

/* 更新线路：安装来源是本扩展的 GitHub 仓库或码云镜像（或酒馆连不上安装来源）时显示，可以改用另一条 */
const lineText = computed(() => {
  const { line, sourceUnreachable } = updateState;
  if (!line) return '酒馆连不上安装来源';
  return `更新线路：${LINE_LABEL[line]}${sourceUnreachable ? '（酒馆连不上）' : ''}`;
});
const switchButton = computed(() => spaced(`改用${LINE_LABEL[defaultSwitchTarget()]}`));

/* 设置目录：只在页内跳转，不改配置。 */
const settingsRoot = ref<HTMLElement | null>(null);
const SETTINGS_GROUPS = [
  { id: 'common', label: '常用设置' },
  { id: 'memory', label: '记忆与召回' },
  { id: 'prompts', label: '提示词' },
  { id: 'advanced', label: '高级过滤' },
  { id: 'data', label: '数据与迁移' },
] as const;
function goToSettingsGroup(id: string) {
  // 限定在本页根节点内，兼容 ST 的 Shadow DOM，不修改宿主页面 hash。
  const heading = settingsRoot.value?.querySelector<HTMLElement>('#prism-settings-' + id);
  if (!heading) return;
  heading.scrollIntoView({ block: 'start', behavior: 'auto' });
  heading.focus({ preventScroll: true });
}
</script>

<template>
  <section ref="settingsRoot" class="bbs-page prism-settings">
    <PageHeader title="设置">
      <template #actions>
        <button
          v-if="updateState.available"
          class="bbs-btn bbs-btn-primary bbs-btn-sm"
          type="button"
          :disabled="updateState.updating"
          :title="updateState.latest ? '更新到 v' + updateState.latest : '更新到最新版本'"
          @click="openUpdateDialog"
        >{{ updateState.updating ? '更新中…' : '更新' }}</button>
        <button
          v-else
          class="bbs-btn bbs-btn-sm"
          type="button"
          :disabled="updateState.checking"
          @click="checkUpdateNow"
        >{{ updateState.checking ? '检查中…' : '检查更新' }}</button>
      </template>
    </PageHeader>

    <div class="prism-overview">
      <div class="bbs-master" :class="{ 'is-off': !apiSettings.enabled }">
        <div class="bbs-master-text">
          <h3 class="bbs-master-title">{{ apiSettings.enabled ? '棱镜宝书已启用' : '棱镜宝书已停用' }}</h3>
          <InfoTip label="总开关" :text="MASTER_TIP" />
          <span :id="masterDescId" hidden>{{ MASTER_TIP }}</span>
        </div>
        <!-- 总开关：与其他设置项同一种开关；外层 label 提供 44px 点按区域 -->
        <label class="prism-master-control" :title="apiSettings.enabled ? '停用棱镜宝书记忆引擎' : '启用棱镜宝书记忆引擎'">
          <input
            v-model="apiSettings.enabled"
            type="checkbox"
            role="switch"
            class="bbs-switch"
            aria-label="棱镜宝书记忆引擎"
            :aria-describedby="masterDescId"
          />
        </label>
      </div>
      <!-- 停用（总开关关闭或当前角色被排除）且当前聊天有本插件隐藏的楼层时，提供恢复显示 -->
      <RestoreHiddenFloors />
    </div>

    <div class="prism-settings-layout">
      <nav class="prism-settings-nav" aria-label="设置分组目录">
        <button v-for="group in SETTINGS_GROUPS" :key="group.id" type="button" :aria-controls="'prism-settings-' + group.id" @click="goToSettingsGroup(group.id)">{{ group.label }}</button>
      </nav>
      <div class="bbs-sections">
        <section class="prism-settings-group prism-group-common" aria-labelledby="prism-settings-common">
          <header class="prism-group-head">
            <h2 id="prism-settings-common" tabindex="-1">常用设置</h2>
          </header>
          <div class="prism-group-cards">
            <ApiChannelsCard />
            <OtherApiCard />
            <BasicCard />
            <SummaryCard />
          </div>
        </section>

        <section class="prism-settings-group prism-group-memory" aria-labelledby="prism-settings-memory">
          <header class="prism-group-head">
            <h2 id="prism-settings-memory" tabindex="-1">记忆与召回</h2>
          </header>
          <div class="prism-group-cards">
            <InjectionCard />
            <VectorCard />
            <RecallDebugCard />
          </div>
        </section>

        <section class="prism-settings-group prism-group-prompts" aria-labelledby="prism-settings-prompts">
          <header class="prism-group-head">
            <h2 id="prism-settings-prompts" tabindex="-1">提示词</h2>
          </header>
          <div class="prism-group-cards">
            <PromptsCard />
          </div>
        </section>

        <section class="prism-settings-group prism-group-advanced" aria-labelledby="prism-settings-advanced">
          <header class="prism-group-head">
            <h2 id="prism-settings-advanced" tabindex="-1">高级过滤</h2>
          </header>
          <div class="prism-group-cards">
            <ExcludeCharsCard />
            <ExcludeWorldCard />
            <StripTagsCard />
          </div>
        </section>

        <section class="prism-settings-group prism-group-data" aria-labelledby="prism-settings-data">
          <header class="prism-group-head">
            <h2 id="prism-settings-data" tabindex="-1">数据与迁移</h2>
          </header>
          <div class="prism-group-cards">
            <CarryoverCard />
            <MigrateCard />
            <DataApiCard />
            <SettingsBackupCard />
          </div>
        </section>
      </div>
    </div>
    <!-- 版本、更新线路、原作和密钥提醒：全插件只在这里出现一次 -->
    <footer class="prism-settings-footnote">
      <p class="prism-about">
        <span>v{{ updateState.current || '—' }}<InfoTip label="怎么更新" :text="INTERNAL_UPDATE_NOTICE" /></span>
        <template v-if="updateState.line || updateState.sourceUnreachable">
          <span>{{ lineText }}</span>
          <button class="bbs-btn bbs-btn-sm" type="button" :disabled="updateState.updating" @click="openSwitchDialog()">{{ switchButton }}</button>
        </template>
        <span>原作：柏柏（ST-BaiBai-Book）</span>
      </p>
      <p>{{ API_KEY_STORAGE_NOTE }}</p>
    </footer>
  </section>
</template>

<style scoped>
/* 页面级样式：总开关、目录、分组和页脚。卡片内部的部件见 settings.css 与各卡片自己的样式。 */

/* 设置页根节点：容器断点按插件实际可用宽度生效，而非宿主浏览器宽度。 */
.prism-settings { display: flex; flex-direction: column; min-width: 0; color: var(--bbs-ink); container: prism-settings / inline-size; }

/* —— 总开关 —— */
.prism-overview { margin-bottom: 18px; }
.bbs-master { display: flex; align-items: center; gap: 16px; padding: 8px 16px 8px 20px; border-radius: var(--bbs-radius-lg); background: var(--bbs-surface); }
.bbs-master-text { flex: 1 1 auto; display: flex; align-items: center; min-width: 0; }
.bbs-master-title { margin: 0; font-size: 16px; font-weight: 600; line-height: 1.5; color: var(--bbs-ink); }
.bbs-master.is-off .bbs-master-title { color: var(--bbs-ink-soft); }
/* 总开关的点按区域：外层 label 撑到 44px 高 */
.prism-master-control { display: flex; flex: 0 0 auto; align-items: center; justify-content: center; min-width: 54px; min-height: 44px; cursor: pointer; }

/* —— 分组目录：只有字，点了跳到那一组 —— */
.prism-settings-layout { display: grid; gap: 24px; min-width: 0; }
.prism-settings-nav { display: flex; flex-wrap: wrap; gap: 2px; min-width: 0; margin-left: -14px; }
.prism-settings-nav button { flex: 0 0 auto; min-height: var(--bbs-control-h); padding: 0 14px; border: 0; border-radius: var(--bbs-radius-pill); background: transparent; color: var(--bbs-ink-soft); font-size: 13.5px; font-weight: 500; white-space: nowrap; cursor: pointer; }
.prism-settings-nav button:hover { background: var(--bbs-tint); color: var(--bbs-ink); }

/* —— 分组：一组卡片共用一个面，卡片之间一条细线 —— */
.bbs-sections { display: flex; flex-direction: column; gap: 36px; min-width: 0; }
.prism-settings-group { min-width: 0; }
.prism-group-head { min-width: 0; margin-bottom: 10px; }
.prism-group-head h2 { margin: 0; font-size: 22px; font-weight: 700; line-height: 1.5; color: var(--bbs-ink); scroll-margin-block-start: 8px; }
.prism-group-head h2:focus-visible { outline: 2px solid var(--bbs-accent); outline-offset: 3px; border-radius: 4px; }
.prism-group-cards { border-radius: var(--bbs-radius-lg); background: var(--bbs-surface); }
.prism-group-cards > * + * { border-top: .5px solid var(--bbs-line); }
/* 展开的内容里有贴边的焦点环和下拉，不裁切；收着时整块不参与绘制 */
.prism-settings :deep(.bbs-collapsible.is-open > .bbs-collapsible-outer > .bbs-collapsible-inner) { overflow: visible; }
.prism-settings :deep(.bbs-collapsible:not(.is-open) > .bbs-collapsible-outer) { visibility: hidden; }

/* 卡片里的状态文字与输入框（由子卡片渲染）：用 :deep 下探到整页。 */
.prism-settings :deep(.bbs-input) { min-width: 0; max-width: 100%; }

/* —— 页脚：版本、更新线路和原作一行，放不下时换行；其下密钥提醒 —— */
.prism-settings-footnote { margin: 36px 0 0; padding-top: 18px; border-top: .5px solid var(--bbs-line-strong); font-size: 12.5px; line-height: 1.8; color: var(--bbs-ink-muted); }
.prism-settings-footnote p { margin: 0; }
.prism-settings-footnote .prism-about { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 14px; margin-bottom: 8px; font-size: 13px; color: var(--bbs-ink-soft); }

@container prism-settings (max-width: 520px) {
  .bbs-master { gap: 12px; padding: 6px 12px 6px 16px; }
}
@media (max-width: 640px) {
  /* 目录放不下时横向滑动 */
  .prism-settings-nav { flex-wrap: nowrap; margin: 0 calc(var(--bbs-page-pad) * -1); padding: 0 calc(var(--bbs-page-pad) - 12px); overflow-x: auto; scrollbar-width: none; }
  .prism-settings-nav::-webkit-scrollbar { display: none; }
  .prism-settings-nav button { padding: 0 12px; font-size: 14px; }
}
</style>
