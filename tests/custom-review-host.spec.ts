import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, { LlmAdapter, createUserMessage, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { describe, expect, it, vi } from 'vitest'
import type { HostContextShape, HostAgent } from '../src/host/dsh.ts'
import { MnemonLifecycle } from '../src/host/lifecycle.ts'
import { MnemonSubagentCoordinator } from '../src/host/subagent.ts'
import { registerTools } from '../src/host/tools.ts'
import { reviewEvidence } from '../src/host/review-evidence.ts'
import { installMemory, defineMemorySource, defineMemoryStrategy, workspaceStorageId } from '../src/sdk/index.ts'
import { compositionFixture } from './fixtures/composition.ts'
import { JsonlSessionPersistence } from './helpers/dsh-plugins.ts'
import { loadTools, loadWorkingDirectory, requireDsh } from './helpers/installed-dsh.ts'
const spawn = await import(requireDsh.resolve('@deepseek-ai/dsh-subagent-spawn-in-process'))
const fork = await import(requireDsh.resolve('@deepseek-ai/dsh-subagent-fork-in-process'))
// This experimental sibling integration test exercises the actual consumer, not a substitute Source.
const consumer = await import(new URL('../../personal-team-memory/src/sources.mjs', import.meta.url).href)
const service = await import(new URL('../../personal-team-memory/src/team-service.mjs', import.meta.url).href)

describe('custom review with native Host and personal/team consumer', () => {
 for (const {silent,automatic,misreport=false} of [{silent:false,automatic:false},{silent:true,automatic:false},{silent:true,automatic:true},{silent:true,automatic:false,misreport:true}]) it(`writes a private proposal and preserves team candidate receipts (silent=${silent}, automatic=${automatic}, misreport=${misreport})`, async () => {
  const f = await compositionFixture({ storageScope:'workspace', memoryTopology:{strategyId:'personal-team'}, idleReviewMs: automatic?5_000:600_000, idleReview: { provider:'spawn', silent, minIntervalMs:5_000 } })
  for (const release of f.releases) await release()
  const token='custom-host-synthetic-token-123456789'; process.env.CUSTOM_REVIEW_TEST_TOKEN=token
  const server=service.createTeamServer({dataDir:join(f.root,'team'),tokens:[{token,principalId:'alice',memberships:[{teamId:'acme',projectId:'api',role:'contributor'}]}]})
  const address=await server.listen()
  const endpoint=`http://127.0.0.1:${address.port}/v2`
  const config={nativeReview:true,ownerId:'alice',dataDir:join(f.root,'personal'),workspaceStorageId,workspaces:{[workspaceStorageId(f.workspace)]:{team:{endpoint,tokenEnv:'CUSTOM_REVIEW_TEST_TOKEN',teamId:'acme',projectId:'api'}}}}
  const contexts: unknown[]=[]
  await f.mount({inject:['mnemonMemory'],apply(ctx:Context){
   const sources=['personal','team'].map(kind=>{
    const definition=consumer.createSourceDefinition(kind,config)
    const create=definition.create
    definition.create=(context:unknown)=>{const runtime=create(context);const mutate=runtime.mutate;return {...runtime,async mutate(request:unknown){contexts.push(request);return mutate(request)}}}
    return defineMemorySource(definition)
   })
   installMemory(ctx,{sources,strategies:[defineMemoryStrategy(consumer.createStrategyDefinition(config))]})
  }},{instanceId:'personal-team'})
  const ctx=new Context();let calls=0
  class Model extends LlmAdapter {
   override async *stream(options:GenerateOptions):AsyncIterable<StreamChunk>{
    if(String(options.sessionId)==='native-parent'){
     yield {type:'block-start',index:0,blockType:'text'};yield {type:'text-delta',index:0,text:'Acknowledged.'};yield {type:'block-end',index:0,block:{type:'text',text:'Acknowledged.'}};yield {type:'finish',reason:{kind:'stop'}};return
    }
    const texts=options.messages.filter(m=>m.role==='system').flatMap(m=>m.content.filter(b=>b.type==='text').map(b=>b.text)).join('\n')
    const requestId=texts.match(/requestId `([^`]+)`/u)?.[1]
    const operations=texts.split('\n').find(line=>line.startsWith('{"routes":'))
    if(!operations)throw new Error('Custom Host operation ceiling is missing')
    const actions=JSON.parse(operations).actions as Array<{id:string;sourceInstanceKey:string}>
    const seq=reviewEvidence(hostParent.session,hostParent.id,12000)!.entries[0]!.seq
    const index=calls++;const domain=index===0?'personal':'team'
    const offer=actions.find(a=>a.sourceInstanceKey.includes(domain+'-memory-v2'))
    const name=index<2?'mnemon_view_action':'mnemon_subagent_result'
    const input=index<2?{offerId:offer?.id,input:{seq,line:index,kind:index===0?'preference':'fact',title:index===0?'我喜欢中文回答。':'本项目使用 Node 24。',content:index===0?'我喜欢中文回答。':'本项目使用 Node 24。',applicability:'user-stated scope'}}:{requestId,result:{action:misreport?'committed':'candidate',summary:'Private card and unpublished team candidate recorded.'}}
    const args=JSON.stringify(input),id=`custom-${index}` as Extract<StreamChunk,{type:'tool-call-delta'}>['id']
    yield {type:'block-start',index:0,blockType:'tool-call'};yield {type:'tool-call-delta',index:0,id,name,argumentsDelta:args};yield {type:'block-end',index:0,block:{type:'tool-call',id,name,arguments:args}};yield {type:'finish',reason:{kind:'tool-calls'}}
   }
  }
  await ctx.plugin(LlmRuntime);await ctx.plugin(SessionStore)
  await ctx.plugin(JsonlSessionPersistence,{root:join(f.root,'sessions'),compression:'none'})
  await ctx.plugin(SessionProjectionRegistry);await ctx.plugin(SystemPrompt);await loadTools(ctx)
  await ctx.plugin(AgentRegistry);await ctx.plugin(AgentLoop,{agents:[]});await loadWorkingDirectory(ctx)
  await ctx.plugin(SubagentRuntime);await ctx.plugin(spawn,{providerName:'spawn'});await ctx.plugin(fork,{providerName:'fork'})
  ctx.llm.registerAdapter(['fixture'],new Model())
  const host=ctx as unknown as HostContextShape
  const coordinator=new MnemonSubagentCoordinator(host.subagents,f.live,host)
  const stopTools=registerTools(host,f.live,coordinator,f.extensions)
  const lifecycle=new MnemonLifecycle(host,coordinator,f.live.config,f.live),stop=lifecycle.start()
  const parent=await ctx.agentLoop.create(SessionId('native-parent'),{provider:'fixture',model:'synthetic'},{cwd:f.workspace})
  const hostParent=parent as unknown as HostAgent
  try{
   const turn=async()=>{parent.followup(createUserMessage({source:{kind:'user'},content:[{type:'text',text:'【个人记忆】我喜欢中文回答。\n【团队事实】本项目使用 Node 24。\n'+(automatic?'Synthetic unmarked context. '.repeat(20):'')}]}));await parent.whenIdle()}
   await turn()
   expect(coordinator.canReview(hostParent)).toBe(true)
   if(automatic){
    await turn()
    await vi.waitFor(()=>expect(lifecycle.snapshot('native-parent').current,JSON.stringify(lifecycle.snapshot('native-parent'))).toMatchObject({reviewRunning:false,lastReviewAction:'candidate'}),{timeout:15_000})
    expect(coordinator.snapshot().reviews).toBe(1)
   }else{
    const run=coordinator.review(hostParent,new AbortController().signal,()=>undefined)
     if(misreport) await expect(run).rejects.toMatchObject({review:{status:'partial',receipts:expect.arrayContaining([expect.objectContaining({action:'candidate'})])}})
     const outcome=misreport?undefined:await run
    if(!misreport) expect(outcome?.action).toBe('candidate')
   }
   expect(contexts).toHaveLength(2)
   for(const request of contexts)expect(request).toMatchObject({context:{review:{sessionId:'native-parent',kind:'idle-review'}}})
   const client=new service.TeamClient({endpoint,token,teamId:'acme',projectId:'api'})
   const cards=await client.search('Node');expect(cards).toHaveLength(1);expect(cards[0].status).toBe('candidate')
   expect(cards[0].evidence[0].locator).toMatch(/^session:native-parent:/u)
   expect(cards[0].content).not.toContain('中文')
  }finally{stop();stopTools();coordinator.dispose();await ctx.fiber.dispose();await server.close();delete process.env.CUSTOM_REVIEW_TEST_TOKEN;await f.dispose()}
 },30_000)
})
