<script setup lang="ts">
/**
 * API 设置里的「自定义请求头、请求体」：一个默认收起的折叠行，里面两个多行输入框。
 * 副 API 渠道弹窗和札记、世界书、规划的专用 API 设置共用。
 * 这里只管填写和就地提示；保存前的检查由各自的表单调用 customRequestIssue。
 */
import { computed, ref } from 'vue';
import { customRequestEmpty, describeCustomRequest, parseCustomBody, parseCustomHeaders } from '@/api/customRequest';

const props = defineProps<{ headers?: string; body?: string; disabled?: boolean }>();
const emit = defineEmits<{ (e: 'update:headers', value: string): void; (e: 'update:body', value: string): void }>();

const source = computed(() => ({ customHeaders: props.headers, customBody: props.body }));
// 已经填了内容的，打开时就展开；之后展开、收起由用户决定
const open = ref(!customRequestEmpty(source.value));
const meta = computed(() => describeCustomRequest(source.value));

const headersResult = computed(() => parseCustomHeaders(props.headers));
const bodyResult = computed(() => parseCustomBody(props.body));
/** 只列名称：值里可能有密钥。 */
const headerNames = computed(() => (headersResult.value.ok ? Object.keys(headersResult.value.value).join('、') : ''));
/** 读出来的请求体参数，核对数字、true/false 有没有被当成文字。 */
const bodyPreview = computed(() => {
  if (!bodyResult.value.ok || !Object.keys(bodyResult.value.value).length) return '';
  const text = JSON.stringify(bodyResult.value.value);
  return text.length > 300 ? text.slice(0, 300) + '…' : text;
});
const textOf = (event: Event) => (event.target as HTMLTextAreaElement).value;
</script>

<template>
  <details class="bbs-disclosure prism-custom-request" :open="open" @toggle="open = ($event.target as HTMLDetailsElement).open">
    <summary>自定义请求头、请求体 <span class="bbs-disclosure-meta">{{ meta }}</span></summary>
    <p class="bbs-field-hint">留空则不添加。每行一个「名称: 值」，也可填写一个 JSON 对象；以 # 开头的行不发送。</p>

    <label class="prism-custom-field">
      <span class="prism-custom-label">自定义请求头</span>
      <textarea
        class="bbs-input prism-custom-text"
        rows="3"
        spellcheck="false"
        autocomplete="off"
        autocapitalize="off"
        aria-label="自定义请求头"
        :value="headers ?? ''"
        :disabled="disabled"
        :aria-invalid="!headersResult.ok"
        :placeholder="'X-Title: MyApp'"
        @input="emit('update:headers', textOf($event))"
      ></textarea>
    </label>
    <p v-if="!headersResult.ok" class="bbs-callout is-danger" role="alert">{{ headersResult.error }}。</p>
    <p v-else-if="headerNames" class="bbs-field-hint prism-custom-preview">将发送的请求头：{{ headerNames }}</p>
    <p class="bbs-field-hint">随每次请求发送，拉取模型列表时同样发送。名称为 Authorization 时，替换由 API 密钥生成的请求头。内容可能含密钥，导出设置备份时与 API 密钥一样去掉。</p>

    <label class="prism-custom-field">
      <span class="prism-custom-label">自定义请求体</span>
      <textarea
        class="bbs-input prism-custom-text"
        rows="3"
        spellcheck="false"
        autocomplete="off"
        autocapitalize="off"
        aria-label="自定义请求体"
        :value="body ?? ''"
        :disabled="disabled"
        :aria-invalid="!bodyResult.ok"
        :placeholder="'top_p: 0.9\nenable_thinking: false'"
        @input="emit('update:body', textOf($event))"
      ></textarea>
    </label>
    <p v-if="!bodyResult.ok" class="bbs-callout is-danger" role="alert">{{ bodyResult.error }}。</p>
    <p v-else-if="bodyPreview" class="bbs-field-hint prism-custom-preview">将发送的参数：<code>{{ bodyPreview }}</code></p>
    <p class="bbs-field-hint">合并进请求体，与温度、最大输出等同名时以此处为准。值为对象或数组时写成一行 JSON，如 thinking: {"type": "disabled"}。messages、model、stream 不能在此设置。</p>
  </details>
</template>

<style scoped>
.prism-custom-request { min-width: 0; }
.prism-custom-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.prism-custom-label {
  font-size: 12px;
  line-height: 1.6;
  color: var(--bbs-ink-soft);
}
/* 名称和值都是英文、符号居多：等宽字体，长值在框内换行 */
textarea.prism-custom-text {
  width: 100%;
  min-width: 0;
  min-height: 72px;
  font-family: var(--bbs-font-mono);
  font-size: 12.5px;
  line-height: 1.6;
  overflow-wrap: anywhere;
}
.prism-custom-request .bbs-callout { margin: 6px 0 0; font-size: 12.5px; }
.prism-custom-request .prism-custom-preview { margin: 6px 0 0; }
.prism-custom-preview code {
  font-family: var(--bbs-font-mono);
  overflow-wrap: anywhere;
}
/* 两个输入框之间留出间隔：第一段的说明之后再接第二个标题 */
.prism-custom-field + .bbs-field-hint,
.prism-custom-field + .bbs-callout + .bbs-field-hint,
.prism-custom-field + .prism-custom-preview + .bbs-field-hint { margin-top: 6px; }
</style>
