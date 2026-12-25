// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { createSSRApp, h } from 'vue';
import { renderToString } from 'vue/server-renderer';
import Collapsible from './Collapsible.vue';

const html = (open?: boolean) => renderToString(createSSRApp({ render: () => h(Collapsible, { title: '副 API 渠道', open }, { default: () => h('p', '卡片内容') }) }));

describe('折叠卡片', () => {
  it('收着时内容不渲染，设置页切过去才不卡', async () => {
    const closed = await html(false);
    expect(closed).toContain('副 API 渠道');
    expect(closed).toContain('aria-expanded="false"');
    expect(closed).not.toContain('卡片内容');
  });
  it('默认展开的照常显示', async () => {
    expect(await html(true)).toContain('卡片内容');
  });
});
