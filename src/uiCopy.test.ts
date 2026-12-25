import { describe, expect, it } from 'vitest';
import { parse } from 'vue/compiler-sfc';

/*
 * 界面文字的规则（docs/UI-DESIGN.md「文字」）：标题不配复述的副标题，模块下不放说明，密钥提醒和版本只在设置页页脚，
 * 按钮写清动作、不另写「点击……即可」，空状态一句话加一个按钮，必要的解释收进 ⓘ。
 * 这里检查所有组件的模板，新加的界面不合规则时直接报出文件和文字。
 */
type Node = { type: number; tag?: string; content?: any; props?: any[]; children?: Node[] };
const files = Object.entries(import.meta.glob<string>('./**/*.vue', { query: '?raw', import: 'default', eager: true }));
const templates = files.map(([file, source]) => ({ file, root: parse(source).descriptor.template?.ast as Node | undefined }));

const ELEMENT = 1, TEXT = 2, INTERPOLATION = 5, ATTRIBUTE = 6, DIRECTIVE = 7;
const attr = (node: Node, name: string): string | undefined => node.props?.find(p => p.type === ATTRIBUTE && p.name === name)?.value?.content;
const bound = (node: Node, name: string): string | undefined => node.props?.find(p => p.type === DIRECTIVE && p.name === 'bind' && p.arg?.content === name)?.exp?.content;
const has = (node: Node, name: string) => attr(node, name) !== undefined || bound(node, name) !== undefined;
const conditional = (node: Node) => !!node.props?.some(p => p.type === DIRECTIVE && ['if', 'else-if', 'else', 'for'].includes(p.name));
/** 自己的文字，不含 ⓘ 里的 */
const textOf = (node: Node): string => node.type === TEXT ? node.content : node.tag === 'InfoTip' ? '' : (node.children ?? []).map(textOf).join('');
const dynamic = (node: Node): boolean => node.type === INTERPOLATION || (node.children ?? []).some(dynamic);
function visit(check: (node: Node, file: string) => string | undefined): string[] {
  const found: string[] = [];
  const walk = (node: Node, file: string) => {
    const problem = node.type === ELEMENT ? check(node, file) : undefined;
    if (problem) found.push(`${file}：${problem}`);
    node.children?.forEach(child => walk(child, file));
  };
  for (const { file, root } of templates) if (root) walk(root, file);
  return found;
}
/** 去掉注释后的源码 */
const code = (source: string) => source.replace(/<!--[\s\S]*?-->/g, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('界面文字', () => {
  it('页头只有标题，说明用 tip', () => {
    expect(visit(node => node.tag === 'PageHeader' && ['description', 'subtitle', 'eyebrow'].some(name => has(node, name)) ? '页头带了副标题' : undefined)).toEqual([]);
  });

  it('不放常驻的说明段落：说明类样式的段落都写的是当前状态，或只在特定情况下出现', () => {
    // 留在明面上的几处：不看就会出错的后果，和复制失败时该怎么做，各只有一句
    const kept = [
      '升级插件不需要全部重新摘要。开始前请先用酒馆的「管理聊天文件」导出聊天备份。',
      '导入后请关闭世界书里原有的总结条目，避免重复注入。',
      '用新的会替换本楼摘要和它带来的状态变化，包含本楼的总结之后重新生成。',
      '会先删除现有的安装目录，再下载最新版本并刷新酒馆。聊天、记忆和设置不受影响。',
      '浏览器不允许自动复制，文字已全部选中，请手动复制（手机上长按）。',
    ];
    expect(visit(node => {
      if (!['p', 'small', 'span', 'div'].includes(node.tag!) || conditional(node) || dynamic(node)) return undefined;
      if (!/(^|[\s-])(hint|intro|note|desc|description|lead|help|subtitle)(\s|$)/.test(attr(node, 'class') ?? '')) return undefined;
      const text = textOf(node).replace(/\s+/g, ' ').trim();
      return text && !kept.includes(text) ? text : undefined;
    })).toEqual([]);
  });

  it('空状态只有一句话，另给一个按钮', () => {
    expect(visit(node => {
      if (node.tag !== 'EmptyState') return undefined;
      if (['text', 'description', 'hint'].some(name => has(node, name))) return '空状态带了说明';
      const title = attr(node, 'title') ?? '';
      return title.includes('。') || title.length > 20 ? `空状态太长：${title}` : undefined;
    })).toEqual([]);
  });

  it('不写「点击……即可」这类操作说明', () => {
    const pattern = /(点击|点按|单击)[^。；\n'"`]{0,24}(即可|按钮|打开|保存|生效|编辑|查看)/;
    expect(files.flatMap(([file, source]) => code(source).match(pattern)?.[0] ? [`${file}：${code(source).match(pattern)![0]}`] : [])).toEqual([]);
  });

  it('密钥提醒只在设置页页脚出现一次', () => {
    expect(files.filter(([, source]) => /\{\{\s*API_KEY_STORAGE_NOTE\s*\}\}/.test(source)).map(([file]) => file)).toEqual(['./pages/settings/index.vue']);
    expect(files.filter(([, source]) => /settings\.json|截图前/.test(code(source))).map(([file]) => file)).toEqual([]);
  });

  it('ⓘ 里的说明不长：静态文字不超过 180 字', () => {
    expect(visit(node => {
      const text = node.tag === 'InfoTip' ? attr(node, 'text') ?? (node.children ?? []).map(textOf).join('') : attr(node, 'tip') ?? '';
      return text.length > 180 ? `${text.length} 字：${text.slice(0, 30)}…` : undefined;
    })).toEqual([]);
  });
});
