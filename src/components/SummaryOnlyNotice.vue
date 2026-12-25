<script setup lang="ts">
import { apiSettings } from '@/api/settings';
</script>

<template>
  <p v-if="apiSettings.summaryOnlyMode" class="bbs-callout is-warning" role="status">已开启「仅注入剧情摘要」，本页内容只记录，不发给正文模型。</p>
</template>
