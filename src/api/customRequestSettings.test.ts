import { afterEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import type { STContext } from '@/st/context';

// 自定义请求头、请求体在四处 API 设置里的保存和载入，以及别的插件改写共用渠道时本插件独有的字段不丢。
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

type Rec = Record<string, any>;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));
const SHARED_EVENT = 'st-baibai-api-channels:changed';

/** 每个用例用一份新的模块实例。build 拿到默认设置后返回本机的 extension_settings。 */
async function setup(build: (defaults: Rec) => Rec) {
  vi.resetModules();
  const context = await import('@/st/context');
  const settings = await import('./settings');
  const ext = build(clone(settings.apiSettings));
  const ctx = { chat: [], chatMetadata: {}, extensionSettings: ext, saveSettingsDebounced: vi.fn(), getCurrentChatId: () => '' } as unknown as STContext;
  vi.spyOn(context, 'getContext').mockReturnValue(ctx);
  const listeners = new Map<string, () => void>();
  const dispatched: string[] = [];
  vi.stubGlobal('window', {
    addEventListener: (name: string, fn: () => void) => { listeners.set(name, fn); },
    dispatchEvent: (event: { type: string }) => { dispatched.push(event.type); return true; },
  });
  settings.hydrateSettings();
  /** 别的插件保存了共用渠道并发出通知。 */
  const otherPluginSaved = (channels: Rec[]) => {
    const previous = ext.baibai_api_channels as Rec | undefined;
    ext.baibai_api_channels = { schemaVersion: 1, revision: (previous?.revision ?? 0) + 1, channels };
    listeners.get(SHARED_EVENT)?.();
  };
  return { ext, ctx, settings, dispatched, otherPluginSaved };
}

/** 一个渠道在别的插件眼里的样子：没有本插件独有的字段。 */
const plain = (id: string, over: Rec = {}): Rec => ({
  id, name: '渠道' + id, url: `https://${id}.example/v1`, key: 'k-' + id, model: 'model-' + id, temperature: 1, maxTokens: 65535,
  timeoutSec: 180, stream: false, excludeParams: [], reasoningEffort: '', ...over,
});
const HEADERS = 'X-Title: MyApp';
const BODY = 'enable_thinking: false';
const own = (id: string, over: Rec = {}): Rec => ({ ...plain(id), prefill: true, customHeaders: HEADERS, customBody: BODY, ...over });
const withMain = (channels: Rec[], shared?: Rec) => (defaults: Rec): Rec => {
  const main = clone(defaults);
  main.wiPatternsSeeded = true;
  main.channels = clone(channels);
  return shared ? { baibai_book: main, baibai_api_channels: shared } : { baibai_book: main };
};

describe('副 API 渠道', () => {
  it('新建的渠道两项都是空的', async () => {
    const { settings } = await setup(d => ({ baibai_book: d }));
    expect(settings.newChannel()).toMatchObject({ customHeaders: '', customBody: '' });
  });

  it('旧存档里没有这两项的按空处理；存了的去掉首尾空白后保留；类型不对的按空处理', async () => {
    const { settings } = await setup(withMain([
      plain('old'),
      plain('kept', { customHeaders: '\n X-Title: MyApp \n', customBody: '  {"top_p": 0.9}  ' }),
      plain('odd', { customHeaders: { 'X-Title': 'MyApp' }, customBody: 5 }),
    ]));
    expect(settings.apiSettings.channels.map(c => [c.id, c.customHeaders, c.customBody])).toEqual([
      ['old', '', ''], ['kept', 'X-Title: MyApp', '{"top_p": 0.9}'], ['odd', '', ''],
    ]);
  });

  it('填写后写进共用渠道和本插件自己的那一份', async () => {
    const { settings, ext, dispatched } = await setup(withMain([plain('a')]));
    Object.assign(settings.apiSettings.channels[0], { customHeaders: HEADERS, customBody: BODY });
    await nextTick();
    expect(ext.baibai_api_channels.channels[0]).toMatchObject({ id: 'a', customHeaders: HEADERS, customBody: BODY });
    expect(ext.baibai_book.channels[0]).toMatchObject({ id: 'a', customHeaders: HEADERS, customBody: BODY });
    expect(dispatched).toContain(SHARED_EVENT);
  });
});

describe('别的插件改写共用渠道（它不认识本插件独有的字段，保存时会丢掉这些键）', () => {
  it('页面载入时：共用渠道里缺的字段沿用本插件自己那一份里的，其余按共用渠道的', async () => {
    const shared = { schemaVersion: 1, revision: 7, channels: [plain('a', { model: '别处改过的模型' }), plain('new')] };
    const { settings, ext } = await setup(withMain([own('a'), own('gone')], shared));
    expect(settings.apiSettings.channels).toHaveLength(2);
    expect(settings.apiSettings.channels[0]).toMatchObject({ id: 'a', model: '别处改过的模型', prefill: true, customHeaders: HEADERS, customBody: BODY });
    // 别的插件新加的渠道：按默认
    expect(settings.apiSettings.channels[1]).toMatchObject({ id: 'new', prefill: false, customHeaders: '', customBody: '' });
    // 载入时不改写共用渠道
    expect(ext.baibai_api_channels).toBe(shared);
  });

  it('使用中收到通知：同一个渠道的这几项保留，改名、改模型照常跟上，被删掉的渠道照常去掉', async () => {
    const { settings, ext, otherPluginSaved } = await setup(withMain([own('a'), own('b'), plain('c')]));
    await nextTick();
    const saved = [plain('a', { name: '改了名', model: '改了模型' }), plain('c', { key: '改了密钥' }), plain('d')];
    otherPluginSaved(saved);
    await nextTick();
    expect(settings.apiSettings.channels.map(c => c.id)).toEqual(['a', 'c', 'd']);
    expect(settings.apiSettings.channels[0]).toMatchObject({ name: '改了名', model: '改了模型', prefill: true, customHeaders: HEADERS, customBody: BODY });
    expect(settings.apiSettings.channels[1]).toMatchObject({ key: '改了密钥', prefill: false, customHeaders: '', customBody: '' });
    expect(settings.apiSettings.channels[2]).toMatchObject({ id: 'd', prefill: false, customHeaders: '', customBody: '' });
    // 不回写共用渠道（免得两个插件来回改）；本插件自己那一份记着保留下来的值，下次载入还能补回来
    expect(ext.baibai_api_channels.channels).toBe(saved);
    expect(ext.baibai_book.channels[0]).toMatchObject({ id: 'a', name: '改了名', prefill: true, customHeaders: HEADERS, customBody: BODY });
  });

  it('别的插件保存后内容没有实际变化：不重新套用', async () => {
    const { settings, otherPluginSaved } = await setup(withMain([own('a')]));
    await nextTick();
    const before = settings.apiSettings.channels;
    otherPluginSaved([plain('a')]);
    await nextTick();
    expect(settings.apiSettings.channels).toBe(before);
    expect(settings.apiSettings.channels[0]).toMatchObject({ prefill: true, customHeaders: HEADERS, customBody: BODY });
  });

  it('共用渠道里带着这些键（本插件在别处保存的，包括清空了的）：按共用渠道里的来', async () => {
    const { settings, otherPluginSaved } = await setup(withMain([own('a'), own('b')]));
    await nextTick();
    otherPluginSaved([own('a', { prefill: false, customHeaders: '', customBody: '' }), own('b', { customHeaders: 'X-New: 1' })]);
    await nextTick();
    expect(settings.apiSettings.channels[0]).toMatchObject({ prefill: false, customHeaders: '', customBody: '' });
    expect(settings.apiSettings.channels[1]).toMatchObject({ prefill: true, customHeaders: 'X-New: 1', customBody: BODY });
  });

  it('只缺其中一个键时只补那一个', async () => {
    const { settings, otherPluginSaved } = await setup(withMain([own('a')]));
    await nextTick();
    otherPluginSaved([plain('a', { customBody: '', model: 'x' })]);
    await nextTick();
    expect(settings.apiSettings.channels[0]).toMatchObject({ prefill: true, customHeaders: HEADERS, customBody: '' });
  });

  it('之后在本插件里改渠道：共用渠道里重新带上这几项', async () => {
    const { settings, ext, otherPluginSaved } = await setup(withMain([own('a')]));
    await nextTick();
    otherPluginSaved([plain('a', { model: '别处改的' })]);
    await nextTick();
    settings.apiSettings.channels[0].temperature = 0.5;
    await nextTick();
    expect(ext.baibai_api_channels.channels[0]).toMatchObject({ id: 'a', model: '别处改的', temperature: 0.5, prefill: true, customHeaders: HEADERS, customBody: BODY });
  });
});

describe('札记、规划、世界书的专用 API', () => {
  const stored = (over: Rec = {}) => ({ url: 'https://own.example/v1', key: 'k', model: 'm', temperature: 0.5, maxTokens: 9000, timeoutSec: 120, stream: true, ...over });

  it('札记：旧设置没有这两项时为空；填了的保留并随保存写回；类型不对的按空处理', async () => {
    const { ext } = await setup(d => ({ baibai_book: d, prism_book_notes_settings: { version: 1, defaultMaxTokens: 8000, channel: stored() } }));
    const notes = await import('@/notes/settings');
    notes.hydrateNotesSettings();
    expect(notes.notesSettings.channel).toMatchObject({ customHeaders: '', customBody: '' });

    ext.prism_book_notes_settings = { version: 1, defaultMaxTokens: 8000, channel: stored({ customHeaders: ' X-Title: MyApp\n', customBody: 7 }) };
    notes.hydrateNotesSettings();
    expect(notes.notesSettings.channel).toMatchObject({ customHeaders: 'X-Title: MyApp', customBody: '' });

    notes.notesSettings.channel.customBody = '  top_p: 0.9  ';
    notes.saveNotesSettings();
    expect(ext.prism_book_notes_settings.channel).toMatchObject({ customHeaders: 'X-Title: MyApp', customBody: 'top_p: 0.9' });
    notes.hydrateNotesSettings();
    expect(notes.notesSettings.channel).toMatchObject({ customHeaders: 'X-Title: MyApp', customBody: 'top_p: 0.9' });
  });

  it('规划：专用 API 保存和载入这两项；用札记的 API 时发请求带的是札记那一份', async () => {
    const { ext } = await setup(d => ({
      baibai_book: d,
      prism_book_notes_settings: { version: 1, defaultMaxTokens: 8000, channel: stored({ customHeaders: 'X-From: notes', customBody: 'a: 1' }) },
      prism_book_outline_settings: { version: 1, defaultMaxTokens: 8000, apiMode: 'notes', channel: stored() },
    }));
    const notes = await import('@/notes/settings');
    const outline = await import('@/outline/settings');
    notes.hydrateNotesSettings();
    outline.hydrateOutlineSettings();
    expect(outline.outlineSettings.channel).toMatchObject({ customHeaders: '', customBody: '' });
    expect(outline.resolveOutlineChannel()).toMatchObject({ customHeaders: 'X-From: notes', customBody: 'a: 1' });

    outline.outlineSettings.apiMode = 'independent';
    Object.assign(outline.outlineSettings.channel, { customHeaders: ' X-From: outline ', customBody: '{"b": 2}\n' });
    outline.saveOutlineSettings();
    expect(ext.prism_book_outline_settings.channel).toMatchObject({ customHeaders: 'X-From: outline', customBody: '{"b": 2}' });
    outline.hydrateOutlineSettings();
    expect(outline.resolveOutlineChannel()).toMatchObject({ customHeaders: 'X-From: outline', customBody: '{"b": 2}' });
  });

  it('世界书：专用 API 保存和载入这两项；用札记的 API 时发请求带的是札记那一份', async () => {
    const { ext } = await setup(d => ({
      baibai_book: d,
      prism_book_notes_settings: { version: 1, defaultMaxTokens: 8000, channel: stored({ customHeaders: 'X-From: notes', customBody: 'a: 1' }) },
    }));
    const notes = await import('@/notes/settings');
    const worldbook = await import('@/worldbook/settings');
    notes.hydrateNotesSettings();
    worldbook.hydrateWorldbookSettings();
    expect(worldbook.worldbookSettings.channel).toMatchObject({ customHeaders: '', customBody: '' });
    expect(worldbook.resolveWorldbookChannel()).toMatchObject({ customHeaders: 'X-From: notes', customBody: 'a: 1' });
    expect(worldbook.normalizeWorldbookSettings({ apiMode: 'independent', channel: { customHeaders: 3, customBody: null } }).channel).toMatchObject({ customHeaders: '', customBody: '' });

    worldbook.updateWorldbookSettings(s => { s.apiMode = 'independent'; Object.assign(s.channel, stored({ customHeaders: 'X-From: worldbook\n', customBody: ' c: 3' })); });
    expect(ext.prism_book_worldbook_settings.channel).toMatchObject({ customHeaders: 'X-From: worldbook', customBody: 'c: 3' });
    worldbook.hydrateWorldbookSettings();
    expect(worldbook.resolveWorldbookChannel()).toMatchObject({ customHeaders: 'X-From: worldbook', customBody: 'c: 3' });
  });
});
