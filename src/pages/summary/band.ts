/**
 * 题头里那条光带的形状和上色（不碰页面；页面上的事在 LightBand.vue）。
 *
 * 和「楼层光谱」同一份数据（spectrum.ts）：楼层从新到旧沿一条中线排开，越近越长、越宽，七色分得越开；
 * 合并成总结后收窄，二次总结收成一线白光。
 */
import type { FloorState, Spectrum, SpectrumRun } from './spectrum';

type Rgb = [number, number, number];
type Xy = [number, number];

const hex = (v: string): Rgb => [1, 3, 5].map(i => parseInt(v.slice(i, i + 2), 16)) as Rgb;
const HUES = ['#ff86a4', '#ffad74', '#ffde82', '#9fe69c', '#62d9ca', '#64acf8', '#b18df6'].map(hex);
const WHITE: Rgb = [255, 255, 255];
const clamp = (v: number, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, v));
const mix = (a: Rgb, b: Rgb, t: number): Rgb => [0, 1, 2].map(i => a[i] + (b[i] - a[i]) * t) as Rgb;
const smooth = (a: number, b: number, v: number) => { const t = clamp((v - a) / (b - a)); return t * t * (3 - 2 * t); };
function hue(t: number): Rgb {
  const v = clamp(t, 0, .9999) * (HUES.length - 1);
  return mix(HUES[Math.floor(v)], HUES[Math.floor(v) + 1], v % 1);
}

/** 每种状态：一层占多长、这种状态至少占多大一截、光带多宽 */
const LONG: Record<FloorState, number> = { raw: 3.4, waiting: 3.4, leaf: 2.1, pending: 2.1, omit: 1, l1: 1.1, l2: .72 };
const LEAST: Record<FloorState, number> = { raw: .16, waiting: .04, leaf: .16, pending: .04, omit: .03, l1: .16, l2: .14 };
const WIDE: Record<FloorState, number> = { raw: 1, waiting: 1, leaf: .78, pending: .5, omit: .3, l1: .34, l2: .07 };

export interface BandPoint {
  /** 在整条上的位置，0 是最新的一头 */
  u: number;
  x: number;
  y: number;
  /** 法线、切线 */
  nx: number;
  ny: number;
  tx: number;
  ty: number;
  /** 半宽 */
  half: number;
  /** 绕自己翻转的角度 */
  turn: number;
  /** 有多白：0 是分开的七色，1 是白光 */
  pale: number;
}
export interface BandSpan extends SpectrumRun { u0: number; u1: number }
export interface BandLabel { state: FloorState; count: number; x: number; side: 'start' | 'mid' }
export interface Band { points: BandPoint[]; spans: BandSpan[]; labels: BandLabel[] }

const STEPS = 340;
/** 镜头略斜着看：翻转处两条边会交错，不会缩成一个点 */
const TILT = .62;
/** 相邻两处文字至少隔开多少 */
const LABEL_GAP = 96;

/** 中线：从窗口右缘照进来，往左走远。纵坐标是像素，只在自己的一条里起伏，不碰上面的字 */
function centerLine(w: number, narrow: boolean): Xy[] {
  const knots: Xy[] = narrow
    ? [[w * 1.14, -10], [w, 8], [w * .83, 24], [w * .65, 31], [w * .47, 25], [w * .3, 18], [w * .12, 23], [-w * .04, 18], [-w * .2, 10]]
    : [[w * 1.06, -30], [w, -4], [w * .905, 25], [w * .79, 47], [w * .67, 54], [w * .54, 45], [w * .4, 36], [w * .2, 50], [w * .03, 46], [-w * .1, 38]];
  const fine: Xy[] = [];
  for (let i = 0; i < knots.length - 1; i++) {
    const p0 = knots[Math.max(0, i - 1)], p1 = knots[i], p2 = knots[i + 1], p3 = knots[Math.min(knots.length - 1, i + 2)];
    for (let k = 0; k < 160; k++) {
      const t = k / 160, t2 = t * t, t3 = t2 * t;
      fine.push([0, 1].map(d => .5 * (2 * p1[d] + (p2[d] - p0[d]) * t + (2 * p0[d] - 5 * p1[d] + 4 * p2[d] - p3[d]) * t2 + (3 * p1[d] - p0[d] - 3 * p2[d] + p3[d]) * t3)) as Xy);
    }
  }
  // 按走过的长度等分
  const far = [0];
  for (let i = 1; i < fine.length; i++) far.push(far[i - 1] + Math.hypot(fine[i][0] - fine[i - 1][0], fine[i][1] - fine[i - 1][1]));
  const line: Xy[] = [];
  for (let n = 0, i = 1; n <= STEPS; n++) {
    const s = n / STEPS * far[far.length - 1];
    while (i < far.length - 1 && far[i] < s) i++;
    const f = (s - far[i - 1]) / (far[i] - far[i - 1] || 1);
    line.push([fine[i - 1][0] + (fine[i][0] - fine[i - 1][0]) * f, fine[i - 1][1] + (fine[i][1] - fine[i - 1][1]) * f]);
  }
  return line;
}

/** 每一段占哪一截。长度跟着层数走，但聊到几千楼时近处也得看得见：层数压一压再分，每种状态至少占一截 */
export function bandSpans(spectrum: Spectrum): BandSpan[] {
  const START = .05; // 最前面一小截在窗口外
  const runs = [...spectrum.runs].reverse(), many = new Map<FloorState, number>(), share = new Map<FloorState, number>();
  for (const r of runs) many.set(r.state, (many.get(r.state) ?? 0) + r.count);
  const total = (m: Map<FloorState, number>) => [...m.values()].reduce((a, b) => a + b, 0) || 1;
  for (const [state, n] of many) share.set(state, LONG[state] * n ** .72);
  const all = total(share);
  for (const [state, v] of share) share.set(state, Math.max(v / all, LEAST[state]));
  const sum = total(share);
  let at = 0;
  return runs.map(r => {
    const from = at;
    at += share.get(r.state)! / sum * r.count / many.get(r.state)!;
    return { ...r, u0: START + from * (1 - START), u1: START + at * (1 - START) };
  });
}

/** 前后匀一匀 */
const blur = (list: number[], r: number) => list.map((_, i) => {
  let sum = 0, weight = 0;
  for (let k = -r; k <= r; k++) { const e = Math.exp(-(k * k) / (r * r * .4)); sum += list[clamp(i + k, 0, list.length - 1)] * e; weight += e; }
  return sum / weight;
});

/** w：题头宽；pad：正文左右留白，字和它对齐 */
export function layoutBand(spectrum: Spectrum, w: number, narrow: boolean, pad: number): Band {
  const spans = bandSpans(spectrum), line = centerLine(w, narrow), us = line.map((_, i) => i / STEPS);
  const stateAt = (u: number): FloorState => spans.find(s => u <= s.u1)?.state ?? spans[spans.length - 1]?.state ?? 'l2';
  // 宽度和朝向各匀一遍，边缘才顺
  const width = blur(blur(us.map(u => WIDE[stateAt(u)]), 12), 8);
  const heading = us.map((_, i) => { const a = line[Math.max(0, i - 2)], b = line[Math.min(STEPS, i + 2)]; return Math.atan2(b[1] - a[1], b[0] - a[0]); });
  const angle = blur(heading.map(v => (Math.abs(v - heading[0]) > Math.PI ? v - Math.sign(v - heading[0]) * 2 * Math.PI : v)), 8);
  const full = narrow ? 21 : 32;
  const points = us.map((u, i): BandPoint => {
    const tx = Math.cos(angle[i]), ty = Math.sin(angle[i]);
    // 翻两次面；靠近窗口右缘（离人近）的一头再宽一点
    const turn = Math.PI * (narrow ? smooth(.2, .56, u) + smooth(.56, .92, u) : smooth(.2, .54, u) + smooth(.54, .9, u));
    return { u, x: line[i][0], y: line[i][1], tx, ty, nx: ty, ny: -tx, half: width[i] * full / 2 * (1 + .25 * (1 - smooth(0, .42, u))), turn, pale: 1 - smooth(.07, .3, width[i]) };
  });

  // 字标在各自那一段的正下方；从右往左排，挨得太近时往左让。正常等待的楼层发的就是原文，算进「原文」
  const groups = new Map<FloorState, { count: number; from: number; to: number }>();
  for (const s of spans) {
    const key = s.state === 'waiting' ? 'raw' : s.state, g = groups.get(key);
    if (g) { g.count += s.count; g.to = s.u1; } else groups.set(key, { count: s.count, from: s.u0, to: s.u1 });
  }
  const list = [...groups], xs = list.map(([, g]) => points[Math.round((g.from + g.to) / 2 * STEPS)].x);
  xs.forEach((x, i) => { xs[i] = Math.min(x, i ? xs[i - 1] - LABEL_GAP : w - Math.max(pad, 60)); });
  for (let i = xs.length - 1, least = pad + 40; i >= 0; i--, least += LABEL_GAP) xs[i] = Math.max(xs[i], least);
  const labels = list.map(([state, g], i): BandLabel => (xs[i] <= pad + 41 ? { state, count: g.count, x: pad, side: 'start' } : { state, count: g.count, x: xs[i], side: 'mid' }));
  return { points, spans, labels };
}

/** 横向第 s 处（-1–1）在页面上的位置 */
function offset(p: BandPoint, s: number): Xy {
  const across = Math.cos(p.turn) * p.half * s, along = Math.sin(p.turn) * p.half * s * TILT;
  return [p.x + p.nx * across + p.tx * along, p.y + p.ny * across + p.ty * along];
}

/** 一段光带的轮廓（SVG 路径），给鼠标停留用；太细的按 minHalf 放宽 */
export function outline(points: BandPoint[], minHalf = 0): string {
  const flat = points.map(p => ({ ...p, half: Math.max(p.half, minHalf), turn: 0 }));
  const side = (s: number) => flat.map(p => offset(p, s).map(v => v.toFixed(1)).join(','));
  return `M${side(1).join('L')}L${side(-1).reverse().join('L')}Z`;
}

/* ============ 画 ============ */

const LIGHT = { x: -.18, y: -.4, z: .9 }; // 光从左上前方来
/** 光丝疏密，-1–1 */
const silk = (s: number, u: number) => Math.sin(s * 11 + u * 4 + .6) * .4 + Math.sin(s * 23 - u * 7 + 2.1) * .34 + Math.sin(s * 41 + u * 3) * .26;

/**
 * g 已按比例缩放。fine 为 false 时只画粗略的一层，给光晕用；mute 是往白里兑多少（0–1）。
 * 每根光丝从头到尾是一整条，颜色沿着走向渐变；按光的叠加来算（lighter），所以没有接缝，七色在翻转处叠到一起就成了白光。
 */
function paint(g: CanvasRenderingContext2D, points: BandPoint[], fine: boolean, mute: number) {
  const wide = Math.max(...points.map(p => p.half)) * 2, count = fine ? Math.round(clamp(wide, 16, 40)) : 8, step = fine ? 7 : 14;
  const keys = points.filter((_, i) => i % step === 0 || i === points.length - 1);
  // 一根光丝的渐变：沿它自己的横坐标取点（整条从右往左走，横坐标一路变小）
  const gradient = (s: number, at: (p: BandPoint) => [Rgb, number]) => {
    const xs = keys.map(p => offset(p, s)[0]), x0 = xs[0], x1 = xs[xs.length - 1], line = g.createLinearGradient(x0, 0, x1, 0);
    let last = 0;
    keys.forEach((p, i) => {
      const [c, alpha] = at(p);
      last = Math.max(last, clamp((xs[i] - x0) / (x1 - x0 || 1)));
      line.addColorStop(last, `rgba(${c.map(v => Math.round(clamp(v, 0, 255))).join(',')},${clamp(alpha).toFixed(3)})`);
    });
    return line;
  };
  const trace = (s: number, back = false) => (back ? [...points].reverse() : points).forEach((p, i) => { const at = offset(p, s); if (i || back) g.lineTo(...at); else g.moveTo(...at); });

  g.globalCompositeOperation = 'lighter';
  for (let k = 0; k < count; k++) {
    const s0 = -1 + 2 * k / count, s1 = -1 + 2 * (k + 1) / count, s = (s0 + s1) / 2, edge = fine ? smooth(1, .7, Math.abs(s)) : 1, base = mix(hue((s + 1) / 2), WHITE, mute);
    g.fillStyle = gradient(s, p => {
      const n = p.nx * LIGHT.x + p.ny * LIGHT.y, bend = p.turn + s * .8, front = Math.cos(p.turn) >= 0, thread = fine ? silk(s, p.u) : 0;
      const lit = Math.abs(-Math.sin(bend) * n + Math.cos(bend) * LIGHT.z) / Math.hypot(n, LIGHT.z); // 1 是正对着光
      const shade = .5 + .5 * ((front ? .86 : .78) + lit * .2);
      const color = mix(base.map(v => v * shade) as Rgb, WHITE, clamp((front ? .7 : .45) * lit ** 14 + thread * .16));
      return [mix(color, WHITE, p.pale), (.7 + .26 * lit ** 6 + thread * .18 + p.pale * .4) * (.1 + .9 * edge)];
    });
    g.beginPath();
    trace(s0);
    trace(s1, true);
    g.closePath();
    g.fill();
  }
  // 两根亮一点的光丝
  if (fine) for (const [s, w, alpha] of [[-.5, .6, .22], [.2, .7, .34]]) {
    g.strokeStyle = gradient(s, p => [WHITE, alpha * (.35 + .65 * Math.abs(Math.cos(p.turn + s)))]);
    g.lineWidth = w;
    g.beginPath();
    trace(s);
    g.stroke();
  }
  g.globalCompositeOperation = 'source-over';
}

export interface BandCanvas {
  /** 画布的大小（像素），top 是中线纵坐标 0 离画布顶边多远 */
  w: number;
  h: number;
  top: number;
  scale: number;
  dark: boolean;
  /** 这条光带的内容，用来判断要不要重画 */
  id: string;
}
const canvas = (w: number, h: number) => { const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h)); return c; };
const done = new Map<string, HTMLCanvasElement>();
const keyOf = (o: BandCanvas) => [o.w, o.h, o.scale, o.dark, o.id].join('|');
/** 这一张画过没有：没画过的要花一点时间，可以挪到后面的帧里画 */
export const bandPainted = (o: BandCanvas) => done.has(keyOf(o));

/** 整条光带连光晕画成一张图；同样的内容留着不重画。光晕是先画得很小、匀一匀再放大，等于模糊，不用滤镜 */
export function paintedBand(band: Band, o: BandCanvas): HTMLCanvasElement {
  const key = keyOf(o), had = done.get(key);
  if (had) return had;
  const out = canvas(o.w * o.scale, o.h * o.scale), g = out.getContext('2d')!, mute = o.dark ? .26 : .1;

  const k = 1 / 9;
  let small = canvas(o.w * k, o.h * k), sg = small.getContext('2d')!;
  sg.setTransform(k, 0, 0, k, 0, o.top * k);
  paint(sg, band.points, false, mute);
  // 浅底上发亮看不出来，光晕压暗一点，当成影子
  if (!o.dark) { sg.setTransform(1, 0, 0, 1, 0, 0); sg.globalCompositeOperation = 'source-atop'; sg.fillStyle = 'rgba(0,0,0,.2)'; sg.fillRect(0, 0, small.width, small.height); }
  for (let n = 0; n < 3; n++) {
    const next = canvas(small.width, small.height);
    sg = next.getContext('2d')!;
    [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]].forEach(([x, y], i) => { sg.globalAlpha = 1 / (i + 1); sg.drawImage(small, x, y); });
    small = next;
  }
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = 'high';
  g.globalAlpha = o.dark ? .13 : .16;
  g.drawImage(small, 0, o.dark ? 0 : 4 * o.scale, out.width, out.height);

  const top = canvas(out.width, out.height), tg = top.getContext('2d')!;
  tg.setTransform(o.scale, 0, 0, o.scale, 0, o.top * o.scale);
  paint(tg, band.points, true, mute);
  g.globalAlpha = o.dark ? .62 : .7;
  g.drawImage(top, 0, 0);

  done.set(key, out);
  for (const old of done.keys()) { if (done.size <= 6) break; done.delete(old); }
  return out;
}
