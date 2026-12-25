import { describe, expect, it } from 'vitest';
import { bandSpans, layoutBand, outline } from './band';
import { FLOOR_STATES, type FloorState, type Spectrum } from './spectrum';

/** 从旧到新的几段 → 光谱 */
function spectrum(...runs: [FloorState, number][]): Spectrum {
  const counts = Object.fromEntries(FLOOR_STATES.map(s => [s, 0])) as Record<FloorState, number>;
  let at = 0;
  const list = runs.map(([state, count]) => { const run = { state, start: at, count, firstFloor: at, lastFloor: at + count - 1 }; counts[state] += count; at += count; return run; });
  return { runs: list, counts, total: at };
}
const long = (n: number) => spectrum(['l2', n], ['l1', 60], ['leaf', 12], ['raw', 8]);

describe('题头的光带：各段占多长', () => {
  it('从最新的一头排起，首尾相接，排满整条', () => {
    const spans = bandSpans(long(200));
    expect(spans.map(s => s.state)).toEqual(['raw', 'leaf', 'l1', 'l2']);
    spans.forEach((s, i) => { if (i) expect(s.u0).toBeCloseTo(spans[i - 1].u1, 6); });
    expect(spans[0].u0).toBeCloseTo(.05, 6);
    expect(spans[spans.length - 1].u1).toBeCloseTo(1, 6);
  });
  it('聊到几千楼，近处的原文和逐楼摘要仍看得见', () => {
    for (const n of [0, 300, 3000, 20000]) for (const s of bandSpans(long(n)).filter(s => s.state === 'raw' || s.state === 'leaf')) expect(s.u1 - s.u0).toBeGreaterThan(.08);
  });
  it('同一种状态分成几段时，按层数分它那一份', () => {
    const [raw, a, gap, b] = bandSpans(spectrum(['leaf', 30], ['omit', 1], ['leaf', 10], ['raw', 5]));
    expect([raw.state, a.state, gap.state, b.state]).toEqual(['raw', 'leaf', 'omit', 'leaf']);
    expect((b.u1 - b.u0) / (a.u1 - a.u0)).toBeCloseTo(3, 5);
  });
});

describe('题头的光带：形状和字', () => {
  const pad = 72, cases: [string, number, boolean, number][] = [['电脑', 1060, false, pad], ['平板', 760, false, 36], ['手机', 390, true, 22]];
  it.each(cases)('%s：中线从右到左一路往前，不折回', (_name, w, narrow, p) => {
    const { points } = layoutBand(long(500), w, narrow, p);
    points.forEach((q, i) => { if (i) expect(q.x).toBeLessThan(points[i - 1].x); });
    expect(points[0].x).toBeGreaterThan(w);
    expect(points[points.length - 1].x).toBeLessThan(0);
  });
  it('原文最宽、有颜色；总结收窄；二次总结是一线白光', () => {
    const { points, spans } = layoutBand(long(500), 1060, false, pad), mid = (state: FloorState) => { const s = spans.find(x => x.state === state)!; return points[Math.round((s.u0 + s.u1) / 2 * (points.length - 1))]; };
    expect(mid('raw').half).toBeGreaterThan(mid('l1').half);
    expect(mid('l1').half).toBeGreaterThan(mid('l2').half);
    expect(mid('raw').pale).toBe(0);
    expect(mid('l2').pale).toBeGreaterThan(.6);
  });
  it.each(cases.slice(0, 2))('%s：字标之间留得开，不出两边', (_name, w, narrow, p) => {
    const { labels } = layoutBand(spectrum(['l2', 900], ['l1', 40], ['omit', 1], ['leaf', 9], ['pending', 3], ['raw', 6], ['waiting', 2]), w, narrow, p);
    expect(labels.map(l => l.state)).toEqual(['raw', 'pending', 'leaf', 'omit', 'l1', 'l2']);
    // 正常等待的楼层发的就是原文，算进「原文」
    expect(labels[0].count).toBe(8);
    labels.forEach((l, i) => { if (i) expect(labels[i - 1].x - l.x).toBeGreaterThanOrEqual(l.side === 'start' ? 50 : 95.9); expect(l.x).toBeGreaterThanOrEqual(p); expect(l.x).toBeLessThanOrEqual(w - p); });
  });
  it('每段有一圈轮廓给鼠标停留用，太细的放宽', () => {
    const { points, spans } = layoutBand(long(500), 1060, false, pad), s = spans[spans.length - 1], part = points.filter(q => q.u >= s.u0 && q.u <= s.u1);
    const heights = (d: string) => { const ys = [...d.matchAll(/,(-?[\d.]+)/g)].map(m => Number(m[1])); return Math.max(...ys) - Math.min(...ys); };
    expect(outline(part)).toMatch(/^M[\d.,L-]+Z$/);
    expect(heights(outline(part, 9))).toBeGreaterThan(heights(outline(part)));
  });
});
