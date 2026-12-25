<script setup lang="ts">
import Icon from '@/components/Icon.vue';
import { PAGES } from '@/pages/registry';
import { closeBook, ui } from '@/state/ui';
import { updateState } from '@/memory/update';
import { pendingCount } from '@/worldbook/service';
import { computed } from 'vue';

const props = defineProps<{ placement: 'top' | 'bottom'; narrow?: boolean }>();

// 设置页有可用更新时,在「设置」导航项上亮一个红点角标(提示用户进设置页更新);
// 世界书有待审核的建议时,在「世界书」导航项上亮角标。
const worldbookPending = computed(() => pendingCount());
function dotNote(id: string): string {
  if (id === 'settings' && updateState.available) return '有可用更新';
  if (id === 'worldbook' && worldbookPending.value > 0) return worldbookPending.value + ' 条建议待审核';
  return '';
}

// 移动端:再点一下当前页的导航按钮即关闭整窗(省得去够右上角的 ×);非当前页正常切页。
// 受 ui.navTapClose 开关控制(默认开,怕误触的用户可在设置里关)。
function onNavClick(id: string) {
  if (props.narrow && ui.navTapClose && ui.activePage === id) {
    closeBook();
    return;
  }
  ui.activePage = id;
}
</script>

<template>
  <nav aria-label="宝书功能导航" class="bbs-nav" :class="[`is-${placement}`, { 'is-narrow': narrow }]">
    <button
      v-for="p in PAGES"
      :key="p.id"
      class="bbs-nav-item"
      :class="{ 'is-active': ui.activePage === p.id }"
      type="button"
      :title="dotNote(p.id) ? `${p.label}（${dotNote(p.id)}）` : p.label"
      :aria-label="dotNote(p.id) ? `${p.label}（${dotNote(p.id)}）` : p.label"
      :aria-current="ui.activePage === p.id ? 'page' : undefined"
      @click="onNavClick(p.id)"
    >
      <span class="bbs-nav-icon-wrap">
        <Icon :name="p.id" class="bbs-nav-icon" />
        <!-- 有可用更新、有待审核的世界书建议:亮角标 -->
        <span v-if="dotNote(p.id)" class="bbs-nav-dot" :class="{ 'is-accent': p.id === 'worldbook' }" aria-hidden="true"></span>
      </span>
      <!-- 所有导航位置保留中文标签；窄屏采用上下图文，避免仅凭图标辨识 -->
      <span class="bbs-nav-label">{{ p.label }}</span>
    </button>
  </nav>
</template>

<style scoped>
/* 一颗悬浮的胶囊：在顶部时浮在题头的景上（后面那块磨砂画在景里，见 scenePaint.ts），在底部时浮在正文上、底色是实的。
   宽度随内容，项数随注册的页面数变化；窄屏撑满一行，各项等宽。 */
.bbs-nav {
  position: absolute;
  z-index: 6;
  left: 50%;
  display: flex;
  padding: 4px;
  border-radius: var(--bbs-radius-pill);
  box-shadow: var(--bbs-glass-edge);
  transform: translateX(-50%);
}
.bbs-nav.is-top { top: 10px; background: var(--bbs-glass); }
.bbs-nav.is-bottom { bottom: 18px; background: var(--bbs-dock); }

.bbs-nav-item {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-width: 0;
  min-height: 36px;
  padding: 0 13px;
  border: 0;
  border-radius: var(--bbs-radius-pill);
  background: transparent;
  color: var(--bbs-glass-soft);
  font: 500 13px/1 var(--bbs-font-sans);
  white-space: nowrap;
  cursor: pointer;
  /* 底色和字色立刻变：逐帧渐变要主线程重画，手机上切页会掉帧 */
  transition: transform .3s var(--bbs-spring);
}
.bbs-nav-item:hover { color: var(--bbs-glass-ink); }
.bbs-nav-item:active { transform: scale(.96); transition-duration: .08s; }
.bbs-nav-item.is-active { background: var(--bbs-glass-on); color: var(--bbs-glass-ink); font-weight: 600; box-shadow: var(--bbs-nav-on-edge); }
.bbs-nav.is-bottom .bbs-nav-item.is-active { background: var(--bbs-tint-2); box-shadow: none; }
.bbs-nav-item:focus-visible { outline: 2px solid var(--bbs-accent); outline-offset: 2px; }

.bbs-nav-icon { font-size: 16px; }
.bbs-nav-icon-wrap { position: relative; display: inline-flex; align-items: center; justify-content: center; }
.bbs-nav-dot { position: absolute; top: -3px; right: -4px; width: 7px; height: 7px; border-radius: 50%; background: var(--bbs-danger); }
.bbs-nav-dot.is-accent { background: var(--bbs-fill); }

/* 窄窗口：只留文字，八项都放得下。有角标时角标跟在字后面 */
@media (min-width: 641px) and (max-width: 1000px) {
  .bbs-nav-icon { display: none; }
  .bbs-nav-item { padding: 0 11px; gap: 0; }
  .bbs-nav-icon-wrap { order: 2; }
  .bbs-nav-dot { top: -9px; right: -7px; }
}

/* 窄屏：上下图文，撑满一行 */
.bbs-nav.is-narrow { left: 12px; right: 12px; padding: 5px; border-radius: 30px; transform: none; }
.bbs-nav.is-narrow.is-top { top: 70px; padding: 4px; border-radius: 26px; }
.bbs-nav.is-narrow.is-bottom { bottom: calc(12px + env(safe-area-inset-bottom, 0px)); }
.bbs-nav.is-narrow .bbs-nav-item { flex: 1 1 0; flex-direction: column; gap: 4px; min-height: 50px; padding: 0; border-radius: 25px; font-size: 11px; }
.bbs-nav.is-narrow.is-top .bbs-nav-item { min-height: 44px; gap: 3px; border-radius: 22px; }
.bbs-nav.is-narrow .bbs-nav-icon { font-size: 19px; }
@media (max-width: 360px) { .bbs-nav.is-narrow { left: 8px; right: 8px; } .bbs-nav.is-narrow .bbs-nav-item { font-size: 10.5px; } }
@media (hover: none) and (pointer: coarse) { .bbs-nav-item { transition: none; } }
</style>
