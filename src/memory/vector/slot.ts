/** 召回提示会在酒馆中保留到下次写入。手动修改记忆时也要清理，避免“继续写”沿用旧文。 */
import { apiSettings } from '@/api/settings';
import { getContext } from '@/st/context';
import { normalizeRecallInjectionDepth } from './depth';

const RECALL_INJECT_KEY = 'baibai_book_vector_recall';
const IN_CHAT = 1;
const ROLE_SYSTEM = 0;
let slotFilled = false;

export function writeRecallSlot(text: string): void {
  const ctx = getContext();
  if (!ctx?.setExtensionPrompt) return;
  const depth = normalizeRecallInjectionDepth(apiSettings.vector.recall.injectionDepth);
  slotFilled = !!text;
  ctx.setExtensionPrompt(RECALL_INJECT_KEY, text, IN_CHAT, depth, false, ROLE_SYSTEM, null);
}

/** 只清掉上次的文字，不取消进行中的召回或丢掉其他聊天的缓存。 */
export function dropRecallInjection(): void {
  if (slotFilled) writeRecallSlot('');
}
