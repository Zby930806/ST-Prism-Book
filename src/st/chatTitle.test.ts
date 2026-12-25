import { describe, expect, it } from 'vitest';
import { chatTitle, type STContext } from './context';

const ctx = (over: Partial<STContext>) => ({ chat: [], chatMetadata: {}, ...over }) as unknown as STContext;

describe('当前聊天叫什么（摘要页的题目）', () => {
  it('单人聊天用角色名', () => {
    expect(chatTitle(ctx({ name2: ' 雾港来信 ' }))).toBe('雾港来信');
  });
  it('群聊用群名，不用最后说话的那个人', () => {
    const groups = [{ id: '12', name: '旧街茶会' }, { id: '13', name: '别的群' }];
    expect(chatTitle(ctx({ name2: '洛伊', groupId: '12', groups }))).toBe('旧街茶会');
    expect(chatTitle(ctx({ name2: '洛伊', groupId: 12 as unknown as string, groups }))).toBe('旧街茶会');
    expect(chatTitle(ctx({ name2: '洛伊', groupId: '99', groups }))).toBe('群聊');
  });
  it('没有选中角色、没有打开聊天时为空', () => {
    expect(chatTitle(ctx({ name2: 'SillyTavern System' }))).toBe('');
    expect(chatTitle(ctx({}))).toBe('');
    expect(chatTitle(null)).toBe('');
  });
});
