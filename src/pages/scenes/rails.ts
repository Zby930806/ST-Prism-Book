/** 地点树左侧最多画几条引导线，免得极深的层级把窄屏挤没 */
export const RAIL_MAX = 4;

/**
 * 每一行左侧的引导线要不要用强调色。
 * 从下往上看：同一层的线，只要下面还有通往当前地点的行就一路连着，中间隔着别的地点也不断开。
 */
export function sceneRails(rows: readonly { depth: number; onCurrentPath: boolean }[]): boolean[][] {
  const live: boolean[] = [], out: boolean[][] = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const { depth, onCurrentPath } = rows[i];
    live.length = Math.min(live.length, depth);
    if (onCurrentPath) for (let d = 0; d < depth; d++) live[d] = true;
    out[i] = Array.from({ length: Math.min(depth, RAIL_MAX) }, (_, d) => live[d] === true);
  }
  return out;
}
