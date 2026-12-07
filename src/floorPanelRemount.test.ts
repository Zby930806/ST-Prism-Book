import { afterEach, describe, expect, it, vi } from 'vitest';
import type { STContext } from '@/st/context';

vi.mock('@/components/FloorPanel.vue', () => ({ default: { name: 'FloorPanelStub', render: () => null } }));
vi.mock('@/st/shadowStyles', () => ({ attachSharedStyles: vi.fn(), ensureSharedSheet: vi.fn(async () => undefined), SHADOW_HOST_CLASS: 'bbs-shadow-host' }));
const apps = vi.hoisted(() => [] as { floor: number; mounted: boolean }[]);
vi.mock('vue', async importOriginal => {
  const vue = await importOriginal<typeof import('vue')>();
  return {
    ...vue,
    createApp: (_component: unknown, props: { floor: number }) => {
      const app = { floor: props.floor, mounted: false };
      apps.push(app);
      return { mount: () => { app.mounted = true; }, unmount: () => { app.mounted = false; } };
    },
  };
});

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); apps.length = 0; });

/** 只实现 floorPanel.ts 用到的那点 DOM：按类名和属性找节点、插到正文后面、撤下、判断是否还在页面上。 */
class FakeEl {
  parent: FakeEl | null = null;
  children: FakeEl[] = [];
  className = '';
  shadowRoot: { addEventListener: () => void; appendChild: (child: unknown) => unknown } | null = null;
  private readonly attrs = new Map<string, string>();
  constructor(private readonly root: () => FakeEl) {}
  getAttribute(name: string) { return this.attrs.get(name) ?? null; }
  setAttribute(name: string, value: string) { this.attrs.set(name, String(value)); }
  removeAttribute(name: string) { this.attrs.delete(name); }
  get isConnected(): boolean {
    let node: FakeEl = this;
    while (node.parent) node = node.parent;
    return node === this.root();
  }
  appendChild(child: FakeEl) {
    child.remove();
    child.parent = this;
    this.children.push(child);
    return child;
  }
  remove() {
    if (!this.parent) return;
    this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = null;
  }
  insertAdjacentElement(where: 'beforebegin' | 'afterend', el: FakeEl) {
    const parent = this.parent!;
    el.remove();
    el.parent = parent;
    parent.children.splice(parent.children.indexOf(this) + (where === 'afterend' ? 1 : 0), 0, el);
    return el;
  }
  attachShadow() {
    this.shadowRoot = { addEventListener: () => undefined, appendChild: child => child };
    return this.shadowRoot;
  }
  matches(selector: string): boolean {
    const m = /^\.([\w-]+)(?:\[([\w-]+)(?:="([^"]*)")?\])?$/.exec(selector);
    if (!m) throw new Error(`假 DOM 不认识的选择器：${selector}`);
    if (!this.className.split(/\s+/).includes(m[1])) return false;
    if (!m[2]) return true;
    const value = this.getAttribute(m[2]);
    return m[3] === undefined ? value !== null : value === m[3];
  }
  querySelectorAll(selector: string): FakeEl[] {
    const out: FakeEl[] = [];
    const walk = (el: FakeEl) => el.children.forEach(child => { if (child.matches(selector)) out.push(child); walk(child); });
    walk(this);
    return out;
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
}

async function setup() {
  vi.resetModules();
  vi.useFakeTimers();
  const context = await import('@/st/context');
  const settings = await import('@/api/settings');
  const handlers = new Map<string, (...args: unknown[]) => void>();
  const ctx = {
    chat: [
      { name: '玩家', is_user: true, is_system: false, mes: '你好' },
      { name: '角色', is_user: false, is_system: false, mes: '她点了点头。' },
      { name: '玩家', is_user: true, is_system: false, mes: '然后呢' },
      { name: '角色', is_user: false, is_system: false, mes: '她转身离开。' },
    ],
    characterId: 0,
    characters: [{ name: '角色', avatar: 'a.png' }],
    eventSource: { on: (name: string, fn: (...args: unknown[]) => void) => handlers.set(name, fn) },
    eventTypes: { CHARACTER_MESSAGE_RENDERED: 'character_message_rendered', MESSAGE_SWIPED: 'message_swiped', CHAT_CHANGED: 'chat_changed' },
  };
  vi.spyOn(context, 'getContext').mockReturnValue(ctx as unknown as STContext);

  let chatEl: FakeEl;
  const make = () => new FakeEl(() => chatEl);
  chatEl = make();
  const mes = (id: number) => {
    const el = make();
    el.className = 'mes';
    el.setAttribute('mesid', String(id));
    const text = make();
    text.className = 'mes_text';
    el.appendChild(text);
    return el;
  };
  ctx.chat.forEach((_m, i) => chatEl.appendChild(mes(i)));
  vi.stubGlobal('document', {
    getElementById: (id: string) => (id === 'chat' ? chatEl : null),
    createElement: () => make(),
    querySelector: (s: string) => chatEl.querySelector(s),
    querySelectorAll: (s: string) => chatEl.querySelectorAll(s),
  });
  let observed: (() => void) | null = null;
  vi.stubGlobal('MutationObserver', class {
    constructor(callback: () => void) { observed = callback; }
    observe() {}
    disconnect() {}
  });

  settings.apiSettings.enabled = true;
  settings.apiSettings.excludedChars.splice(0);
  settings.apiSettings.ui.showFloorPanel = true;
  const { bindFloorPanel } = await import('./floorPanel');
  bindFloorPanel();

  /** 像 TT 酒馆那样把某一楼的 .mes 整个换成新节点（不发任何酒馆事件），返回新节点 */
  const replaceNode = (id: number) => {
    const old = chatEl.querySelector(`.mes[mesid="${id}"]`)!;
    const fresh = mes(id);
    old.insertAdjacentElement('afterend', fresh);
    old.remove();
    return fresh;
  };
  /** 聊天区有子节点增删：触发宝书的 MutationObserver，再走完它 200 毫秒的防抖 */
  const mutate = () => { observed?.(); vi.advanceTimersByTime(250); };
  const panelsOf = (el: FakeEl) => el.querySelectorAll('.bbs-fp-host').map(h => h.getAttribute('data-bbs-fp-floor'));
  const liveApps = (floor: number) => apps.filter(a => a.floor === floor && a.mounted).length;
  return { chatEl, handlers, replaceNode, mutate, panelsOf, liveApps, mes };
}

describe('楼层被 TT 酒馆整个换成新节点后的楼层面板', () => {
  it('旧节点撤下、新节点挂上落在同一次防抖里（/message-role 等整楼重绘）：新节点补挂面板，旧面板实例卸掉', async () => {
    const { replaceNode, mutate, panelsOf, liveApps } = await setup();
    expect(liveApps(3)).toBe(1);
    const fresh = replaceNode(3);
    mutate();
    expect(panelsOf(fresh)).toEqual(['3']);
    expect(fresh.getAttribute('data-bbs-fp')).toBe('1');
    expect(liveApps(3)).toBe(1);
    // 之后不再有变动也保持挂着
    vi.advanceTimersByTime(5000);
    expect(panelsOf(fresh)).toEqual(['3']);
  });

  it('滚动时先撤下、后来又挂回来的楼层补挂面板，不留多余实例', async () => {
    const { chatEl, mutate, panelsOf, liveApps, mes } = await setup();
    const old = chatEl.querySelector('.mes[mesid="1"]')!;
    old.remove();
    mutate();
    expect(liveApps(1)).toBe(0);
    const back = mes(1);
    chatEl.children.unshift(back);
    back.parent = chatEl;
    mutate();
    expect(panelsOf(back)).toEqual(['1']);
    expect(liveApps(1)).toBe(1);
  });

  it('换了节点后先收到酒馆的渲染事件：直接挂上新节点，旧实例同时卸掉', async () => {
    const { handlers, replaceNode, panelsOf, liveApps } = await setup();
    const fresh = replaceNode(3);
    handlers.get('character_message_rendered')?.(3);
    vi.advanceTimersByTime(60);
    expect(panelsOf(fresh)).toEqual(['3']);
    expect(liveApps(3)).toBe(1);
  });

  it('换了节点后先收到翻页事件：同样补挂', async () => {
    const { handlers, replaceNode, panelsOf, liveApps } = await setup();
    const fresh = replaceNode(3);
    handlers.get('message_swiped')?.(3);
    vi.advanceTimersByTime(60);
    expect(panelsOf(fresh)).toEqual(['3']);
    expect(liveApps(3)).toBe(1);
  });

  it('节点没换时重复扫描不重挂', async () => {
    const { chatEl, mutate, panelsOf } = await setup();
    const before = apps.length;
    mutate();
    mutate();
    expect(apps.length).toBe(before);
    expect(panelsOf(chatEl.querySelector('.mes[mesid="3"]')!)).toEqual(['3']);
  });
});
