/**
 * 题头的「景」怎么画（只管画，不碰页面；页面上的事在 PrismScene.vue）。
 *
 * 壁纸、往下的虚化、保证字看得清的薄纱、化进纸色的渐变、导航后面的磨砂，全部一次画进一张画布；
 * 之后滚动只改这张画布的透明度，不用任何实时模糊。
 */
export interface Rect { x: number; y: number; w: number; h: number }
export interface SceneJob {
  url: string;
  /** 壁纸铺开的范围，相对宝书窗口左上角 */
  wall: Rect;
  /** 酒馆壁纸的 background-size、background-position */
  size: string;
  position: string;
  w: number;
  h: number;
  dark: boolean;
  /** 纸色的三个数，如 "13,16,24" */
  paper: string;
  /** 顶部导航和右上角按钮的位置：后面垫一块磨砂 */
  pills: Rect[];
  scale: number;
}

const canvas = (w: number, h: number) => { const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h)); return c; };
const brush = (c: HTMLCanvasElement, read = false) => { const g = c.getContext('2d', read ? { willReadFrequently: true } : undefined)!; g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high'; return g; };

const walls = new Map<string, Promise<HTMLImageElement>>();
export function loadWall(url: string): Promise<HTMLImageElement> {
  const had = walls.get(url);
  if (had) return had;
  const job = (async () => { const img = new Image(); img.src = url; await img.decode(); return img; })();
  walls.set(url, job);
  job.catch(() => walls.delete(url));
  for (const k of walls.keys()) { if (walls.size <= 2) break; walls.delete(k); }
  return job;
}

/** 按 background-size、background-position 算出整张壁纸画在哪，和窗口外面的壁纸对得上 */
export function placeWall(iw: number, ih: number, box: Rect, size: string, position: string): Rect {
  const s = size.split(',')[0].trim();
  let w: number, h: number;
  if (s === 'cover' || s === 'contain') { const k = (s === 'cover' ? Math.max : Math.min)(box.w / iw, box.h / ih); w = iw * k; h = ih * k; }
  else {
    const [a = 'auto', b = 'auto'] = s.split(/\s+/), len = (v: string, whole: number) => (v === 'auto' ? NaN : v.endsWith('%') ? parseFloat(v) / 100 * whole : parseFloat(v));
    w = len(a, box.w); h = len(b, box.h);
    if (Number.isNaN(w) && Number.isNaN(h)) { w = iw; h = ih; } else if (Number.isNaN(w)) w = h * iw / ih; else if (Number.isNaN(h)) h = w * ih / iw;
  }
  const [px = '50%', py = '50%'] = position.split(',')[0].trim().split(/\s+/), at = (v: string, whole: number, own: number) => (v.endsWith('%') ? (whole - own) * parseFloat(v) / 100 : parseFloat(v) || 0);
  return { x: box.x + at(px, box.w, w), y: box.y + at(py, box.h, h), w, h };
}

/** 量出的明暗（0–1，从左到右、从上到下 COLS × ROWS 格）→ 纱要多厚 */
export const COLS = 48, ROWS = 18;
export function veilFor(light: number[], dark: boolean, narrow: boolean): { veil: number; shade: number } {
  const text = light.filter((_, i) => { const x = i % COLS / COLS, y = Math.floor(i / COLS) / ROWS; return x < (narrow ? .75 : .42) && y > .2 && y < .62; });
  const at = (list: number[], q: number) => { const s = [...list].sort((a, b) => a - b); return s[Math.floor(q * (s.length - 1))] ?? .5; };
  const clamp = (v: number, most: number) => Math.max(0, Math.min(most, v));
  // 浅底是深色字，壁纸要够亮
  if (!dark) return { veil: clamp((.6 - at(light, .2)) / (1 - at(light, .2)), .62), shade: 0 };
  // 深底是白字，壁纸要够暗；写字的左上角另加一片影子，别处尽量保住壁纸原来的亮
  const veil = clamp(1 - .68 / Math.max(.01, at(light, .88)), .45);
  return { veil, shade: clamp(1 - .4 / Math.max(.01, at(text, .95) * (1 - veil)), .74) };
}
/** 题头那一片的明暗；别处来的壁纸不许读像素时为 null */
function measure(img: CanvasImageSource, r: Rect, job: SceneJob): number[] | null {
  const h = Math.min(job.h, 330), c = canvas(COLS, ROWS), g = brush(c, true);
  try {
    g.drawImage(img, r.x * COLS / job.w, r.y * ROWS / h, r.w * COLS / job.w, r.h * ROWS / h);
    const d = g.getImageData(0, 0, COLS, ROWS).data, light: number[] = [];
    for (let i = 0; i < d.length; i += 4) light.push((d[i] * .2126 + d[i + 1] * .7152 + d[i + 2] * .0722) / 255);
    return light;
  } catch { return null; }
}

/** 缩得很小再放大就是模糊；放大前先和四邻匀一匀，看不出格子 */
function soften(img: CanvasImageSource, r: Rect, w: number, h: number): HTMLCanvasElement {
  const q = canvas(w / 4, h / 4);
  brush(q).drawImage(img, r.x / 4, r.y / 4, r.w / 4, r.h / 4);
  let small = canvas(w / 14, h / 14);
  brush(small).drawImage(q, 0, 0, small.width, small.height);
  for (let n = 0; n < 2; n++) {
    const next = canvas(small.width, small.height), g = brush(next);
    [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]].forEach(([x, y], i) => { g.globalAlpha = 1 / (i + 1); g.drawImage(small, x, y); });
    small = next;
  }
  brush(q).drawImage(small, 0, 0, q.width, q.height);
  return q;
}

interface Ground { soft: HTMLCanvasElement; light: number[] | null }
const grounds = new Map<string, Ground>();
/** 虚化的壁纸和量出的明暗：只跟壁纸和窗口大小有关，换主题时直接用，不重算 */
function groundOf(img: CanvasImageSource, r: Rect, job: SceneJob): Ground {
  const key = [job.url, job.w, job.h, ...[r.x, r.y, r.w, r.h].map(v => Math.round(v))].join('|'), had = grounds.get(key);
  if (had) return had;
  const made = { soft: soften(img, r, job.w, job.h), light: measure(img, r, job) };
  grounds.set(key, made);
  for (const k of grounds.keys()) { if (grounds.size <= 3) break; grounds.delete(k); }
  return made;
}

function pill(g: CanvasRenderingContext2D, p: Rect) {
  const k = Math.min(p.h / 2, p.w / 2, 26);
  g.beginPath();
  g.moveTo(p.x + k, p.y);
  g.arcTo(p.x + p.w, p.y, p.x + p.w, p.y + p.h, k);
  g.arcTo(p.x + p.w, p.y + p.h, p.x, p.y + p.h, k);
  g.arcTo(p.x, p.y + p.h, p.x, p.y, k);
  g.arcTo(p.x, p.y, p.x + p.w, p.y, k);
  g.closePath();
}

export function paintScene(img: HTMLImageElement, job: SceneJob): HTMLCanvasElement {
  const { w, h, dark, paper } = job, out = canvas(w * job.scale, h * job.scale), g = brush(out), r = placeWall(img.naturalWidth, img.naturalHeight, job.wall, job.size, job.position);
  g.setTransform(out.width / w, 0, 0, out.height / h, 0, 0);
  // contain、居中等铺法四周会空着：先垫一层纸色
  g.fillStyle = `rgb(${paper})`;
  g.fillRect(0, 0, w, h);
  g.drawImage(img, r.x, r.y, r.w, r.h);
  // 往下慢慢虚化
  const { soft, light } = groundOf(img, r, job), low = canvas(soft.width, soft.height), lg = brush(low);
  lg.drawImage(soft, 0, 0);
  const fade = lg.createLinearGradient(0, h * .42 / 4, 0, h * .72 / 4);
  fade.addColorStop(0, 'rgba(0,0,0,0)');
  fade.addColorStop(1, '#000');
  lg.globalCompositeOperation = 'destination-in';
  lg.fillStyle = fade;
  lg.fillRect(0, 0, low.width, low.height);
  g.drawImage(low, 0, 0, w, h);
  // 导航和右上角按钮后面的磨砂
  for (const p of job.pills) { g.save(); pill(g, p); g.clip(); g.drawImage(soft, 0, 0, w, h); g.restore(); }

  const { veil, shade } = light ? veilFor(light, dark, w < 640) : { veil: .25, shade: dark ? .4 : 0 }; // 量不了明暗就按中等处理
  if (veil) { g.fillStyle = dark ? `rgba(7,11,20,${veil})` : `rgba(255,255,255,${veil})`; g.fillRect(0, 0, w, h); }
  if (shade) {
    const [cx, cy, rx, ry, a, b] = w < 640 ? [.24, .32, 1.18, .66, .46, .64] : [.16, .38, .62, .92, .34, .58];
    g.save();
    g.translate(w * cx, h * cy);
    g.scale(w * rx, h * ry);
    const deep = g.createRadialGradient(0, 0, 0, 0, 0, 1);
    for (const [at, v] of [[0, 1], [a, 1], [b, .71], [1, 0]]) deep.addColorStop(at, `rgba(6,10,18,${shade * v})`);
    g.fillStyle = deep;
    g.fillRect(-3, -3, 6, 6);
    g.restore();
  }
  // 化进纸色
  const down = g.createLinearGradient(0, 0, 0, h);
  const stops: Array<[number, string]> = dark
    ? [[0, 'rgba(8,14,24,.36)'], [.26, 'rgba(8,14,24,.1)'], [.47, `rgba(${paper},.34)`], [.6, `rgba(${paper},.56)`], [.76, `rgba(${paper},.82)`], [.94, `rgb(${paper})`], [1, `rgb(${paper})`]]
    : [[0, 'rgba(255,255,255,.2)'], [.3, 'rgba(255,255,255,.12)'], [.5, `rgba(${paper},.36)`], [.74, `rgba(${paper},.84)`], [.94, `rgb(${paper})`], [1, `rgb(${paper})`]];
  for (const [at, c] of stops) down.addColorStop(at, c);
  g.fillStyle = down;
  g.fillRect(0, 0, w, h);
  return out;
}

const done = new Map<string, HTMLCanvasElement>();
export const sceneKey = (j: SceneJob) => [j.url, j.dark, j.paper, j.w, j.h, j.scale, j.size, j.position, ...[j.wall, ...j.pills].flatMap(r => [r.x, r.y, r.w, r.h].map(v => Math.round(v)))].join('|');
/** 画过的留着：再次打开、切回来、换回主题时直接用 */
export const paintedScene = (key: string) => done.get(key);
export function keepScene(key: string, c: HTMLCanvasElement) {
  done.delete(key);
  done.set(key, c);
  for (const k of done.keys()) { if (done.size <= 6) break; done.delete(k); }
}
