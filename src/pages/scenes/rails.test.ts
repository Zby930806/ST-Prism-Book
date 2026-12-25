import { describe, expect, it } from 'vitest';
import { RAIL_MAX, sceneRails } from './rails';

const rows = (list: [depth: number, onCurrentPath?: boolean][]) => list.map(([depth, on = false]) => ({ depth, onCurrentPath: on }));

describe('地点树的引导线', () => {
  it('通往当前地点的线一路连着，中间隔着别的地点也不断开', () => {
    // 雾港 › 旧街 › 书店（当前），旧街下面先排着客房；后面的钟塔不在路上
    expect(sceneRails(rows([[0, true], [1, true], [2], [2, true], [1], [2]]))).toEqual([[], [true], [true, true], [true, true], [false], [false, false]]);
  });
  it('当前地点在后一个分支里：前面的兄弟只在共同的那一层亮', () => {
    expect(sceneRails(rows([[0, true], [1], [2], [1, true]]))).toEqual([[], [true], [true, false], [true]]);
  });
  it('没有当前地点时全是普通线', () => {
    expect(sceneRails(rows([[0], [1], [2]]))).toEqual([[], [false], [false, false]]);
    expect(sceneRails([])).toEqual([]);
  });
  it(`层级再深也只画 ${RAIL_MAX} 条`, () => {
    const deep = sceneRails(rows([0, 1, 2, 3, 4, 5, 6].map(d => [d, true] as [number, boolean])));
    expect(deep.map(r => r.length)).toEqual([0, 1, 2, 3, 4, 4, 4]);
    expect(deep[6]).toEqual([true, true, true, true]);
  });
});
