/**
 * position: fixed 的元素要把下沿停在视口某个高度（从屏幕顶部往下量）时，用这个值写 bottom。
 *
 * 不能写成「视口高度减去多少 px」：酒馆给 <html> 设了 transform，固定定位因此以 <html> 为准，
 * 而手机宽度下 <html> 的高度是 0，那样写的元素会整个跑到屏幕上方外面。这里的 100% 就是 <html> 的高度，两种宽度下都对。
 */
export const bottomAt = (y: number): string => `calc(100% - ${y}px)`;
