<script setup lang="ts">
/* 获取数据：宏速查 + 公共接口文档导出，供其他插件和提示词读取棱镜宝书的记忆。 */
import Collapsible from '@/components/Collapsible.vue';
import Icon from '@/components/Icon.vue';
import IconButton from '@/components/IconButton.vue';
import InfoTip from '@/components/InfoTip.vue';
import { onTauriTavern, TT_EXPORT_HINT } from '@/api/tauriTavern';
import { toast } from '@/st/toast';
import { versionedAssetUrl } from '@/version';

const DATA_MACROS = [
  {
    token: '{{bbsInjectedHistory}}',
    title: '正常注入历史',
    desc: '与正文注入选用相同的摘要和总结，不含仍以全文发送的楼层；不受记忆注入预算影响。',
  },
  {
    token: '{{bbsHistory}}',
    title: '全部压缩历史',
    desc: '当前聊天全部有效的摘要和总结，含仍以全文发送的楼层。',
  },
  {
    token: '{{bbsVars}}',
    title: '全部变量',
    desc: '当前的自定义变量，紧凑 JSON 格式。',
  },
  {
    token: '{{bbsVar::路径}}',
    title: '单个变量',
    desc: '按路径读取变量，如 {{bbsVar::关系.爱丽丝.好感度}}。需使用酒馆新版宏引擎。',
  },
] as const;

async function copyDataMacro(token: string) {
  try {
    await navigator.clipboard.writeText(token);
    toast(`已复制 ${token}`, 'success');
  } catch {
    toast('复制失败，请手动选中宏文本复制。', 'error');
  }
}

function exportPublicApiDocument() {
  const anchor = document.createElement('a');
  // 运行时相对打包后的 dist/index.js 解析（与源文件所在目录无关），指向仓库根目录的 PUBLIC_API.md。
  anchor.href = versionedAssetUrl('../PUBLIC_API.md', import.meta.url);
  anchor.download = 'ST-Prism-Book-PUBLIC_API.md';
  anchor.click();
  if (onTauriTavern()) toast(`公共接口文档已交给 TT 酒馆保存。${TT_EXPORT_HINT}`, 'info');
  else toast('公共接口文档已导出', 'success');
}
</script>

<template>
  <Collapsible class="prism-settings-card" title="获取数据" :open="false">
    <div class="bbs-field-head">
      <span class="bbs-field-label">宏<InfoTip label="宏" text="可用于提示词、变量说明和其他支持酒馆宏的位置。" /></span>
    </div>
    <div class="bbs-data-macros">
      <div v-for="macro in DATA_MACROS" :key="macro.token" class="bbs-data-macro">
        <div class="bbs-data-macro-main">
          <div class="bbs-data-macro-head">
            <span class="bbs-data-macro-title">{{ macro.title }}<InfoTip :label="macro.title" :text="macro.desc" /></span>
            <code class="bbs-data-token">{{ macro.token }}</code>
          </div>
        </div>
        <IconButton icon="copy" class="bbs-data-copy" :label="`复制 ${macro.token}`" @click="copyDataMacro(macro.token)" />
      </div>
    </div>

    <div class="bbs-data-export">
      <span class="bbs-field-label">公共接口文档<InfoTip label="公共接口文档" text="供插件作者参考：JavaScript API、斜杠命令、宏、返回结构和示例，文件名 PUBLIC_API.md。" /></span>
      <button class="bbs-btn" type="button" @click="exportPublicApiDocument">
        <Icon name="download" />
        导出文档
      </button>
    </div>
  </Collapsible>
</template>

<style scoped>
/* 获取数据:宏速查列表 + 文档导出 */
.bbs-data-macro { display: flex; align-items: center; gap: 12px; padding: 12px 0; border-bottom: .5px solid var(--bbs-line); }
.bbs-data-macro:first-child { padding-top: 4px; }
.bbs-data-macro-main { flex: 1 1 auto; min-width: 0; }
.bbs-data-macro-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 12px; }
.bbs-data-macro-title { font-size: 14px; color: var(--bbs-ink); }
.bbs-data-token { max-width: 100%; font: 13px/1.6 var(--bbs-font-mono); color: var(--bbs-accent); overflow-wrap: anywhere; }
.bbs-data-copy { flex: 0 0 auto; }
.bbs-data-export { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding-top: 16px; }
@media (max-width: 640px) {
  .bbs-data-export { flex-direction: column; align-items: stretch; }
}
</style>
