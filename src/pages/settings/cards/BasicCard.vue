<script setup lang="ts">
/* 基本设置：主题、导航、入口按钮、楼层面板与屏幕悬浮球。 */
import BrandMark from '@/components/BrandMark.vue';
import Collapsible from '@/components/Collapsible.vue';
import InfoTip from '@/components/InfoTip.vue';
import SegmentedControl from '@/components/SegmentedControl.vue';
import { ui, THEMES, ORB_SHAPES, type NavPosition } from '@/state/ui';
import { uploadOrbImage } from '@/st/upload';
import { toast } from '@/st/toast';
import { ref, useId, watch } from 'vue';
import SettingRow from '../SettingRow.vue';

const navOptions: { value: NavPosition; label: string }[] = [
  { value: 'auto', label: '自动' },
  { value: 'top', label: '顶部' },
  { value: 'bottom', label: '底部' },
];

/* —— 悬浮球自定义图标:选图 → 压缩上传到 ST 服务器 → 存路径串(跨设备同步) —— */
const orbFileInput = ref<HTMLInputElement | null>(null);
const orbUploading = ref(false);
// 预览图加载失败(图片已被删除或路径来自别的酒馆)时显示默认小狐狸,并提示重新上传
const orbPreviewFailed = ref(false);
watch(() => ui.orbImage, () => { orbPreviewFailed.value = false; });
function pickOrbImage() {
  orbFileInput.value?.click();
}
async function onOrbFileChange(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = ''; // 复位,允许重复选同一文件
  if (!file) return;
  orbUploading.value = true;
  try {
    ui.orbImage = await uploadOrbImage(file);
    toast('悬浮球图标已更新', 'success');
  } catch (err) {
    toast(err instanceof Error ? err.message : '上传失败', 'error');
  } finally {
    orbUploading.value = false;
  }
}
function resetOrbImage() {
  ui.orbImage = '';
}

// 读屏：滑块用可见标签命名（分段选择由 SegmentedControl 的 label 命名）
const ids = { opacity: useId(), size: useId() };
const themeOptions = THEMES.map(t => ({ value: t.value, label: t.label, icon: t.icon }));
</script>

<template>
  <Collapsible class="prism-settings-card" title="基本设置" :open="false">
    <div class="bbs-field">
      <div class="bbs-field-head">
        <span class="bbs-field-label">主题</span>
      </div>
      <SegmentedControl v-model="ui.theme" :options="themeOptions" label="主题" />
    </div>

    <div class="bbs-field">
      <div class="bbs-field-head">
        <span class="bbs-field-label">导航位置</span>
      </div>
      <SegmentedControl v-model="ui.navPosition" :options="navOptions" label="导航位置" />
    </div>

    <SettingRow label="点当前页导航关闭窗口（手机）">
      <input v-model="ui.navTapClose" type="checkbox" role="switch" class="bbs-checkbox bbs-switch" />
    </SettingRow>
    <SettingRow label="在酒馆顶栏显示按钮">
      <input v-model="ui.showTopBar" type="checkbox" role="switch" class="bbs-checkbox bbs-switch" />
    </SettingRow>
    <SettingRow label="在聊天框上方显示按钮">
      <input v-model="ui.showQuickReply" type="checkbox" role="switch" class="bbs-checkbox bbs-switch" />
    </SettingRow>
    <SettingRow label="在快捷回复栏显示召回" tip="在输入框上方的快捷回复栏显示「召回」按钮，标注上次召回的段数，点开可看召回内容和注入方式（全文或摘要）。启用向量记忆后才会显示。">
      <input v-model="ui.showRecallQuickReply" type="checkbox" role="switch" class="bbs-checkbox bbs-switch" />
    </SettingRow>
    <SettingRow label="启用楼层面板" tip="显示在每条 AI 回复下方，可查看和修改本楼的摘要与数据变动，或把本楼标为「番外」（不摘要、不总结、不注入）。启用向量记忆时，还会记录生成本楼前的召回内容。">
      <input v-model="ui.showFloorPanel" type="checkbox" role="switch" class="bbs-checkbox bbs-switch" />
    </SettingRow>

    <!-- 屏幕悬浮球:配置项多,收进可收缩小分组 -->
    <Collapsible title="屏幕悬浮球" :open="false">
      <SettingRow label="显示屏幕悬浮球">
        <input v-model="ui.showOrb" type="checkbox" role="switch" class="bbs-checkbox bbs-switch" />
      </SettingRow>

      <!-- 形状:仅开启时可配 -->
      <div v-if="ui.showOrb" class="bbs-field">
        <div class="bbs-field-head">
          <span class="bbs-field-label">形状</span>
        </div>
        <SegmentedControl v-model="ui.orbShape" :options="ORB_SHAPES" label="悬浮球形状" />
      </div>

      <!-- 静止透明度:仅开启时可配 -->
      <div v-if="ui.showOrb" class="bbs-field">
        <div class="bbs-field-head">
          <span :id="ids.opacity" class="bbs-field-label">静止透明度</span>
          <span class="bbs-field-value">{{ ui.orbOpacity }}%</span>
        </div>
        <input v-model.number="ui.orbOpacity" type="range" min="20" max="100" step="1" class="bbs-range" :aria-labelledby="ids.opacity" :aria-valuetext="ui.orbOpacity + '%'" />
      </div>

      <!-- 大小:仅开启时可配 -->
      <div v-if="ui.showOrb" class="bbs-field">
        <div class="bbs-field-head">
          <span :id="ids.size" class="bbs-field-label">大小</span>
          <span class="bbs-field-value">{{ ui.orbSize }}px</span>
        </div>
        <input v-model.number="ui.orbSize" type="range" min="32" max="80" step="1" class="bbs-range" :aria-labelledby="ids.size" :aria-valuetext="ui.orbSize + 'px'" />
      </div>

      <!-- 图标:仅开启时可配 -->
      <div v-if="ui.showOrb" class="bbs-field-head">
        <span class="bbs-field-label">图标<InfoTip label="悬浮球图标" text="支持普通图片和 GIF 动图（保留动画，不超过 2MB）。图标上传到酒馆服务器，换设备也能用。" /></span>
      </div>
      <div v-if="ui.showOrb" class="bbs-orb-config">
        <div class="bbs-orb-preview" :class="[`shape-${ui.orbShape}`, { 'has-image': !!ui.orbImage && !orbPreviewFailed }]">
          <img v-if="ui.orbImage && !orbPreviewFailed" :src="ui.orbImage" alt="悬浮球图标预览" @error="orbPreviewFailed = true" />
          <BrandMark v-else :size="ui.orbShape === 'bookmark' ? 30 : 32" class="bbs-orb-preview-mark" />
        </div>
        <div class="bbs-orb-config-actions">
          <button type="button" class="bbs-btn bbs-btn-sm" :disabled="orbUploading" @click="pickOrbImage">
            {{ orbUploading ? '上传中…' : ui.orbImage ? '更换图标' : '上传图标' }}
          </button>
          <button v-if="ui.orbImage" type="button" class="bbs-btn bbs-btn-sm" @click="resetOrbImage">恢复默认</button>
        </div>
        <input ref="orbFileInput" type="file" accept="image/*" hidden @change="onOrbFileChange" />
      </div>
      <p v-if="ui.showOrb && ui.orbImage && orbPreviewFailed" class="bbs-callout is-warning" role="status">自定义图标加载失败，已改用默认图标。</p>
    </Collapsible>
  </Collapsible>
</template>

<style scoped>
.bbs-field + .bbs-switch-row { margin-top: 4px; }
.bbs-switch-row + .bbs-field { margin-top: 12px; }
/* 字段右上角的数值(如透明度百分比) */
.bbs-field-value { font-size: 14px; font-variant-numeric: tabular-nums; color: var(--bbs-ink-muted); }

/* 滑块:用主题色,跨浏览器统一外观。元素高 28px 作为点按区域，4px 轨道居中绘制；滑块 22px。 */
.bbs-range { display: block; width: 100%; height: 28px; margin: 2px 0 8px; background: transparent; outline: none; -webkit-appearance: none; appearance: none; cursor: pointer; }
.bbs-range::-webkit-slider-runnable-track { height: 4px; border-radius: var(--bbs-radius-pill); background: var(--bbs-track); }
.bbs-range::-moz-range-track { height: 4px; border-radius: var(--bbs-radius-pill); background: var(--bbs-track); }
.bbs-range::-webkit-slider-thumb { -webkit-appearance: none; appearance: none; width: 22px; height: 22px; margin-top: -9px; border: 0; border-radius: 50%; background: var(--bbs-fill); box-shadow: 0 2px 6px rgba(0,0,0,.24); }
.bbs-range::-moz-range-thumb { width: 22px; height: 22px; border: 0; border-radius: 50%; background: var(--bbs-fill); box-shadow: 0 2px 6px rgba(0,0,0,.24); }
@media (max-width: 640px), (pointer: coarse) { .bbs-range { height: 36px; } }
.bbs-range:focus-visible { outline: 2px solid var(--bbs-accent); outline-offset: 3px; border-radius: 8px; }

/* 悬浮球图标配置:预览 + 操作按钮。预览随所选形状变化 */
.bbs-orb-config { display: flex; align-items: center; gap: 14px; margin-bottom: 8px; }
.bbs-orb-preview { flex: 0 0 auto; display: flex; align-items: center; justify-content: center; width: 48px; height: 48px; overflow: hidden; background: var(--bbs-tint); }
.bbs-orb-preview img { width: 100%; height: 100%; object-fit: cover; }
.bbs-orb-preview.shape-bookmark { clip-path: polygon(0 0, 100% 0, 100% 100%, 50% 78%, 0 100%); }
.bbs-orb-preview.shape-bookmark .bbs-orb-preview-mark { margin-bottom: 8px; }
.bbs-orb-preview.shape-circle { border-radius: 50%; }
.bbs-orb-preview.shape-square { border-radius: 12px; }
.bbs-orb-config-actions { display: flex; flex-wrap: wrap; gap: 8px; }
</style>
