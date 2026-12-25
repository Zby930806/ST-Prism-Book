/**
 * 摘要条目的标签与时间文字：列表卡片（SummaryNode、平铺列表）、编辑弹窗、多选操作条共用。
 */
import { derivedMeta } from '@/memory/store';
import { relativeTimeLabel, weekdayLabel } from '@/memory/timeRel';
import { compactTimeLabel, formatRange, splitTimeLabel } from '@/memory/timeTag';
import type { SummaryRow } from './ctx';

/** 层级标签：摘要 / 总结Ln / 旧总结 */
export function levelLabel(level: number, imported = false): string {
  if (imported) return '旧总结';
  if (level === 0) return '摘要';
  return `总结L${level}`;
}

/** 楼层范围标签：单楼 #5，跨楼 #0 - #10 */
export function floorLabel(r: SummaryRow): string {
  if (r.floorLo < 0) return '—';
  return r.floorLo === r.floorHi ? `#${r.floorLo}` : `#${r.floorLo} - #${r.floorHi}`;
}

/** 行的展示时间：新数据用 timeStart/timeEnd 合成并压缩；旧数据回退到已固化的 timeLabel（也压缩一次） */
export function rowTime(r: Pick<SummaryRow, 'timeStart' | 'timeEnd' | 'timeLabel'>): string {
  if (r.timeStart || r.timeEnd) return formatRange(r.timeStart, r.timeEnd);
  return r.timeLabel ? compactTimeLabel(r.timeLabel) : '';
}

/** 行的相对时间前缀（如「昨天·周三」）：仅叶子（单楼摘要）显示；总结跨多楼、相对时间无意义，返回空串 */
export function rowRelative(r: SummaryRow): string {
  if (r.kind !== 'leaf') return '';
  const event = r.timeEnd || r.timeStart || (r.timeLabel ? splitTimeLabel(r.timeLabel).end : '') || '';
  // 周几并入相对前缀（标准公历带年份才有）；与注入端口径一致
  return [relativeTimeLabel(event, derivedMeta.latestStoryTime), weekdayLabel(event)].filter(Boolean).join('·');
}

/** 标准公历：1998/3/13、1998-3-13 11:20、1998年3月13日11:20 */
const STANDARD = /^(\d{1,4})[/年-](\d{1,2})[/月-](\d{1,2})日?(?:\s*(\d{1,2}[:：]\d{2}))?$/;
const CLOCK = /^\d{1,2}:\d{2}$/;

/**
 * 条目左栏分两行写时间：哪一天、几点。
 * 同一天的写成「1998年3月13日」「11:20–12:40」；跨天的摘要第二行带上止于哪天，跨天的总结只写起止两天（几点没有意义）。
 * 不是标准公历的（自定历法、只有「傍晚」这类）不拆，整段照原样放在第二行。
 */
export function whenLabel(r: Pick<SummaryRow, 'kind' | 'timeStart' | 'timeEnd' | 'timeLabel'>): { day: string; clock: string } {
  const pair = r.timeStart || r.timeEnd ? { start: r.timeStart || r.timeEnd, end: r.timeEnd || r.timeStart } : splitTimeLabel(r.timeLabel);
  const start = pair.start?.trim() ?? '', end = pair.end?.trim() ?? '';
  const a = STANDARD.exec(start);
  if (!a) return { day: '', clock: rowTime(r) };
  const day = `${a[1]}年${a[2]}月${a[3]}日`;
  // 旧数据里压缩过的标签，止的一头可能只剩几点
  const b = STANDARD.exec(end), endClock = b ? b[4] : CLOCK.test(end) ? end : undefined;
  if (!b && endClock === undefined && end) return { day: '', clock: rowTime(r) };
  const sameDay = !b || (a[1] === b[1] && a[2] === b[2] && a[3] === b[3]);
  if (sameDay) return { day, clock: [...new Set([a[4], endClock])].filter(Boolean).join('–') };
  const until = `${a[1] === b[1] ? '' : b[1] + '年'}${a[1] === b[1] && a[2] === b[2] ? '' : b[2] + '月'}${b[3]}日`;
  if (r.kind === 'comp') return { day: `${day}–${until}`, clock: '' };
  return { day, clock: [a[4], `${b[2]}月${b[3]}日${b[4] ? ' ' + b[4] : ''}`].filter(Boolean).join('–') };
}

/** 题头里的「故事走到」：标准公历省去年份，写成「3月13日 13:10」；别的写法照原样 */
export function storyNowLabel(time: string | undefined): string {
  const text = (time ?? '').trim(), m = STANDARD.exec(text);
  return m ? `${m[2]}月${m[3]}日${m[4] ? ' ' + m[4] : ''}` : text;
}
