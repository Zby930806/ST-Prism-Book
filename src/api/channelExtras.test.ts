import { describe, expect, it } from 'vitest';
import {
  ChannelExtrasError, formatExcludeParams, mergeHeaderRecords, parseChannelExtras, parseExcludeParams, parseExtraBody, parseExtraHeaders,
} from './channelExtras';

describe('parseExtraHeaders', () => {
  it('空文本与空对象都视为不附加', () => {
    expect(parseExtraHeaders()).toBeNull();
    expect(parseExtraHeaders('   ')).toBeNull();
    expect(parseExtraHeaders('{}')).toBeNull();
  });

  it('解析成字符串头,数字/布尔转成字符串', () => {
    expect(parseExtraHeaders('x-opencode-client: cli\nx-opencode-session: abc\nx-retry: 3')).toEqual({
      'x-opencode-client': 'cli',
      'x-opencode-session': 'abc',
      'x-retry': '3',
    });
    expect(parseExtraHeaders('x-flag: true')).toEqual({ 'x-flag': 'true' });
  });

  it('同名不分大小写归并,后写的覆盖先写的', () => {
    expect(parseExtraHeaders('X-Test: a\nx-test: b')).toEqual({ 'x-test': 'b' });
  });

  it('null 值当空串', () => {
    expect(parseExtraHeaders('x-empty:')).toEqual({ 'x-empty': '' });
  });

  it('拒绝非法头名', () => {
    expect(() => parseExtraHeaders('中文头: v')).toThrow(ChannelExtrasError);
    expect(() => parseExtraHeaders('bad name: v')).toThrow(ChannelExtrasError);
    expect(() => parseExtraHeaders('bad:name: v')).toThrow(ChannelExtrasError);
  });

  it('拒绝换行值', () => {
    expect(() => parseExtraHeaders('x-test: "a\\nb"')).toThrow(ChannelExtrasError);
  });

  it('拒绝对象/数组值', () => {
    expect(() => parseExtraHeaders('x-test:\n  a: 1')).toThrow(ChannelExtrasError);
    expect(() => parseExtraHeaders('x-test:\n  - a')).toThrow(ChannelExtrasError);
  });

  it('顶层不是对象时报错', () => {
    expect(() => parseExtraHeaders('- a')).toThrow(ChannelExtrasError);
    expect(() => parseExtraHeaders('just text')).toThrow(ChannelExtrasError);
  });

  it('YAML 语法错误带上字段名', () => {
    try {
      parseExtraHeaders('x-test: [unclosed');
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ChannelExtrasError);
      expect((error as ChannelExtrasError).field).toBe('extraHeaders');
      expect((error as ChannelExtrasError).message).toContain('YAML');
    }
  });
});

describe('parseExtraBody', () => {
  it('空文本不附加', () => {
    expect(parseExtraBody('')).toBeNull();
    expect(parseExtraBody('  ')).toBeNull();
  });

  it('数字、布尔、嵌套对象与数组原样透传', () => {
    expect(parseExtraBody('top_k: 20\nrepetition_penalty: 1.1')).toEqual({ top_k: 20, repetition_penalty: 1.1 });
    expect(parseExtraBody('extra:\n  a: 1\n  b: [2, 3]')).toEqual({ extra: { a: 1, b: [2, 3] } });
  });

  it('顶层必须是对象', () => {
    expect(() => parseExtraBody('- 1')).toThrow(ChannelExtrasError);
    expect(() => parseExtraBody('text')).toThrow(ChannelExtrasError);
  });
});

describe('parseChannelExtras', () => {
  it('一次返回两项', () => {
    expect(parseChannelExtras({ extraHeaders: 'x-a: 1', extraBody: 'top_k: 5' })).toEqual({
      headers: { 'x-a': '1' },
      body: { top_k: 5 },
    });
  });

  it('字段为空时对应项为 null', () => {
    expect(parseChannelExtras({})).toEqual({ headers: null, body: null });
  });
});

describe('mergeHeaderRecords', () => {
  it('保留默认头,追加自定义头', () => {
    expect(mergeHeaderRecords({ Authorization: 'Bearer a' }, { 'x-test': '1' })).toEqual({
      Authorization: 'Bearer a',
      'x-test': '1',
    });
  });

  it('同名不分大小写时替换默认值,不留两个键', () => {
    expect(mergeHeaderRecords({ Authorization: 'Bearer a' }, { authorization: 'Bearer b' })).toEqual({
      authorization: 'Bearer b',
    });
  });

  it('extra 为 null 时原样返回', () => {
    expect(mergeHeaderRecords({ Authorization: 'Bearer a' }, null)).toEqual({ Authorization: 'Bearer a' });
  });
});

describe('排除主体参数', () => {
  it('序列化成 YAML 数组', () => {
    expect(formatExcludeParams(['frequency_penalty', 'presence_penalty'])).toBe('- frequency_penalty\n- presence_penalty');
    expect(formatExcludeParams([])).toBe('');
  });

  it('解析 YAML 数组', () => {
    expect(parseExcludeParams('- frequency_penalty\n- presence_penalty')).toEqual(['frequency_penalty', 'presence_penalty']);
  });

  it('兼容旧版逗号分隔', () => {
    expect(parseExcludeParams('temperature, max_tokens')).toEqual(['temperature', 'max_tokens']);
  });

  it('去空、去重、去首尾空格', () => {
    expect(parseExcludeParams('- temperature\n- temperature\n-  max_tokens  ')).toEqual(['temperature', 'max_tokens']);
    expect(parseExcludeParams('')).toEqual([]);
  });

  it('数组里出现对象时报错', () => {
    expect(() => parseExcludeParams('- a: 1')).toThrow(ChannelExtrasError);
  });
});
