<script setup lang="ts">
import Icon from '@/components/Icon.vue';
import IconButton from '@/components/IconButton.vue';
import ConfirmDialog from '@/components/ConfirmDialog.vue';
import EmptyState from '@/components/EmptyState.vue';
import PageHeader from '@/components/PageHeader.vue';
import ModalShell from '@/components/ModalShell.vue';
import StatRow from '@/components/StatRow.vue';
import SummaryOnlyNotice from '@/components/SummaryOnlyNotice.vue';
import { appendOpToLatestLeaf, editItem } from '@/memory/apply';
import { derivedMeta, memory } from '@/memory/store';
import { openBook } from '@/state/ui';
import { computed, ref } from 'vue';

const newName = ref('');
const nameInput = ref<HTMLInputElement | null>(null);
// 仅本页视图筛选，不参与记忆写入或注入。
const search = ref('');
const carryFilter = ref<'all' | 'carried' | 'stored'>('all');
const carriedCount = computed(() => memory.items.filter(it => it.carried !== false).length);
const visibleItems = computed(() => {
  const query = search.value.trim().toLocaleLowerCase();
  return memory.items.filter(it =>
    (carryFilter.value === 'all' || (carryFilter.value === 'carried' ? it.carried !== false : it.carried === false)) &&
    (!query || [it.name, it.desc, it.location].some(value => value?.toLocaleLowerCase().includes(query))),
  );
});

// 物品/计划是从叶子摘要重放出来的派生数据,手动操作单独保存在「最新一条有效叶子」上
// (重新摘要或重抽后仍然保留)。没有任何有效叶子时无处挂载,禁止手动添加。
const hasLeaf = computed(() => derivedMeta.hasLeaf);

function addItem() {
  const name = newName.value.trim();
  if (!name) return;
  if (!appendOpToLatestLeaf({ items: { add: [{ name }] } })) return;
  newName.value = '';
}

const removing = ref<{ id: string; name: string } | null>(null);
function removeItem(id: string) {
  const it = memory.items.find(i => i.id === id);
  if (!it) return;
  removing.value = { id: it.id, name: it.name };
}
function confirmRemove() {
  const name = removing.value?.name;
  removing.value = null;
  if (name) appendOpToLatestLeaf({ items: { remove: [name] } });
}

/* —— 编辑弹窗:改名/数量/描述。数量留空=维持(update 无法清空,清空数量请删后重建) —— */
interface ItemEditing {
  oldName: string;
  name: string;
  qty: string; // 文本承载,空=不改数量
  desc: string;
  carried: boolean; // 是否随身
  location: string; // 非随身时的存放地
}
const editing = ref<ItemEditing | null>(null);

function openEdit(id: string) {
  const it = memory.items.find(i => i.id === id);
  if (!it) return;
  editing.value = {
    oldName: it.name,
    name: it.name,
    qty: typeof it.qty === 'number' ? String(it.qty) : '',
    desc: it.desc ?? '',
    carried: it.carried !== false, // 省略/true 视作随身
    location: it.location ?? '',
  };
}
function cancelEdit() {
  editing.value = null;
}
function saveEdit() {
  const e = editing.value;
  if (!e || !e.name.trim()) return;
  // qty 用 String() 兜底:type="number" 的 v-model 会把值转成 number(Vue 对 number input 的默认行为),
  // 直接 .trim() 会因「number 无 trim」抛错 → saveEdit 中断、弹窗不关(表现为点保存没反应)。
  const qtyStr = String(e.qty).trim();
  const qty = qtyStr === '' ? undefined : Number(qtyStr);
  // 随身 → 清空存放地;非随身 → 用填写的地点
  editItem(e.oldName, {
    name: e.name,
    qty: qty !== undefined && Number.isFinite(qty) ? qty : undefined,
    desc: e.desc,
    carried: e.carried,
    location: e.carried ? '' : e.location,
  });
  editing.value = null;
}
</script>

<template>
  <section class="bbs-page bbs-ledger">
    <PageHeader title="物品" tip="摘要时自动记录剧情中的物品，也可以手动添加和修改。手动改动单独保存，重新摘要或重抽后仍然保留。" />
    <SummaryOnlyNotice />

    <StatRow
      label="物品概览"
      :items="[
        { value: memory.items.length, label: '种物品' },
        { value: carriedCount, label: '随身' },
        { value: memory.items.length - carriedCount, label: '存放' },
      ]"
    />

    <div class="bbs-additem">
      <label class="bbs-additem-field">
        <span>物品名称</span>
        <input ref="nameInput" v-model="newName" class="bbs-input" type="text"
          :placeholder="hasLeaf ? '如：青铜钥匙' : '生成第一条摘要后才能添加'"
          :disabled="!hasLeaf" @keydown.enter="addItem" />
      </label>
      <button class="bbs-btn bbs-btn-primary" type="button" :disabled="!hasLeaf || !newName.trim()" @click="addItem"><Icon name="plus" />添加物品</button>
    </div>

    <div v-if="memory.items.length" class="bbs-filterbar">
      <label class="bbs-search"><Icon name="search" /><input v-model="search" class="bbs-input" type="search" aria-label="搜索物品名称、描述或存放地" placeholder="搜索物品、描述或存放地" /></label>
      <div class="bbs-filter-tabs" role="group" aria-label="按携带状态筛选">
        <button type="button" class="bbs-filter-tab" :aria-pressed="carryFilter === 'all'" @click="carryFilter = 'all'">全部</button>
        <button type="button" class="bbs-filter-tab" :aria-pressed="carryFilter === 'carried'" @click="carryFilter = 'carried'">随身</button>
        <button type="button" class="bbs-filter-tab" :aria-pressed="carryFilter === 'stored'" @click="carryFilter = 'stored'">存放</button>
      </div>
      <span v-if="visibleItems.length < memory.items.length" class="bbs-results" role="status">显示 {{ visibleItems.length }} / {{ memory.items.length }} 种</span>
    </div>

    <div v-if="visibleItems.length" class="bbs-item-list">
      <article v-for="it in visibleItems" :key="it.id" class="bbs-item">
        <div class="bbs-item-head">
          <div class="bbs-item-main">
            <span class="bbs-item-name" :title="it.name">{{ it.name }}</span>
            <span v-if="typeof it.qty === 'number'" class="bbs-item-qty">×{{ it.qty }}</span>
          </div>
          <span class="bbs-item-acts">
            <IconButton icon="edit" :label="'编辑物品：' + it.name" title="编辑" @click="openEdit(it.id)" />
            <IconButton icon="trash" tone="danger" :label="'删除物品：' + it.name" title="删除" @click="removeItem(it.id)" />
          </span>
        </div>
        <div class="bbs-item-detail">
          <span class="bbs-item-status" :class="{ stored: it.carried === false }">{{ it.carried === false ? '存放' : '随身' }}</span>
          <span v-if="it.carried === false" class="bbs-item-loc">{{ it.location || '未注明地点' }}</span>
        </div>
        <p v-if="it.desc" class="bbs-item-desc">{{ it.desc }}</p>
      </article>
    </div>
    <EmptyState v-else-if="memory.items.length" title="没有找到匹配的物品">
      <button class="bbs-btn" type="button" @click="search = ''; carryFilter = 'all'">清除筛选</button>
    </EmptyState>
    <EmptyState v-else title="暂无物品">
      <button v-if="hasLeaf" class="bbs-btn" type="button" @click="nameInput?.focus()">添加物品</button>
      <button v-else class="bbs-btn" type="button" @click="openBook('summary')">前往摘要页</button>
    </EmptyState>

    <!-- 编辑弹窗:Teleport 出滚动容器,见 ModalMask -->
    <ModalShell :open="!!editing" title="编辑物品" @close="cancelEdit">
      <template v-if="editing">
        <label class="bbs-modal-field">
          <span class="bbs-modal-label">名称</span>
          <input v-model="editing.name" class="bbs-input" type="text" placeholder="物品名" />
        </label>
        <label class="bbs-modal-field">
          <span class="bbs-modal-label">数量</span>
          <input v-model="editing.qty" class="bbs-input" type="number" min="0" placeholder="留空则不修改" />
        </label>
        <label class="bbs-modal-field bbs-modal-check">
          <input v-model="editing.carried" type="checkbox" />
          <span class="bbs-modal-label">随身携带</span>
        </label>
        <label v-if="!editing.carried" class="bbs-modal-field">
          <span class="bbs-modal-label">存放地点</span>
          <input v-model="editing.location" class="bbs-input" type="text" placeholder="如：武器库、家中" />
        </label>
        <label class="bbs-modal-field">
          <span class="bbs-modal-label">描述（可选）</span>
          <textarea v-model="editing.desc" class="bbs-input bbs-modal-textarea" rows="3"></textarea>
        </label>
      </template>
      <template #footer>
        <button class="bbs-btn" type="button" @click="cancelEdit">取消</button>
        <button class="bbs-btn bbs-btn-primary" type="button" :disabled="!editing?.name.trim()" @click="saveEdit">保存</button>
      </template>
    </ModalShell>
    <ConfirmDialog
      :open="!!removing"
      title="删除物品"
      tone="danger"
      confirm-text="删除"
      confirm-icon="trash"
      @update:open="v => { if (!v) removing = null; }"
      @confirm="confirmRemove"
      @cancel="removing = null"
    >
      删除「{{ removing?.name }}」？重新摘要后也不会恢复。
    </ConfirmDialog>
  </section>
</template>

<style scoped>
/* 页面外壳（统计行、搜索、筛选、图标按钮、空状态）在 base.css 的 .bbs-ledger 中统一定义。 */

.bbs-additem { display: flex; align-items: flex-end; gap: 10px; margin-bottom: 26px; }
.bbs-additem-field { display: flex; flex: 1; flex-direction: column; min-width: 0; gap: 6px; }
.bbs-additem-field > span { font-size: 13px; color: var(--bbs-ink-soft); }
.bbs-additem > .bbs-btn { flex-shrink: 0; min-height: 42px; }
.bbs-results { flex-basis: 100%; font-size: 13px; color: var(--bbs-ink-muted); }

/* 一件物品一条：名字当小标题，上面一条细线，不画框 */
.bbs-item-list { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 310px), 1fr)); gap: 0 48px; }
.bbs-item { min-width: 0; padding: 20px 0 24px; border-top: .5px solid var(--bbs-line); }
.bbs-item-head { display: flex; align-items: flex-start; gap: 10px; }
.bbs-item-main { display: flex; flex: 1; flex-wrap: wrap; align-items: baseline; gap: 2px 10px; min-width: 0; }
.bbs-item-name { min-width: 0; font: 600 21px/1.5 var(--bbs-font-reading); letter-spacing: .02em; overflow-wrap: anywhere; }
.bbs-item-qty { flex-shrink: 0; font-size: 14px; font-variant-numeric: tabular-nums; color: var(--bbs-ink-muted); }
.bbs-item-acts { display: inline-flex; flex-shrink: 0; gap: 2px; margin: -2px -10px 0 0; }
.bbs-item-detail { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 10px; font-size: 13px; color: var(--bbs-ink-muted); }
.bbs-item-loc { min-width: 0; overflow-wrap: anywhere; }
.bbs-item-desc { margin: 6px 0 0; font-size: 14.5px; line-height: 1.75; color: var(--bbs-ink-soft); overflow-wrap: anywhere; white-space: pre-wrap; }
/* 操作键平时不占眼睛：鼠标停在条目上、或键盘走到时才出现；触屏一直显示 */
@media (hover: hover) {
  .bbs-item-acts { opacity: 0; transition: opacity .15s; }
  .bbs-item:hover .bbs-item-acts, .bbs-item-acts:focus-within { opacity: 1; }
}
@media (max-width: 640px) { .bbs-item { padding: 18px 0 22px; } }
</style>
