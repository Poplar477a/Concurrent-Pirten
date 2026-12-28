import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createHash} from 'node:crypto'
import {contextOf,workspaceGuard,protectAgent,runTool,recoverContext} from './native.mjs'
import {requestIntent,stageDecision} from './intent.mjs'
import {processSource,readSync,showSync,sourceActivity} from './source-job.mjs'
import {routeSource,authorize,intentWarnings,nextAction} from './coordinator.mjs'

const text='拉取MAA源码并配置构建工具，准备研究当前MAA最小代码改动实现Intel NPU加速的支持路径'
const hash=s=>createHash('sha256').update(s).digest('hex')
const workspace=hash('work'),session=hash('session'),head='a'.repeat(40),upstream='b'.repeat(40),kit=hash('compiler')
const source={project:'maa-npu-'+upstream.slice(0,12),upstream,head}
const ctx={request:text,workspace,session,turn:1,action:'sync'}
const data=f=>JSON.parse(fs.readFileSync(f))
const old={source:'/workspace/maa-npu-fcab4f0',head:'c'.repeat(40)}
function tmp(t){
 const root=fs.mkdtempSync(join(tmpdir(),'dsh-intent-'))
 const dir=join(root,workspace)
 fs.mkdirSync(dir)
 const base=join(dir,'baseline.json')
 fs.writeFileSync(base,JSON.stringify(old))
 t.after(()=>{
   for(const f of fs.readdirSync(dir))fs.unlinkSync(join(dir,f))
   fs.rmdirSync(dir);fs.rmdirSync(root)
 })
 const ticket=hash('ticket')
 const req={...ctx,ticket,requested:true,at:Date.now(),state:'pending',phase:'queued',setup:true}
 const r={workspace,session,maa:true,sync:{turn:1,ticket}}
 const file=join(dir,session+'.json'),job=join(dir,'source-'+ticket+'.json')
 fs.writeFileSync(file,JSON.stringify(r))
 fs.writeFileSync(job,JSON.stringify(req))
 return {dir,base,root,req,r,job,file}
}
const registry={resolveBySession:id=>id==='session'?{id:'work'}:null,list:()=>[]}
test('only real earlier user messages supply the MAA topic and correction',()=>{
 function derive(list){
   const events=list.flatMap(([content,kind='user'])=>[{type:'turn/start'},{type:'user/message',data:{content,source:{kind}}}])
   return contextOf({workspaceRegistry:registry},{agent:{session:{id:'session',snapshotEvents:()=>events}}})
 }
 for(const short of ['拉取由DSH执行','由Deep seekHarness进行','拉取源码']){
   const context=derive([[text],['继续'],[short]])
   assert.equal(requestIntent(context).source,true)
   if(!short.endsWith('源码'))assert.equal(requestIntent(context).setup,true)
   assert.equal(requestIntent(derive([[text,'plugin'],[short]])).source,false)
   assert.equal(requestIntent(derive([[text],['换项目'],[short]])).source,false)
 }
})
test('preparing to study never initiates a review or development',()=>{
 for(const action of ['review','develop']){
   assert.equal(stageDecision(action,ctx,{}),'PREPARE_FIRST')
   assert.equal(stageDecision(action,ctx,{sync:{turn:1,state:'ready'}}),'PREPARATION_ONLY')
   assert.equal(stageDecision(action,ctx,{sync:{turn:1,state:'failed'}}),'SOURCE_UNAVAILABLE')
 }
 for(const request of ['怎么拉取MAA源码？','仅检查进度','例如拉取MAA源码','不用拉取MAA源码','拉取其他项目源码','由DSH执行吗？','继续','拉取XYZ源码','研究如何配置构建工具','拉取MaaFramework源码']){
   assert.equal(stageDecision('sync',{...ctx,request,priorMAA:true,priorFetch:true},{maa:true}),'NO_SOURCE_REQUEST',request)
 }
 assert.equal(stageDecision('sync',{...ctx,request:'拉取源码'}, {id:hash('old')},true),'SYNC')
 assert.equal(stageDecision('sync',ctx,{sync:{state:'pending',turn:0}}),'CACHED')
})
test('only subagent tools blocked on attached workspace, even if session header is stale',t=>{
 const {root,base}=tmp(t)
 const exec={name:'subagent',agent:{session:{id:'session',header:{agentPreset:'standard'}}}}
 const run=active=>workspaceGuard({workspaceRegistry:registry,agentPresets:{presetForSession:()=>active}},exec,root)
 assert.equal(run('standard').info.code,'DSH_SUBAGENT_DISABLED')
 assert.equal(run('pirten-review').info.code,'DSH_SUBAGENT_DISABLED')
 fs.writeFileSync(base,JSON.stringify({source:'/workspace/other'}))
 assert.equal(run('standard').info.code,'DSH_SUBAGENT_DISABLED')
})
test('a previous review does not preempt sync, and a fresh request does not open old baseline',async t=>{
 const {dir,file}=tmp(t)
 const oldJob={workspace,session,id:hash('old')}
 const workspaceView=await routeSource({...ctx,action:'workspace'},dir,file,oldJob)
 assert.equal(workspaceView.status,'source_required')
 assert.equal(workspaceView.bound,false)
 const result=await routeSource(ctx,dir,file,oldJob,async(_,__,r,turn,setup)=>({id:r.id,turn,setup}))
 assert.deepEqual(result,{id:oldJob.id,turn:1,setup:true})
})
test('03b4 source interruption retains signal and blocks old snapshot and tool preparation',async t=>{
 const {dir,req,job,r,file,root}=tmp(t)
 await processSource(dir,job,req,{sync:async()=>{throw Object.assign(Error('interrupted'),{signal:'SIGTERM',code:'SOURCE_INTERRUPTED',detail:'clone'})}})
 for(const action of ['sync','review','develop','result','workspace','status']){
   const view=await routeSource({...ctx,action},dir,file,r)
   assert.equal(view.ok,false)
   assert.equal(view.status,'failed')
   assert.equal(view.error.signal,'SIGTERM')
   assert.equal(view.error.stage,'source')
   assert.equal(view.error.status,null)
   assert.equal(view.error.details,'clone')
   assert.equal(view.dispatched,false)
 }
 assert.equal(sourceActivity(root)[0].error,'SOURCE_INTERRUPTED')
 assert.equal(fs.existsSync(join(dir,'upstream.json')),false)
})
test('readiness requires exact binding, compiler smoke and Git proof without overwriting the baseline',async t=>{
 const {dir,req,job,r,file,base,root}=tmp(t)
 const versions={cmake:'3',ninja:'1',gpp:'12'}
 await processSource(dir,job,req,{sync:async()=>source,bind:async(ws,sid,project,path,sha)=>{
   assert.equal(ws,workspace);assert.notEqual(sid,session);assert.ok(project.startsWith('zone-'))
   assert.equal(path,'/workspace/'+source.project);assert.equal(sha,head)
   return {head}
 },prepare:async()=>({kit,versions,missing:[]})})
 const state=readSync(dir,r)
 assert.equal(showSync(state).status,'ready')
 assert.deepEqual(data(base),old)
 assert.deepEqual(sourceActivity(root)[0].tools,versions)
 assert.equal(data(join(dir,'upstream.json')).kit,kit)
 const result=await routeSource({...ctx,action:'status'},dir,file,r,undefined,async()=>({head}))
 assert.equal(result.compiledProject,false)
 assert.equal(data(join(dir,state.bound+'.json')).kit,kit)
 const refused=await routeSource({...ctx,action:'review'},dir,file,r)
 assert.equal(refused.error.code,'PREPARATION_ONLY')
 assert.equal(refused.ok,false)
 assert.throws(()=>readSync(dir,{...r,session:hash('other')}))
})
test('failed compiler preparation cannot be described as a failed fetch or promoted',async t=>{
 const {dir,req,job,r}=tmp(t)
 await processSource(dir,job,req,{sync:async()=>source,bind:async()=>({head}),prepare:async()=>{throw Object.assign(Error('compiler unavailable'),{code:'KIT_TIMEOUT'})}})
 const result=showSync(readSync(dir,r))
 assert.equal(result.source,'verified')
 assert.equal(result.error.stage,'toolchain')
 assert.equal(result.status,'failed')
 assert.equal(fs.existsSync(join(dir,'upstream.json')),false)
})

test('bound standard session keeps the conversation and receives all twelve native tools',t=>{
 const {root}=tmp(t)
 const ctx={workspaceRegistry:registry,agentPresets:{presetForSession:()=> 'standard'}}
 const tools=new Map()
 let allow
 const agent={session:{id:'session'},ctx:{tools:{
  restrict:rule=>{allow=rule.allow;return ()=>{allow=null}},
  register:tool=>{tools.set(tool.name,tool);return ()=>tools.delete(tool.name)}
 }}}
 const release=protectAgent(ctx,agent,root)
 assert.equal(allow,undefined)
 assert.equal(tools.size,13)
 assert.equal(protectAgent(ctx,agent,root),undefined)
 assert.equal(workspaceGuard(ctx,{agent,name:'pirten_sync'},root),undefined)
 assert.equal(workspaceGuard(ctx,{agent,name:'pwsh'},root),undefined)
 release()
 assert.equal(tools.size,0)
 assert.equal(allow,null)
})

test('slow sync stays in the original native call, never launching a second job',async()=>{
 const calls=[]
 const result=await runTool(ctx,null,async({action,session:sid})=>{
   assert.equal(sid,session)
   calls.push(action)
   return calls.length>3?{status:'ready'}:{source:'unverified',status:'pending'}
 })
 assert.equal(result.status,'ready')
 assert.deepEqual(calls,['sync','status','status','status'])
 assert.equal(requestIntent({...ctx,request:'拉取MAA源码并配置构建工具，不要修改业务代码'}).source,true)
})
test('one bounded recovery for interrupted Git transport, none for rate limits or user cancellation',async t=>{
 for(const [code,status,count] of [['GIT_TIMEOUT',null,2],['SOURCE_GIT_ERROR',429,1],['SOURCE_INTERRUPTED',null,1]]){
  const {dir,req,job}=tmp(t)
  let times=0
  await processSource(dir,job,req,{sync:async()=>{times++;throw Object.assign(Error('failed'),{code,status})},pause:async()=>{}})
  assert.equal(times,count)
  assert.equal(req.state,'failed')
 }
})

test('brief progress requests do not authorize a second model job',()=>{
 for(const r of ['继续','继续，先检查隔离工作区是否正常创建','检查刚才的准备结果，确认工作区与构建工具是否就绪。只查已有记录。']){
   for(const action of ['review','develop']){
     assert.doesNotThrow(()=>authorize(action,r,2,{},1))
     assert.ok(intentWarnings(action,r,2,{},1).some(w=>w.code==='STATUS_ONLY'),r)
   }
   assert.equal(requestIntent({...ctx,request:r,priorMAA:true,priorFetch:true,priorBuild:true}).source,false)
 }
 assert.equal(requestIntent({...ctx,request:'拉取源码',priorMAA:true,priorBuild:true,priorFetch:true}).setup,true)
})

test('a registered native tool remains usable after an agent-scoped module reload',t=>{
 const {root}=tmp(t)
 const ctx={workspaceRegistry:registry,agentPresets:{presetForSession:()=> 'standard'}}
 const exec={agent:{session:{id:'session'}},name:'pirten_status',definition:{name:'pirten_status'}}
 assert.equal(workspaceGuard(ctx,exec,root),undefined)
 for(const name of ['pwsh','pirten_shell','read_file'])assert.equal(workspaceGuard(ctx,{...exec,name,definition:{name}},root),undefined)
 assert.ok(workspaceGuard(ctx,{...exec,definition:{name:'subagent'}},root))
})
test('one user instruction dispatches once and gets audit evidence, even across multiple waits',async()=>{
 const calls=[]
 const simulate=async input=>{
   calls.push(input.action)
   if(input.action==='review')return {ok:true,status:'queued',jobs:1}
   if(input.action==='result')return {ok:true,status:'finished',jobs:[{report:'evidence'}]}
   return {ok:true,status:calls.length<4?'pending':'finished'}
 }
 const result=await runTool({...ctx,action:'review'},null,simulate)
 assert.deepEqual(calls,['review','status','status','status','result'])
 assert.equal(result.jobs[0].report,'evidence')
 assert.equal(result.dispatch.jobs,1)
})
test('a paused batch is not relaunched by the native monitor',async()=>{
 const calls=[]
 const result=await runTool({...ctx,action:'develop'},null,async({action})=>{
  calls.push(action)
  return calls.length===1?{status:'queued'}:{status:'pending',pause:{reason:'audit'}}
 })
 assert.deepEqual(calls,['develop','status'])
 assert.equal(result.pause.reason,'audit')
})
test('follow-up uses audited Git head and a distinct private copy in the same DSH dialogue',()=>{
 const r={workspace,session,project:'zone-'+session.slice(0,28),id:hash('job'),dispatchedTurn:1,
  requestHash:hash('old'),published:true,next:{source:'/audit/'+hash('job')+'/task1',head},kit}
 const ctx={action:'review',turn:2,request:'复核当前实现的兼容性'}
 const s={status:'finished',jobs:[{exit:0,archived:true,sealed:true,gitAudit:'verified'}]}
 const next=nextAction(r,ctx,s)
 assert.equal(next.from.head,head)
 assert.equal(next.record.kit,kit)
 assert.notEqual(next.record.session,session)
 assert.notEqual(next.record.project,r.project)
 assert.equal(next.record.previousJob,r.id)
 for(const change of [{turn:1},{request:'old'},{action:'status'}])assert.equal(nextAction(r,{...ctx,...change},s),null)
 for(const change of [{diverged:true},{published:false},{recycled:true}])assert.equal(nextAction({...r,...change},ctx,s),null)
 for(const change of [{status:'pending'},{pause:{}},{jobs:[]}])assert.equal(nextAction(r,ctx,{...s,...change}),null)
 assert.equal(nextAction(r,{...ctx,action:'develop',request:'继续'},s),null)
})

test('hot update recovers only an unsubmitted context error and never resubmits post-dispatch failures',async()=>{
 const ctx={workspaceRegistry:registry}
 const exec={name:'pirten_status',agent:{session:{id:'session',snapshotEvents:()=>[]}}}
 const next=async()=>({kind:'accept'})
 const stale={value:{ok:false,error:{action:'status',code:'CONTEXT_UNAVAILABLE'}}}
 let hits=0
 const call=async input=>{hits++;assert.equal(input.session,session);return {ok:true}}
 assert.equal((await recoverContext(ctx,exec,stale,next,call)).value.ok,true)
 await recoverContext(ctx,exec,{...stale,isError:true},next,call)
 await recoverContext(ctx,exec,{value:{ok:false,error:{code:'SOURCE_GIT_ERROR'}}},next,call)
 await recoverContext(ctx,exec,stale,async()=>({kind:'block'}),call)
 assert.equal(hits,1)
})
test('a main batch leaves DSH interactive for the expansion turn',async()=>{
 let calls=0
 const value=await runTool({action:'develop'},null,async()=>{calls++;return {status:'queued',stage:'main',background:true}})
 assert.equal(calls,1)
 assert.equal(value.background,true)
})

test('a completed review can start a new pilot with a distinct zone in the original DSH thread',()=>{
 const r={workspace,session,project:'zone-'+session.slice(0,28),id:hash('prior-review'),review:true,head,dispatchedTurn:1}
 const ctx={action:'develop',turn:2,request:'在codex exec里面帮我代发，并行开到16个，先进行初步尝试确认能正常通过',args:{tasks:[{},{}]}}
 const s={status:'finished',jobs:[{exit:0,archived:true,sealed:true,gitAudit:'verified'}]}
 assert.notEqual(nextAction(r,ctx,s).record.project,r.project)
 assert.equal(nextAction(r,ctx,{...s,status:'pending'}),null)
 assert.doesNotThrow(()=>authorize('develop','开发完成了吗？',2,r,1))
 assert.ok(intentWarnings('develop','开发完成了吗？',2,r,1).some(w=>w.code==='STATUS_ONLY'))
 assert.equal(nextAction(r,{...ctx,action:'develop',request:'继续'},s),null)
 assert.ok(intentWarnings('develop','继续',2,r,1).some(w=>w.code==='STATUS_ONLY'))
})

test('public sources follow the real two-repository research request, without MAA setup',async t=>{
 const urls=['https://github.com/Poplar477a/document-intelligence-platform','https://github.com/IPADS-SAI/Mobiinfer-Android']
 const request='我希望把'+urls.join('和')+'相结合形成在手机上运行的离线知识库，先进行分析怎么结合，派遣并发研究两个仓库'
 const input={...ctx,request}
 const {dir,file,r,job,req,base}=tmp(t)
 const intent=requestIntent(input)
 assert.deepEqual(intent.urls,urls)
 assert.equal(intent.onlyPreparation,false)
 assert.equal(stageDecision('review',input,{}),'PREPARE_FIRST')
 assert.equal(stageDecision('review',input,{sync:{turn:1,state:'ready',urls}}),'CONTINUE')
 assert.equal(stageDecision('sync',{...ctx,request:'重新同步源码',turn:2},{sync:{turn:1,state:'ready',urls}}),'SYNC')
 assert.equal((await routeSource({...input,action:'workspace'},dir,file,null)).status,'source_required')
 const launch=await routeSource(input,dir,file,null,async(_d,_f,owner,turn,setup,urls)=>({maa:owner.maa,setup,urls}))
 assert.deepEqual(launch,{maa:false,setup:false,urls})
 const repositories=urls.map((url,i)=>({url,ref:'HEAD',commit:upstream,path:'repos/'+i}))
 Object.assign(req,{urls,setup:false})
 await processSource(dir,job,req,{sync:async()=>({project:'src-'+head.slice(0,32),head,upstream:head,repositories}),bind:async()=>({head})})
 const view=await routeSource({...input,action:'status'},dir,file,r,undefined,async()=>({head}))
 assert.deepEqual(view.repositories,repositories)
 assert.equal(view.branch,undefined)
 assert.equal(view.bound,true)
 assert.deepEqual(data(base),old)
 assert.doesNotThrow(()=>authorize('review',request,1,{},2))
})
test('invalid sources, prohibited operations and ambiguous remote lists never start a fetch',()=>{
 const url='https://github.com/example/project'
 for(const request of ['不要拉取'+url,'例如研究'+url,'拉取 http://github.com/a/b','取源 https://localhost/example/a','取源 '+url+' git@host:a/b','拉取 '+url+' https://unknown.invalid/a/b','拉取 '+url+'#../dev','查看取源进度 '+url]){
   assert.equal(stageDecision('sync',{...ctx,request},{}),'NO_SOURCE_REQUEST',request)
 }
 assert.equal(requestIntent({request:'拉取 '+url+' 不要派发'}).onlyPreparation,true)
})
test('natural-language analysis and cancellation requests are advisory warnings, not errors',()=>{
 const cases=[
  ['检查一下上次原会话为什么补发失败','review','NOT_REVIEW'],
  ['帮我分析原会话恢复失败的日志','develop','REVIEW_ONLY'],
  ['复核原会话的补发实现有没有 bug','develop','REVIEW_ONLY'],
  ['给 task 列表补足验收调用次数','develop','REVIEW_ONLY'],
  ['继续在原会话里补足轮数','review','NOT_REVIEW'],
  ['请继续推进 mobile-kb 剩余任务','review','NOT_REVIEW'],
  ['不要派发，只预检','develop','STATUS_ONLY'],
  ['不要派发，只预检','develop','NO_AUTHORITY'],
  ['只做分工预检','review','STATUS_ONLY'],
  ['取消，继续推进开发','develop','NO_AUTHORITY']
 ]
 for(const [request,action,code] of cases){
  assert.doesNotThrow(()=>authorize(action,request,5,{},2),request)
  const warnings=intentWarnings(action,request,5,{},2)
  assert.ok(Array.isArray(warnings)&&warnings.some(w=>w.code===code),request+' -> '+JSON.stringify(warnings))
  for(const w of warnings){
   assert.equal(typeof w.message,'string')
   assert.ok(w.message.length>0)
   assert.doesNotMatch(w.message,/已授权|允许启动|准许执行/)
  }
 }
 for(const [request] of cases)for(const action of ['develop','review','check'])assert.doesNotThrow(()=>authorize(action,request,5,{},2),request)
})
test('ambiguous source requests return guidance instead of dispatching on old snapshots',async t=>{
 const {dir,file,r}=tmp(t)
 const launch=async()=>{throw Error('launch must not be called')}
 const sync=await routeSource({...ctx,action:'sync',request:'拉取XYZ源码'},dir,file,r,launch)
 assert.equal(sync.ok,false)
 assert.equal(sync.status,'source_required')
 assert.equal(sync.dispatched,false)
 assert.equal(sync.error.code,'NO_SOURCE_REQUEST')
 assert.match(sync.next,/不要猜测远端|只汇报/)
 const url='https://github.com/example/project'
 const review=await routeSource({...ctx,action:'develop',request:'例如研究'+url},dir,file,r,launch)
 assert.equal(review.ok,false)
 assert.equal(review.status,'source_required')
 assert.equal(review.dispatched,false)
 assert.equal(review.error.code,'NO_SOURCE_REQUEST')
 assert.deepEqual(review.urls,[url])
})
