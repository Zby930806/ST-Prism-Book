<script setup lang="ts">
/**
 * 设置行：一行标签 + 控件，说明收在标签旁的 ⓘ 里（tip，含代码、加粗时用 tip 插槽），行下不写文字。
 *
 * 渲染成单独一行，不加外层包裹：卡片里的相邻选择器（如 .bbs-vec-io + .bbs-switch-row）照常生效。控件放默认插槽。
 * kind：switch 为开关行，num 为数字或短下拉行（控件靠右）。
 * as：控件是原生 input/select 时用 label，点标签即聚焦控件；BbsSelect 等自绘控件用 div（在控件上写 aria-label）。
 * 其余属性（class 等）落在行元素上。样式在 settings.css。
 * 读屏：说明另放一份隐藏文本，挂载后接到行内第一个控件的 aria-describedby 上；控件名称只取标签文字，不把 ⓘ 念进去。
 */
import InfoTip from '@/components/InfoTip.vue';
import { onMounted, ref, useId, useSlots } from 'vue';

defineOptions({ inheritAttrs: false });

const props = withDefaults(defineProps<{
  label: string;
  tip?: string;
  kind?: 'switch' | 'num';
  as?: 'label' | 'div';
}>(), {
  tip: '',
  kind: 'switch',
  as: 'label',
});

const slots = useSlots();
const labelId = useId();
const tipId = useId();
const rowEl = ref<HTMLElement | null>(null);
onMounted(() => {
  if (!props.tip && !slots.tip) return;
  const control = rowEl.value?.querySelector<HTMLElement>('input, select, textarea, button');
  if (!control) return;
  if (!control.hasAttribute('aria-describedby')) control.setAttribute('aria-describedby', tipId);
  if (!control.hasAttribute('aria-label') && !control.hasAttribute('aria-labelledby')) control.setAttribute('aria-labelledby', labelId);
});
</script>

<template>
  <component :is="as" ref="rowEl" v-bind="$attrs" :class="kind === 'num' ? 'bbs-num-row' : 'bbs-switch-row'">
    <span class="bbs-field-label"><span :id="labelId">{{ label }}</span><InfoTip v-if="tip || $slots.tip" :label="label"><slot name="tip">{{ tip }}</slot></InfoTip></span>
    <slot />
    <span v-if="tip || $slots.tip" :id="tipId" hidden><slot name="tip">{{ tip }}</slot></span>
  </component>
</template>
