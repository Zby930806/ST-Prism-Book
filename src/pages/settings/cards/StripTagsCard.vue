<script setup lang="ts">
/* 自定义清洗标签：用户填标签名（如 snow），清洗正文时把 <snow>…</snow> 整块删掉。 */
import Collapsible from '@/components/Collapsible.vue';
import Icon from '@/components/Icon.vue';
import InfoTip from '@/components/InfoTip.vue';
import { apiSettings, sanitizeTagName } from '@/api/settings';
import { ref } from 'vue';

const stripTagDraft = ref('');
function addStripTag() {
  const tag = sanitizeTagName(stripTagDraft.value);
  if (!tag) {
    stripTagDraft.value = '';
    return;
  }
  if (!apiSettings.customStripTags.includes(tag)) apiSettings.customStripTags.push(tag);
  stripTagDraft.value = '';
}
function removeStripTag(tag: string) {
  const idx = apiSettings.customStripTags.indexOf(tag);
  if (idx >= 0) apiSettings.customStripTags.splice(idx, 1);
}
</script>

<template>
  <Collapsible class="prism-settings-card" title="自定义清洗标签" :open="false">
    <div class="bbs-field-head">
      <span class="bbs-field-label">标签名<InfoTip label="清洗标签">正文里混有其他插件或世界书生成的格式块时填写，如 <code>&lt;snow&gt;…&lt;/snow&gt;</code> 只填 <code>snow</code>。摘要、建立索引和召回时会删除整块及其内容。修改后不需要重建索引。</InfoTip></span>
    </div>
    <div class="bbs-striptag-bar">
      <input
        v-model="stripTagDraft"
        class="bbs-input"
        type="text"
        placeholder="如 snow"
        aria-label="要清洗的标签名"
        @keydown.enter.prevent="addStripTag"
      />
      <button class="bbs-btn bbs-btn-sm" type="button" @click="addStripTag">
        <Icon name="plus" /> 添加
      </button>
    </div>
    <ul v-if="apiSettings.customStripTags.length" class="bbs-exclude-chips">
      <li v-for="tag in apiSettings.customStripTags" :key="tag" class="bbs-exclude-chip">
        <span class="bbs-exclude-chip-name">&lt;{{ tag }}&gt;</span>
        <button class="bbs-exclude-chip-x" type="button" title="移除" :aria-label="`移除标签 <${tag}>`" @click="removeStripTag(tag)">
          <Icon name="close" />
        </button>
      </li>
    </ul>
  </Collapsible>
</template>
