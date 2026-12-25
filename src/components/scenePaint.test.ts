import { describe, expect, it } from 'vitest';
import { COLS, placeWall, ROWS, sceneKey, veilFor, type SceneJob } from './scenePaint';

const box = { x: -100, y: -40, w: 1000, h: 800 };

describe('题头里的壁纸和窗口外面的对得上', () => {
  it('cover：铺满后居中，多出来的裁掉', () => {
    expect(placeWall(2000, 1000, box, 'cover', '50% 50%')).toEqual({ x: -100 - 300, y: -40, w: 1600, h: 800 });
  });
  it('contain：整张放进去，四周可能空着', () => {
    expect(placeWall(2000, 1000, box, 'contain', '50% 50%')).toEqual({ x: -100, y: -40 + 150, w: 1000, h: 500 });
  });
  it('百分比和像素的大小、按边对齐', () => {
    expect(placeWall(2000, 1000, box, '100% 100%', '0% 0%')).toEqual({ x: -100, y: -40, w: 1000, h: 800 });
    expect(placeWall(2000, 1000, box, '500px auto', '100% 0%')).toEqual({ x: 400, y: -40, w: 500, h: 250 });
    expect(placeWall(200, 100, box, 'auto', '10px 20px')).toEqual({ x: -90, y: -20, w: 200, h: 100 });
  });
});

describe('纱要多厚', () => {
  const flat = (v: number) => Array.from({ length: COLS * ROWS }, () => v);
  it('浅底：壁纸够亮就不加纱，越暗加得越多，有上限', () => {
    expect(veilFor(flat(.9), false, false).veil).toBe(0);
    const [mid, dark, black] = [.5, .3, 0].map(v => veilFor(flat(v), false, false).veil);
    expect(mid).toBeGreaterThan(0);
    expect(dark).toBeGreaterThan(mid);
    expect(black).toBeLessThanOrEqual(.62);
  });
  it('深底：壁纸够暗就不加，越亮加得越多，有上限', () => {
    expect(veilFor(flat(.2), true, false)).toEqual({ veil: 0, shade: 0 });
    const [mid, bright] = [.5, 1].map(v => veilFor(flat(v), true, false));
    expect(mid.shade).toBeGreaterThan(0);
    expect(bright.shade).toBeGreaterThan(mid.shade);
    expect(bright.veil).toBeLessThanOrEqual(.45);
    expect(bright.shade).toBeLessThanOrEqual(.74);
  });
  it('深底：只有写字的那一片亮时，加深的是那一片，不压整张', () => {
    const light = flat(.2).map((v, i) => (i % COLS < COLS * .42 ? .95 : v));
    expect(veilFor(light, true, false).shade).toBeGreaterThan(veilFor(flat(.2), true, false).shade);
  });
});

describe('画过的景留着复用', () => {
  const job: SceneJob = { url: 'a.webp', wall: box, size: 'cover', position: '50% 50%', w: 1060, h: 400, dark: true, paper: '13,16,24', pills: [{ x: 10, y: 10, w: 300, h: 44 }], scale: 1 };
  it('内容相同就是同一张，换主题、换壁纸、导航挪了位置都要重画', () => {
    expect(sceneKey({ ...job })).toBe(sceneKey(job));
    for (const other of [{ dark: false }, { url: 'b.webp' }, { paper: '247,246,242' }, { w: 900 }, { pills: [{ x: 60, y: 10, w: 300, h: 44 }] }]) expect(sceneKey({ ...job, ...other })).not.toBe(sceneKey(job));
  });
  it('窗口挪动不到半个像素不重画', () => {
    expect(sceneKey({ ...job, wall: { ...box, x: box.x + .2 } })).toBe(sceneKey(job));
  });
});
