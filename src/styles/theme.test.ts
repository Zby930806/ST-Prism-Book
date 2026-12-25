// @vitest-environment node
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { contrast, type Rgb, type Rgba } from '@/state/stTheme';
import { THEMES } from '@/state/ui';

/*
 * 配色和流畅度的底线：
 *   四套固定主题里，字落在纸、成组的面、浅底按钮、提示条上都看得清（跟随 ST 的见 state/stTheme.test.ts）；
 *   样式里没有逐帧重算的效果（毛玻璃、模糊、遮罩），滚动和切页才不掉帧。
 */
const css = readFileSync(new URL('./theme.css', import.meta.url), 'utf8');
const block = (selector: string) => { const at = css.indexOf(`${selector} {`); expect(at, `theme.css 里没有 ${selector}`).toBeGreaterThan(-1); return css.slice(at, css.indexOf('\n}', at)); };
const tokens = (text: string) => Object.fromEntries([...text.matchAll(/--bbs-([a-z0-9-]+):\s*([^;]+);/g)].map(m => [m[1], m[2].trim()]));
const light = tokens(css.slice(css.indexOf('/* —— 浅底'), css.indexOf('/* —— 深底')));
const dark = tokens(block(".bbs-root[data-tone='dark']"));

const parse = (v: string): Rgba => {
  if (v[0] === '#') return [...[1, 3, 5].map(i => parseInt(v.slice(i, i + 2), 16)), 1] as Rgba;
  const n = v.match(/[\d.]+/g)!.map(Number);
  return [n[0], n[1], n[2], n[3] ?? 1];
};
const over = (c: Rgba, below: Rgb): Rgb => [0, 1, 2].map(i => c[i] * c[3] + below[i] * (1 - c[3])) as Rgb;

const fixed = THEMES.filter(t => t.tone !== 'host');

describe('固定主题的文字对比度', () => {
  it('除了跟随 ST，其余四套都在', () => {
    expect(fixed.map(t => t.value)).toEqual(['day', 'night', 'pastel', 'green']);
  });
  it.each(fixed)('$label', ({ value: id, tone }) => {
    const all: Record<string, string> = { ...light, ...(tone === 'dark' ? dark : {}), ...tokens(block(`.bbs-root[data-theme='${id}']`)) };
    const color = (name: string): Rgba => { const v = all[name], alias = /^var\(--bbs-([a-z0-9-]+)\)$/.exec(v); return alias ? color(alias[1]) : parse(v); };
    const paper = all.paper.split(',').map(Number) as Rgb, on = (name: string, below: Rgb) => over(color(name), below), read = (name: string, ground: Rgb) => contrast(on(name, ground), ground);
    const faces: [string, Rgb][] = [['纸', paper], ['成组的面', on('surface', paper)]];
    for (const [where, face] of faces) {
      const expectClear = (names: string[], ground: Rgb, what: string) => { for (const name of names) expect(read(name, ground), `${name} 在${where}${what}`).toBeGreaterThanOrEqual(4.5); };
      expectClear(['ink', 'ink-soft', 'ink-muted', 'accent', 'warning', 'danger'], face, '上');
      expectClear(['ink', 'ink-soft', 'ink-muted', 'accent', 'danger'], on('tint', face), '的浅底按钮上');
      expectClear(['ink'], on('tint-2', face), '的按下、选中底上');
      expectClear(['ink', 'accent'], on('accent-soft', face), '的浅强调底上');
      expectClear(['ink-soft', 'warning'], on('warning-soft', face), '的提醒底上');
      expectClear(['ink-soft', 'danger'], on('danger-soft', face), '的危险底上');
    }
    expect(read('ink-soft', on('surface-2', paper)), '普通提示条').toBeGreaterThanOrEqual(4.5);
    const fill = on('fill', paper);
    expect(contrast(on('accent-ink', fill), fill), '主按钮上的字').toBeGreaterThanOrEqual(4.5);
  });
});

describe('流畅度：样式里不放逐帧重算的效果', () => {
  const bare = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '');
  const sources = [
    ...Object.entries(import.meta.glob<string>('../**/*.vue', { query: '?raw', import: 'default', eager: true }))
      .map(([file, source]) => ({ file, css: bare([...source.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map(m => m[1]).join('\n')) })),
    ...['./base.css', './theme.css', '../pages/settings/settings.css', '../components/floor/editForm.css'].map(file => ({ file, css: bare(readFileSync(new URL(file, import.meta.url), 'utf8')) })),
  ];
  it('没有毛玻璃、模糊、遮罩', () => {
    expect(sources.length).toBeGreaterThan(60);
    expect(sources.filter(s => /backdrop-filter|filter:(?!\s*(?:var\(--bbs-orb-shadow\)|none))|[;{]\s*(?:-webkit-)?mask(?:-image)?\s*:/.test(s.css)).map(s => s.file)).toEqual([]);
  });
  it('单独成层的只有滚动区、题头的景和顶部的渐隐', () => {
    expect(sources.filter(s => /will-change/.test(s.css)).map(s => s.file).sort()).toEqual(['../App.vue', '../components/PrismScene.vue', './base.css']);
  });
  it('颜色都取自主题，组件里不写死', () => {
    // 题头的景和光带是画面，不算界面配色；开关和滑块的圆点是白的，投影是黑的，深浅主题里都一样
    const own = sources.filter(s => !/theme\.css$|PrismScene\.vue$|LightBand\.vue$/.test(s.file)).flatMap(s => (s.css.match(/#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)/g) ?? []).filter(c => !/^#fff$|^rgba\(0,0,0,\.\d+\)$|var\(--bbs-paper\)/.test(c)).map(c => `${s.file} ${c}`));
    expect(own).toEqual([]);
  });
});
