/**
 * 棱镜宝书 1.4.24 和 12 月 11 日重抽工作副本的独立验收用例。
 * 在临时副本中放到 src/prism-review.test.ts，然后运行 pnpm exec vitest run src/prism-review.test.ts。
 * 测试使用虚构的聊天和模型返回值。只检查召回逻辑与备份，不连接酒馆或外部接口。
 * 断言写的是建议的目标行为，原版应有红项。换档测试模拟同名聊天更换数据来源。
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as settings from '@/api/settings'
import * as context from '@/st/context'
import * as scope from '@/memory/vector/scope'
import * as storage from '@/memory/vector/store'
import * as index from '@/memory/vector/index'
import * as rewrite from '@/memory/vector/rewrite'
import * as embed from '@/memory/vector/embed'
import { buildRecallText, runVectorRecall } from '@/memory/vector/recall'
import { apiSettings as api } from '@/api/settings'
import { buildSettingsBackup } from '@/settingsBackup'
import { parseCustomBody } from '@/api/customRequest'

const saved = JSON.stringify(api)
const slot = 'baibai_book_vector_recall'
const output = new Map<string,string>()
function hit(id: string, text: string, source = 'bundle:A') {
  return { leafId: id, scope: source, similarity: 0.99, rerankScore: 0.99, queryIndex: 0,
    document: text, mesFull: '正文记录：' + text, storyTime: '', msgIndex: 0 }
}
beforeEach(() => {
  output.clear()
  const cache = new Map<string,string>()
  const ctx = {
    chat: [{name:'余秋',is_user:true,is_system:false,mes:'上次的约定在哪里？'}],
    chatMetadata: {}, name1:'余秋', name2:'旁白', getCurrentChatId: () => 'story',
    setExtensionPrompt: (key:string,value:string) => output.set(key,value),
  } as unknown as context.STContext
  vi.stubGlobal('localStorage',{getItem:(k:string)=>cache.get(k)??null,
    setItem:(k:string,v:string)=>cache.set(k,v),removeItem:(k:string)=>cache.delete(k)})
  vi.stubGlobal('fetch',vi.fn().mockRejectedValue(new Error('测试禁用网络')))
  vi.spyOn(context,'getContext').mockReturnValue(ctx)
  vi.spyOn(settings,'engineActiveHere').mockReturnValue(true)
  vi.spyOn(scope,'currentChatScope').mockReturnValue('chat:story')
  vi.spyOn(scope,'currentChatId').mockReturnValue('story')
  vi.spyOn(scope,'currentVectorDb').mockReturnValue('test')
  vi.spyOn(scope,'recallScopes').mockReturnValue(['chat:story','bundle:A'])
  vi.spyOn(scope,'currentBundleHashes').mockReturnValue(['A'])
  vi.spyOn(index,'ensureRecallIndex').mockResolvedValue({})
  vi.spyOn(rewrite,'rewriteQuery').mockResolvedValue({intent:'约定',queries:['上次约定']})
  vi.spyOn(embed,'embedTexts').mockResolvedValue([new Float32Array([1,0])])
  vi.spyOn(embed,'encodeFloat32Base64').mockReturnValue('AA')
  vi.spyOn(embed,'rerankDocuments').mockResolvedValue([{index:0,score:0.99}])
  vi.spyOn(storage,'vecSearch').mockResolvedValue({results:[hit('A','南站')]})
  api.enabled=true
  api.vector.enabled=true
  api.vector.rerank.model='测试重排'
  api.memoryBudgetTokens=6000
})
afterEach(()=>{
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  Object.assign(api,JSON.parse(saved))
})

it('对照：相同来源和参数、上次重排成功，原样重抽复用结果',async()=>{
  await runVectorRecall()
  await runVectorRecall()
  expect(output.get(slot)).toContain('正文记录：南站')
  expect(embed.rerankDocuments).toHaveBeenCalledTimes(1)
})
it('重排暂时超时，下一次原样重抽能恢复全文',async()=>{
  vi.mocked(embed.rerankDocuments).mockRejectedValueOnce(new Error('timeout'))
  await runVectorRecall()
  expect(output.get(slot)).toContain('南站')
  expect(output.get(slot)).not.toContain('正文记录')
  await runVectorRecall()
  expect(output.get(slot)).toContain('正文记录：南站')
})
it('清空重排模型后原样重抽，不再沿用全文',async()=>{
  await runVectorRecall()
  expect(output.get(slot)).toContain('正文记录：南站')
  api.vector.rerank.model=''
  vi.mocked(embed.rerankDocuments).mockRejectedValue(new Error('未填写模型'))
  await runVectorRecall()
  expect(output.get(slot)).toContain('南站')
  expect(output.get(slot)).not.toContain('正文记录')
})
it('同名聊天换了继承的旧档，只应使用当前旧档',async()=>{
  await runVectorRecall()
  expect(output.get(slot)).toContain('南站')
  vi.mocked(scope.recallScopes).mockReturnValue(['chat:story','bundle:B'])
  vi.mocked(scope.currentBundleHashes).mockReturnValue(['B'])
  vi.mocked(storage.vecSearch).mockResolvedValue({results:[hit('B','东港','bundle:B')]})
  await runVectorRecall()
  expect(output.get(slot)).toContain('东港')
  expect(output.get(slot)).not.toContain('南站')
})
it('对账失败时，即便库返回已删的本聊天楼层也不注入，旧档仍可用',async()=>{
  vi.mocked(index.ensureRecallIndex).mockResolvedValue({error:'模拟对账未完成'})
  vi.mocked(storage.vecSearch).mockResolvedValue({results:[hit('deleted','北桥','chat:story'),hit('valid','南站')]})
  vi.mocked(embed.rerankDocuments).mockImplementation(async(_q,docs)=>docs.map((_,index)=>({index,score:0.99})))
  await runVectorRecall()
  expect(output.get(slot)).toContain('南站')
  expect(output.get(slot)).not.toContain('北桥')
})
it('手改摘要后索引补建失败，同一编号的旧摘要不能重新进入提示词',async()=>{
  const ctx=context.getContext()!
  const earlier:context.STMessage={name:'旁白',is_user:false,is_system:true,mes:'核实后改到南站。',
    extra:{bbs_hidden:true,bbs_leaf:{id:'edited',text:'南站',swipe:0,v:1,delta:{},createdAt:1}}}
  ctx.chat.unshift(earlier,{name:'旁白',is_user:false,is_system:false,mes:'正在整理行程。'})
  api.keepRecent=1
  api.vector.recall.minAiFloors=0
  api.vector.recall.keywordRoute=false
  vi.mocked(scope.recallScopes).mockReturnValue(['chat:story'])
  vi.mocked(scope.currentBundleHashes).mockReturnValue([])
  expect(index.collectLeaves(ctx.chat).map(x=>x.document)).toEqual(['南站'])
  vi.mocked(index.ensureRecallIndex).mockResolvedValue({error:'模拟重新生成向量失败'})
  vi.mocked(storage.vecSearch).mockResolvedValue({results:[hit('edited','北桥','chat:story')]})
  vi.mocked(embed.rerankDocuments).mockResolvedValue([{index:0,score:0.6}])
  await runVectorRecall()
  expect(storage.vecSearch).toHaveBeenCalledOnce()
  expect(output.get(slot)??'').not.toContain('北桥')
})
it('条数上限为一，首条连摘要都放不下，第二条短内容应补位',()=>{
  api.memoryBudgetTokens=2000
  const config={...api.vector.recall,finalRecallCount:1,fullTextCount:1}
  const a=hit('A','桥。'.repeat(150))
  const b=hit('B','改约南站。')
  expect(buildRecallText([b],config,'chat:story','').text).toContain('南站')
  const result=buildRecallText([a,b],config,'chat:story','')
  expect(result.cut.has('A')).toBe(true)
  expect(result.text).toContain('南站')
})
it('最终召回条数为零时跳过生成前的查询请求',async()=>{
  context.getContext()!.chat.unshift(...Array.from({length:5},(_,i)=>({
    name:'旁白',is_system:false,is_user:false,mes:'街景'+i,
    extra:{bbs_leaf:{id:'l'+i,text:'街景'+i,swipe:0,v:1 as const,delta:{},createdAt:i+1}},
  })))
  vi.mocked(scope.recallScopes).mockReturnValue(['chat:story'])
  vi.mocked(scope.currentBundleHashes).mockReturnValue([])
  vi.mocked(storage.vecSearch).mockResolvedValue({results:[hit('l0','街景0','chat:story')]})
  api.vector.recall.minAiFloors=0
  api.vector.recall.finalRecallCount=0
  await runVectorRecall()
  expect(output.get(slot)??'').toBe('')
  expect([rewrite.rewriteQuery,embed.embedTexts,embed.rerankDocuments]
    .map(fn=>vi.mocked(fn).mock.calls.length)).toEqual([0,0,0])
})
it('标为已脱敏的设置备份不应包含自定义请求体内的认证字段',()=>{
  const customBody='{"api_key":"DEMO_BODY_ONLY","top_p":0.8}'
  expect(parseCustomBody(customBody).ok).toBe(true)
  const backup=buildSettingsBackup({[settings.SHARED_CHANNELS_KEY]:{channels:[
    {id:'sample',key:'DEMO_MAIN_ONLY',customHeaders:'X-Test: DEMO_HEADER_ONLY',customBody},
  ]}})
  const text=JSON.stringify(backup)
  expect(text).not.toContain('DEMO_MAIN_ONLY')
  expect(text).not.toContain('DEMO_HEADER_ONLY')
  if(backup.secretsRemoved) expect(text).not.toContain('DEMO_BODY_ONLY')
})
