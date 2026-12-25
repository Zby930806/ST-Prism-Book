import { describe, expect, it } from 'vitest';
import { storyNowLabel, whenLabel } from './labels';

const leaf = (timeStart?: string, timeEnd?: string, timeLabel?: string) => ({ kind: 'leaf' as const, timeStart, timeEnd, timeLabel });
const comp = (timeStart?: string, timeEnd?: string) => ({ kind: 'comp' as const, timeStart, timeEnd });

describe('条目左栏的时间', () => {
  it('同一天：哪一天一行，几点一行', () => {
    expect(whenLabel(leaf('1998/3/13 11:20', '1998/3/13 12:40'))).toEqual({ day: '1998年3月13日', clock: '11:20–12:40' });
    expect(whenLabel(leaf('1998/3/13 11:20', '1998/3/13 11:20'))).toEqual({ day: '1998年3月13日', clock: '11:20' });
  });
  it('只有日子、没有几点', () => {
    expect(whenLabel(leaf('1998/3/13'))).toEqual({ day: '1998年3月13日', clock: '' });
  });
  it('认得 - 和「年月日」的写法', () => {
    expect(whenLabel(leaf('1998-03-13 11:20')).day).toBe('1998年03月13日');
    expect(whenLabel(leaf('2031年5月8日16:20'))).toEqual({ day: '2031年5月8日', clock: '16:20' });
  });
  it('跨天的摘要带上止于哪天，跨天的总结只写起止两天', () => {
    expect(whenLabel(leaf('1998/3/13 23:10', '1998/3/14 1:05'))).toEqual({ day: '1998年3月13日', clock: '23:10–3月14日 1:05' });
    expect(whenLabel(comp('1998/3/13 23:10', '1998/3/20 1:05'))).toEqual({ day: '1998年3月13日–20日', clock: '' });
    expect(whenLabel(comp('1998/3/13', '1999/1/2'))).toEqual({ day: '1998年3月13日–1999年1月2日', clock: '' });
  });
  it('不是标准公历的不拆，整段照原样放在第二行', () => {
    expect(whenLabel(leaf('大历三年 春', '大历三年 春'))).toMatchObject({ day: '' });
    expect(whenLabel(leaf('大历三年 春', '大历三年 春')).clock).toContain('大历三年 春');
    expect(whenLabel(leaf(undefined, undefined, undefined))).toEqual({ day: '', clock: '' });
  });
});

describe('题头里的「故事走到」', () => {
  it('标准公历省去年份，别的写法照原样', () => {
    expect(storyNowLabel('1998/3/13 13:10')).toBe('3月13日 13:10');
    expect(storyNowLabel('2031年5月8日16:20')).toBe('5月8日 16:20');
    expect(storyNowLabel('1998/3/13')).toBe('3月13日');
    expect(storyNowLabel(' 大历三年 春 ')).toBe('大历三年 春');
    expect(storyNowLabel(undefined)).toBe('');
  });
});
