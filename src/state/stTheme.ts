/**
 * 「跟随 ST」主题的配色。
 *
 * 酒馆主题的颜色可以是任意写法、可以半透明，直接拿来用会看不清字。这里把它们读出来，叠平透明度、补足对比度，
 * 写成 --prism-st-* 放在页面的 :root 上（自定义属性能穿进 shadow root），theme.css 的 st 主题取用；
 * 宝书窗口、楼层面板、札记卡片各在自己的 shadow root 里，用的是同一份。
 */
import { ref } from 'vue';

export type Rgb = [number, number, number];
export type Rgba = [number, number, number, number];

export interface StColors {
  /** 界面底色（SmartThemeBlurTintColor） */
  paper: Rgba;
  /** 正文（SmartThemeBodyColor） */
  ink: Rgba;
  /** 引用，当强调色用（SmartThemeQuoteColor） */
  accent: Rgba;
}
export interface StPalette {
  dark: boolean;
  /** 不带前缀的名字 → 值 */
  vars: Record<string, string>;
}

const WHITE: Rgb = [255, 255, 255], BLACK: Rgb = [0, 0, 0];
const mix = (a: Rgb, b: Rgb, t: number): Rgb => [0, 1, 2].map(i => a[i] + (b[i] - a[i]) * t) as Rgb;
const over = (c: Rgba, below: Rgb): Rgb => mix(below, [c[0], c[1], c[2]], c[3]);
export function luminance(c: Rgb): number {
  const [r, g, b] = c.map(v => { const x = v / 255; return x <= .03928 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4; });
  return .2126 * r + .7152 * g + .0722 * b;
}
export function contrast(a: Rgb, b: Rgb): number {
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + .05) / (Math.min(x, y) + .05);
}
const triple = (c: Rgb) => c.map(v => Math.round(v)).join(',');
const rgb = (c: Rgb) => `rgb(${triple(c)})`;
const rgba = (c: Rgb, a: number) => `rgba(${triple(c)},${a})`;

export function stPalette(colors: StColors): StPalette {
  // 半透明的底色叠在黑或白上：正文偏亮就当深色主题
  let paper = over(colors.paper, luminance(over(colors.ink, [128, 128, 128])) > .25 ? BLACK : WHITE);
  // 正文和底色的明暗反了（少见的搭配）：以底色为准，下面把正文调到看得清
  const dark = contrast(WHITE, paper) > contrast(BLACK, paper), clearest = dark ? WHITE : BLACK;
  /** 一点点往某个颜色靠，够了就停，尽量留住原来的颜色 */
  const nudge = (c: Rgb, to: Rgb, enough: (now: Rgb) => boolean): Rgb => {
    for (let t = 0; t < 1; t += .05) { const now = mix(c, to, t); if (enough(now)) return now; }
    return to;
  };
  // 不深不浅的底上黑字白字都看不清：往它偏的那头推
  paper = nudge(paper, dark ? BLACK : WHITE, now => contrast(clearest, now) >= 10);
  // 纯白的底上看不出成组的面，纸色略收一点
  if (!dark && luminance(paper) > .94) paper = mix(paper, BLACK, .03);
  const ink = nudge(over(colors.ink, paper), clearest, now => contrast(now, paper) >= 7);
  const surface = dark ? mix(paper, ink, .055) : mix(paper, WHITE, .75), tint = dark ? .1 : .065;
  // 字会落在纸、成组的面、和它们上面的浅底按钮上，都要看得清
  const grounds = [paper, surface].flatMap(c => [c, mix(c, ink, tint)]);
  const readable = (c: Rgb, least: number, on = grounds) => nudge(c, clearest, now => on.every(g => contrast(now, g) >= least));
  const accent = over(colors.accent, paper), fill = contrast(accent, paper) < 1.6 ? nudge(accent, clearest, now => contrast(now, paper) >= 3) : accent;
  return {
    dark,
    vars: {
      paper: triple(paper),
      surface: rgb(surface),
      'surface-2': rgb(mix(paper, ink, dark ? .11 : .07)),
      ink: rgb(ink),
      'ink-soft': rgb(readable(mix(ink, paper, .2), 5.5)),
      'ink-muted': rgb(readable(mix(ink, paper, .38), 4.6)),
      accent: rgb(readable(accent, 4.6, [...grounds, mix(paper, fill, .15), mix(surface, fill, .15)])),
      'accent-soft': rgba(fill, .15),
      fill: rgb(fill),
      'accent-ink': contrast(BLACK, fill) >= contrast(WHITE, fill) ? rgb(mix(fill, BLACK, .86)) : '#FFFFFF',
      line: rgba(ink, .12),
      'line-strong': rgba(ink, .28),
      tint: rgba(ink, tint),
      'tint-2': rgba(ink, dark ? .17 : .115),
      track: rgba(ink, dark ? .26 : .19),
      dock: rgba(dark ? mix(paper, ink, .09) : mix(paper, WHITE, .85), .97),
    },
  };
}

/* ============ 读酒馆、写回页面 ============ */

const STYLE_ID = 'prism-book-st-theme';
/** 酒馆当前主题是深底还是浅底 */
export const stDark = ref(false);
/** 换算出的颜色每变一次加一：画在画布上的部分据此重画 */
export const stRevision = ref(0);

let pen: CanvasRenderingContext2D | null = null;
/** 任意写法的颜色 → RGBA；读不出来时返回 null */
function parse(value: string): Rgba | null {
  if (!value) return null;
  pen ??= document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  if (!pen) return null;
  // 写不进去的值会被忽略：先后换两种底色，结果跟着变就说明没写进去
  const read = (before: string) => { pen!.fillStyle = before; pen!.fillStyle = value; return String(pen!.fillStyle); };
  if (read('#010203') !== read('#040506')) return null;
  pen.canvas.width = pen.canvas.height = 1;
  pen.fillStyle = value;
  pen.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = pen.getImageData(0, 0, 1, 1).data;
  return [r, g, b, a / 255];
}

function refresh(): void {
  const css = getComputedStyle(document.documentElement), read = (name: string) => parse(css.getPropertyValue(name).trim());
  const paper = read('--SmartThemeBlurTintColor'), ink = read('--SmartThemeBodyColor'), accent = read('--SmartThemeQuoteColor');
  if (!paper || !ink || !accent) return;
  const { dark, vars } = stPalette({ paper, ink, accent });
  stDark.value = dark;
  let el = document.getElementById(STYLE_ID);
  if (!el) { el = document.createElement('style'); el.id = STYLE_ID; document.head.append(el); }
  const text = `:root{${Object.entries(vars).map(([k, v]) => `--prism-st-${k}:${v}`).join(';')}}`;
  if (el.textContent !== text) { el.textContent = text; stRevision.value++; }
}

let watcher: MutationObserver | null = null, soon = 0;
const again = () => { cancelAnimationFrame(soon); soon = requestAnimationFrame(refresh); };
const systemDark = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null;
/** 主题自带的 CSS 放在这个元素里 */
function watchCustomCss(): void {
  const custom = document.getElementById('custom-style');
  if (custom) watcher?.observe(custom, { childList: true, characterData: true, subtree: true });
}

/**
 * 选了「跟随 ST」时读一次，之后酒馆的配色变了就重读；换成别的主题就停下。
 * 配色有三个来源：写在 <html> 的 style 上，写在主题自带的 CSS 里，或者主题按系统的深浅色切换。
 */
export function followStTheme(on: boolean): void {
  if (typeof document === 'undefined') return;
  watcher?.disconnect();
  watcher = null;
  systemDark?.removeEventListener('change', again);
  if (!on) return;
  refresh();
  watcher = new MutationObserver(records => { if (records.some(r => r.target === document.head)) watchCustomCss(); again(); });
  watcher.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class'] });
  watcher.observe(document.head, { childList: true });
  watchCustomCss();
  systemDark?.addEventListener('change', again);
}
