import { getContext, type STMessage } from './context';

/**
 * 一次正文生成的「回复结束」:回复已渲染、生成已结束、没有被停止,三项齐备算一次,两个事件谁先到都认。
 * 「回复结束后立即摘要」、札记自动生成、世界书自动建议各用一个实例,口径相同。
 *
 * 酒馆里这两个事件的先后不固定(public/script.js,核对过 1.12.13 和 1.15.0 两个版本):
 *  - 非流式:saveReply 先发 CHARACTER_MESSAGE_RENDERED 并等监听器跑完,之后才收起停止按钮、发 GENERATION_ENDED;
 *  - 流式:onFinishStreaming 先收起停止按钮(GENERATION_ENDED 发出后不等监听器),再发 MESSAGE_RECEIVED、CHARACTER_MESSAGE_RENDERED。
 * GENERATION_ENDED 只表示停止按钮收起了:静默生成、代写结束时也发,请求失败时也发;在生成拦截器等待期间点停止,当时发一次,
 * 生成走到发请求那一步还会再发一次。CHARACTER_MESSAGE_RENDERED 也不只来自生成:开场白、/sendas、插图、脚本重绘楼层都会发。
 */

/** 产出正文的生成类型;类型缺省同样算。 */
const REPLY_TYPES = ['normal', 'regenerate', 'swipe', 'continue'];
/** 生成流程保存回复时渲染事件带的类型(非流式下酒馆的 saveReply 会把类型改写成 normal、appendFinal 等)。 */
const REPLY_RENDER_TYPES = [...REPLY_TYPES, 'append', 'appendFinal'];

function swipeCount(message: STMessage | undefined): number {
  return Array.isArray(message?.swipes) ? message.swipes.length : 0;
}

interface StreamState { isStopped?: unknown; abortController?: { signal?: { aborted?: unknown } } }

/** 酒馆当前的流式状态;非流式、旧版酒馆取不到。 */
function streamState(): StreamState | null {
  return (getContext()?.streamingProcessor as StreamState | null | undefined) ?? null;
}

export class ReplyEndTracker {
  private allowed = false;
  private rendered = false;
  private ended = false;
  /** 生成开始时聊天末尾的样子,用来认出这次生成写出的回复。 */
  private before: { length: number; last: STMessage | undefined; mes: unknown; swipes: number } | null = null;
  /** 生成开始时酒馆里留着的流式状态,属于更早的生成。 */
  private staleStream: StreamState | null = null;

  /** 生成开始。试算、静默生成、代写不算:返回 false,原有状态不动。 */
  start(type: unknown, dryRun: unknown): boolean {
    if (dryRun || type === 'quiet' || type === 'impersonate') return false;
    this.allowed = type == null || REPLY_TYPES.includes(String(type));
    this.rendered = false;
    this.ended = false;
    const chat = getContext()?.chat ?? [];
    const last = chat[chat.length - 1];
    this.before = { length: chat.length, last, mes: last?.mes, swipes: swipeCount(last) };
    this.staleStream = streamState();
    return true;
  }

  /** 回复已渲染。返回 true:这次生成在此刻收尾(「生成结束」先到,流式的顺序)。 */
  render(messageId: unknown, type: unknown): boolean {
    if (!this.allowed || type === 'quiet' || type === 'impersonate' || type === 'first_message') return false;
    if (this.streamBroken()) return false;
    if (!this.ended) {
      this.rendered = true;
      return false;
    }
    if (!this.ownReply(messageId, type)) return false;
    this.reset();
    return true;
  }

  /** 生成结束。返回 true:这次生成在此刻收尾(回复先渲染,非流式的顺序)。 */
  end(): boolean {
    if (!this.allowed) return false;
    if (this.rendered) {
      this.reset();
      return true;
    }
    this.ended = true;
    return false;
  }

  /** 停止生成、切换聊天:这次生成不再收尾。 */
  reset(): void {
    this.allowed = false;
    this.rendered = false;
    this.ended = false;
    this.before = null;
    this.staleStream = null;
  }

  /**
   * 这次生成的流式回复中途出错或被中止:酒馆照样发「回复已渲染」(与「生成结束」连着发出,监听器谁先被调用不固定),
   * 留下的是没写完的回复,不算收尾。出错的流式状态酒馆不会马上清掉,生成开始时就留着的那一份属于更早的生成,不看它。
   * 服务商在流里发来带 error 字段的一块时,酒馆(1.15.0)只弹提示、之后照常收尾,这里分不出来,按写完的回复算。
   */
  private streamBroken(): boolean {
    const stream = streamState();
    return !!stream && stream !== this.staleStream && (stream.isStopped === true || stream.abortController?.signal?.aborted === true);
  }

  /**
   * 「生成结束」之后才到的渲染事件只认这次生成写完的回复:新增的那条,或在原来末尾那条上翻页、续写出的内容。
   * 请求失败的生成同样发出结束事件而没有回复,之后别处发来的渲染事件(/sendas、插图、重绘旧楼层)不能算数。
   */
  private ownReply(messageId: unknown, type: unknown): boolean {
    const before = this.before;
    if (!before || !(type == null || REPLY_RENDER_TYPES.includes(String(type)))) return false;
    const chat = getContext()?.chat ?? [];
    const index = messageId == null || messageId === '' ? chat.length - 1 : Number(messageId);
    const message = chat[index];
    if (!message || message.is_user) return false;
    if (message === before.last) return message.mes !== before.mes || swipeCount(message) !== before.swipes;
    return index >= before.length - 1;
  }
}
