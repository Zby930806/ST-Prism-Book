import { describe, expect, it } from 'vitest';
import { contrast, stPalette, type Rgb, type Rgba } from './stTheme';

const parse = (v: string): Rgba => {
  if (v[0] === '#') return [...[1, 3, 5].map(i => parseInt(v.slice(i, i + 2), 16)), 1] as Rgba;
  const n = v.match(/[\d.]+/g)!.map(Number);
  return [n[0], n[1], n[2], n[3] ?? 1];
};
const over = (c: Rgba, below: Rgb): Rgb => [0, 1, 2].map(i => c[i] * c[3] + below[i] * (1 - c[3])) as Rgb;

// 几种常见的酒馆配色，加上容易出错的搭配：半透明的底、对比不够的强调色、正文和底色明暗相同
const themes: [string, Rgba, Rgba, Rgba][] = [
  ['酒馆默认', [23, 23, 23, 1], [220, 220, 210, 1], [225, 138, 36, 1]],
  ['深色半透明底', [0, 0, 0, .5], [220, 220, 210, .85], [111, 133, 253, 1]],
  ['暗紫', [30, 24, 48, .9], [214, 206, 230, 1], [120, 70, 190, 1]],
  ['浅色奶茶', [246, 238, 227, 1], [70, 55, 45, 1], [214, 160, 120, 1]],
  ['浅色半透明', [255, 255, 255, .6], [40, 48, 60, 1], [240, 190, 200, 1]],
  ['纯白配亮黄', [255, 255, 255, 1], [30, 30, 30, 1], [255, 235, 59, 1]],
  ['纯黑配深蓝', [0, 0, 0, 1], [200, 200, 200, 1], [20, 30, 90, 1]],
  ['中灰底灰字', [128, 128, 128, 1], [150, 150, 150, 1], [140, 120, 130, 1]],
  ['深底深字', [20, 22, 28, 1], [60, 60, 70, 1], [90, 60, 60, 1]],
];

describe('跟随 ST：任何配色都看得清字', () => {
  it.each(themes)('%s', (_name, paper, ink, accent) => {
    const { vars } = stPalette({ paper, ink, accent }), ground = vars.paper.split(',').map(Number) as Rgb, face = over(parse(vars.surface), ground);
    const read = (name: string, on: Rgb) => contrast(over(parse(vars[name]), on), on);
    expect(read('ink', ground)).toBeGreaterThanOrEqual(6.9);
    for (const on of [ground, face]) {
      const tint = over(parse(vars.tint), on), soft = over(parse(vars['accent-soft']), on);
      for (const name of ['ink', 'ink-soft', 'ink-muted', 'accent']) expect(read(name, on), `${name} 在底色上`).toBeGreaterThanOrEqual(4.5);
      for (const name of ['ink', 'ink-soft', 'ink-muted']) expect(read(name, tint), `${name} 在按钮底上`).toBeGreaterThanOrEqual(4.5);
      expect(read('accent', soft), '强调色在浅强调底上').toBeGreaterThanOrEqual(4.5);
    }
    const fill = over(parse(vars.fill), ground);
    expect(contrast(over(parse(vars['accent-ink']), fill), fill), '实心按钮上的字').toBeGreaterThanOrEqual(4.5);
    expect(contrast(fill, ground), '实心按钮和底色分得开').toBeGreaterThanOrEqual(1.5);
  });
  it('深浅看的是叠平后的底色', () => {
    expect(stPalette({ paper: [23, 23, 23, 1], ink: [220, 220, 210, 1], accent: [225, 138, 36, 1] }).dark).toBe(true);
    expect(stPalette({ paper: [255, 255, 255, .6], ink: [40, 48, 60, 1], accent: [225, 138, 36, 1] }).dark).toBe(false);
  });
  it('原来就看得清的颜色照用，不改', () => {
    const { vars } = stPalette({ paper: [23, 23, 23, 1], ink: [220, 220, 210, 1], accent: [225, 138, 36, 1] });
    expect(vars.paper).toBe('23,23,23');
    expect(vars.ink).toBe('rgb(220,220,210)');
    expect(vars.fill).toBe('rgb(225,138,36)');
  });
});
