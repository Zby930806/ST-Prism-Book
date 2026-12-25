import { describe, expect, it } from 'vitest';
import { bottomAt } from './fixedAnchor';

describe('固定定位的下沿', () => {
  it('按包含块高度的百分比算，不用视口高度', () => {
    expect(bottomAt(420)).toBe('calc(100% - 420px)');
  });

  it('组件里不用视口高度推算 bottom（酒馆手机宽度下会跑到屏幕外）', () => {
    const files = import.meta.glob<string>('../**/*.vue', { query: '?raw', import: 'default', eager: true });
    expect(Object.entries(files).filter(([, source]) => /bottom:\s*`\$\{[^`]*innerHeight/.test(source)).map(([file]) => file)).toEqual([]);
  });
});
