// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { compileScript, parse } from 'vue/compiler-sfc';
import { ModuleKind, transpileModule } from 'typescript';
import * as Vue from 'vue';
import { createRenderer, defineComponent, h, nextTick, shallowRef } from 'vue';
import type { App, Component } from 'vue';
import * as diagnostics from '@/memory/summaryDiagnostic';
import { formatSummaryDiagnostic, type SummaryDiagnostic } from '@/memory/summaryDiagnostic';

// 报错卡里的诊断预览和复制。挂载真实 SFC（内存宿主，无浏览器）；剪贴板换成可控的假函数。
const copyText = vi.fn<(text: string) => Promise<boolean>>();
const dependencies: Record<string, unknown> = {
  vue: Vue, '@/memory/summaryDiagnostic': diagnostics, '@/st/clipboard': { copyText },
};
function compile(file: string): Component {
  const { descriptor } = parse(readFileSync(new URL(file, import.meta.url), 'utf8'));
  const script = compileScript(descriptor, { id: file, inlineTemplate: true });
  const { outputText } = transpileModule(script.content, { compilerOptions: { module: ModuleKind.CommonJS } });
  const compiled: { default?: Component } = {};
  new Function('require', 'exports', outputText)((name: string) => {
    if (!(name in dependencies)) throw new Error(`未模拟的组件依赖：${name}`);
    return dependencies[name];
  }, compiled);
  return compiled.default!;
}
const FailureDiagnostic = compile('./FailureDiagnostic.vue');

type HostNode = {
  type: string; text: string; props: Record<string, any>; parent: HostNode | null; children: HostNode[];
  focus?: ReturnType<typeof vi.fn>; select?: ReturnType<typeof vi.fn>; setSelectionRange?: ReturnType<typeof vi.fn>; readonly value?: string;
};
function node(type: string, text = ''): HostNode {
  const target: HostNode = { type, text, props: {}, parent: null, children: [] };
  if (type === 'textarea') {
    // 只读文本框的选中：记下调用，值取自绑定的 value
    Object.assign(target, { focus: vi.fn(), select: vi.fn(), setSelectionRange: vi.fn() });
    Object.defineProperty(target, 'value', { get: () => String(target.props.value ?? '') });
  }
  return target;
}
function remove(child: HostNode) {
  if (child.parent) child.parent.children.splice(child.parent.children.indexOf(child), 1);
  child.parent = null;
}
function insert(child: HostNode, parent: HostNode, anchor: HostNode | null = null) {
  remove(child);
  parent.children.splice(anchor ? parent.children.indexOf(anchor) : parent.children.length, 0, child);
  child.parent = parent;
}
const renderer = createRenderer<HostNode, HostNode>({
  createElement: type => node(type), createText: text => node('#text', text),
  createComment: text => node('#comment', text), insert, remove,
  setText: (target, text) => { target.text = text; },
  setElementText: (target, text) => { target.text = text; target.children = []; },
  parentNode: target => target.parent,
  nextSibling: target => target.parent?.children[target.parent.children.indexOf(target) + 1] ?? null,
  patchProp(target, key, _previous, value) { target.props[key] = value; },
});

const all = (target: HostNode): HostNode[] => [target, ...target.children.flatMap(all)];
const textOf = (target: HostNode): string => (target.type === '#comment' ? '' : target.text + target.children.map(textOf).join(''));
const find = (type: string) => all(root).find(n => n.type === type);
const button = () => find('button')!;

const first: SummaryDiagnostic = {
  plugin: '1.4.21', tavern: '1.15.0', model: 'deepseek-chat', api: '副 API', stream: '否',
  status: '200', finishReason: 'stop', failure: '非 JSON', locate: [],
};
let app: App | undefined;
let root: HostNode;
const current = shallowRef<SummaryDiagnostic>(first);
function mount() {
  root = node('root');
  app = renderer.createApp(defineComponent({ setup: () => () => h(FailureDiagnostic, { diagnostic: current.value }) }));
  app.mount(root);
}
async function click(target: HostNode) {
  await target.props.onClick();
  await nextTick();
}

beforeEach(() => {
  vi.useFakeTimers();
  copyText.mockReset();
  current.value = first;
});
afterEach(() => {
  app?.unmount();
  app = undefined;
  vi.clearAllTimers(); vi.useRealTimers();
});

describe('报错卡里的诊断', () => {
  it('预览就是要复制的全文', () => {
    mount();
    expect(textOf(root)).toContain('诊断信息');
    expect(textOf(button()).trim()).toBe('复制诊断');
    expect(textOf(find('pre')!)).toBe(formatSummaryDiagnostic(first));
    expect(find('textarea')).toBeUndefined();
  });

  it('复制成功：只复制这份诊断，按钮短暂显示「已复制」', async () => {
    copyText.mockResolvedValue(true);
    mount();
    await click(button());
    expect(copyText).toHaveBeenCalledExactlyOnceWith(formatSummaryDiagnostic(first));
    expect(textOf(button()).trim()).toBe('已复制');
    expect(find('textarea')).toBeUndefined();
    vi.advanceTimersByTime(1600);
    await nextTick();
    expect(textOf(button()).trim()).toBe('复制诊断');
  });

  it('剪贴板不可用：换成全选的只读文本框，提示手动复制；点文本框重新全选', async () => {
    copyText.mockResolvedValue(false);
    mount();
    await click(button());
    await nextTick();
    expect(find('pre')).toBeUndefined();
    const area = find('textarea')!;
    expect(area.props).toMatchObject({ readonly: '', rows: 9, value: formatSummaryDiagnostic(first), 'aria-label': '诊断信息' });
    expect(area.focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(area.select).toHaveBeenCalledTimes(1);
    expect(area.setSelectionRange).toHaveBeenCalledWith(0, formatSummaryDiagnostic(first).length);
    const hint = all(root).find(n => n.props.role === 'status')!;
    expect(textOf(hint)).toContain('浏览器不允许自动复制');
    expect(textOf(hint)).toContain('长按');
    expect(textOf(button()).trim()).toBe('复制诊断');

    area.props.onClick();
    area.props.onFocus();
    expect(area.select).toHaveBeenCalledTimes(3);

    // 选中本身出错（个别浏览器）也不影响显示，仍可手动选择
    area.select!.mockImplementation(() => { throw new Error('不支持'); });
    expect(() => area.props.onClick()).not.toThrow();
    expect(find('textarea')).toBe(area);

    // 之后剪贴板又能用了，再点复制换回预览
    copyText.mockResolvedValue(true);
    await click(button());
    expect(find('textarea')).toBeUndefined();
    expect(textOf(button()).trim()).toBe('已复制');
  });

  it('换成另一份诊断时回到预览，内容跟着换', async () => {
    copyText.mockResolvedValue(false);
    mount();
    await click(button());
    expect(find('textarea')).toBeDefined();
    current.value = { ...first, status: '429', finishReason: '未知', failure: '未知' };
    await nextTick();
    expect(find('textarea')).toBeUndefined();
    expect(textOf(find('pre')!)).toBe(formatSummaryDiagnostic(current.value));
  });

  it('有定位时预览和复制的都是带定位的全文；手动复制的文本框最多 14 行高，多的在框里滚动', async () => {
    const located: SummaryDiagnostic = { ...first, locate: ['结论：甲', '楼层：#0（开场白）', '回复：12 字、1 行'] };
    current.value = located;
    copyText.mockResolvedValue(false);
    mount();
    const text = formatSummaryDiagnostic(located);
    expect(text.split('\n')).toHaveLength(13);
    expect(text).toContain('失败类型：非 JSON\n—— 定位 ——\n结论：甲\n楼层：#0（开场白）\n回复：12 字、1 行');
    expect(textOf(find('pre')!)).toBe(text);
    await click(button());
    expect(copyText).toHaveBeenCalledExactlyOnceWith(text);
    expect(find('textarea')!.props).toMatchObject({ rows: 13, value: text });

    current.value = { ...first, locate: Array.from({ length: 25 }, (_, i) => `第 ${i + 1} 行`) };
    await nextTick();
    expect(find('textarea')).toBeUndefined();
    await click(button());
    const area = find('textarea')!;
    expect(area.props.rows).toBe(14);
    expect(String(area.props.value).split('\n')).toHaveLength(35);
    expect(area.setSelectionRange).toHaveBeenCalledWith(0, formatSummaryDiagnostic(current.value).length);
  });

  it('关掉后不再有遗留的计时器改动', async () => {
    copyText.mockResolvedValue(true);
    mount();
    await click(button());
    app!.unmount();
    app = undefined;
    expect(vi.getTimerCount()).toBe(0);
  });
});
