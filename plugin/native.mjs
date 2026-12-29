import {bindings} from './bindings.mjs'
import {monitor} from './supervision.mjs'
import {spawn} from 'node:child_process'
import {createHash} from 'node:crypto'
import {join} from 'node:path'
import {homedir} from 'node:os'
import {readFileSync,writeFileSync} from 'node:fs'
export const name='dsh-pirten-workspaces-v297'
export const inject=['tools','workspaceRegistry','agentPresets','systemPrompt','agents']
const hash=s=>createHash('sha256').update(s).digest('hex')
function ownerOf(ctx,id){
 const ws=ctx.workspaceRegistry.resolveBySession?.(id)
 if(ws)return ws
 const list=ctx.workspaceRegistry.list().filter(w=>w.sessionIds.includes(id))
 if(list.length===1)return list[0]
}
// Reuse only a matched success from the same live user turn. The coordinator
// still rechecks authority, file ownership and the current policy on submission.
export function checkedTasks(session,withOptions=false){
 let call=null,tasks=null
 for(const e of session.snapshotEvents(0)){
   const d=e.data
   if(e.type==='turn/start'||e.type==='user/message'&&!['time-context','system-reminder'].includes(d?.source?.kind)){call=tasks=null}
   if(e.type==='tool/call'&&d.name==='pirten_plan'){call=d;tasks=null}
   if(e.type!=='tool/result'||!call?.callId||d.message?.toolCallId!==call.callId)continue
   const plan=call;call=null
   if(d.message.isError)continue
   try{
     const response=JSON.parse(d.message.content[0].text)
     const args=typeof plan.arguments==='string'?JSON.parse(plan.arguments):plan.arguments
     if(response.ok===true&&response.status==='preview'&&response.mode==='develop'&&
         response.withinBudget===true&&response.dispatched===false&&Array.isArray(args.tasks)&&
         response.count===args.tasks.length)tasks=withOptions?{tasks:args.tasks,group:args.group,batchSize:args.batchSize}:args.tasks
   }catch{/* Fail closed on unavailable or truncated history. */}
 }
 if(!(withOptions?tasks?.tasks:tasks)?.length)throw Error('PLAN_REQUIRED')
 return tasks
}
// Evidence comes from native tool results already delivered to this DSH session.
export function seenHandoffs(session){
 const names=new Map(),receipts=new Set()
 for(const e of session.snapshotEvents(0)){
   const d=e.data
   if(e.type==='tool/call'&&d?.callId&&['pirten_result','pirten_develop','pirten_review','pirten_check','pirten_recover'].includes(d.name))
      names.set(d.callId,d.name)
   if(e.type!=='tool/result'||!names.delete(d?.message?.toolCallId)||d.message?.isError)continue
   try{
     const v=JSON.parse(d.message.content[0].text)
     if(v.ok===true&&Array.isArray(v.handoffs))
       for(const h of v.handoffs)if(h?.body&&/^[0-9a-f]{64}$/.test(h.receipt))receipts.add(h.receipt)
   }catch{/* A truncated or missing result does not count as a read. */}
 }
 return [...receipts].slice(-256)
}
export function contextOf(ctx,exec,action=exec.name?.replace(/^pirten_/,'')){
 const session=exec.agent?.session
 if(!session?.id||session.header?.origin==='subagent')throw Error('ROOT_SESSION_REQUIRED')
 const ws=ownerOf(ctx,session.id)
 if(!ws)throw Error('WORKSPACE_NOT_ATTACHED')
 const turns=[]
 for(const e of session.snapshotEvents(0)){
  if(e.type==='turn/start')turns.push('')
  if(e.type==='user/message'&&e.data?.source?.kind==='user'&&turns.length){
    const c=e.data.content
    turns[turns.length-1]+=(typeof c==='string'?c:Array.isArray(c)?c.filter(x=>x?.type==='text').map(x=>x.text).join('\n'):'')
  }
 }
 const request=turns.at(-1)||''
 const ids=[...new Set(request.match(/\bsession-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/gi)||[])]
 if(ids.length&&['workspace','status','diagnose','recover','result','inspect'].includes(action)){
   if(ids.length!==1)throw Error('AMBIGUOUS_TARGET')
   if(ids[0]!==session.id){
     const target=ownerOf(ctx,ids[0])
     if(!target)throw Error('TARGET_NOT_REGISTERED')
     return {workspace:hash(target.id),session:hash(ids[0]),maintenance:hash(session.id),turn:turns.length,request}
   }
 }
 return {workspace:hash(ws.id),session:hash(session.id),turn:turns.length,request}
}
const dir=join(homedir(),'.dsh/plugins/dsh-pirten-native')
function run(input){
 return new Promise((resolve,reject)=>{
  const child=spawn(process.execPath,[join(dir,'coordinator.mjs')],{windowsHide:true,stdio:['pipe','pipe','ignore'],timeout:220000})
  let out=''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data',s=>out+=s)
  child.on('error',()=>reject(Error('NODE_UNAVAILABLE')))
  child.stdin.on('error',()=>{})
  child.on('close',code=>{try{resolve(JSON.parse(out))}catch{reject(Error('COORDINATOR_EXIT_'+code))}})
  child.stdin.end(JSON.stringify(input))
 })
}
// Keep the originating tool call open. Waiting reads the durable ledger, never a model endpoint.
export async function runTool(input,signal,invoke=run,budget=45*60*1000){
 const until=Date.now()+budget
 let result=await invoke(input)
 if(result.background&&result.status==='queued')return result
 const batch=['develop','review','check','recover'].includes(input.action)&&result.status==='queued'&&result.ok!==false
 const started=batch?result:null
 const watch=input.action==='sync'||input.action==='status'&&input.args?.wait>0
 while(!signal?.aborted&&Date.now()<until&&result.ok!==false&&(
    batch&&['queued','pending'].includes(result.status)||watch&&result.status==='pending'&&result.source)){
    result=await invoke({...input,action:'status',args:{wait:30}})
    if(result.pause||result.telemetry==='unavailable'||result.error)break
 }
 if(batch){
   if(!signal?.aborted&&result.ok!==false&&result.status==='finished'&&!result.error){
     result=await invoke({...input,action:'result',args:{}})
   }
   return {...result,dispatch:started,monitoring:result.status==='pending'?'background':'checked'}
 }
 return result
}
const isolatedTools=new Set(['pirten_workspace','pirten_inspect','pirten_plan','pirten_diagnose','pirten_propose','pirten_develop','pirten_review','pirten_status','pirten_result','pirten_check','pirten_sync','pirten_recover','pirten_recycle'])
const subagentTools=new Set(['subagent','subagent_fork','list_agents','send_message','wait_agent','interrupt_agent'])
const attached=new WeakMap()
export function needsIsolation(ctx,agent){
 const session=agent?.session
 return !!session&&session.header?.origin!=='subagent'&&ctx.agentPresets.presetForSession(session)!=='pirten-review'
}
export function workspaceGuard(ctx,exec){
 const child=exec.agent?.session?.header?.origin==='subagent'
 if(!child&&![exec.name,exec.definition?.name].some(name=>subagentTools.has(name)))return
 return {reason:'仅禁用 DSH 内置子智能体。主智能体可直接使用宿主工具，隔离并发使用 pirten_plan 和 pirten_develop 或 pirten_review。',info:{name:'PirtenWorkspacePolicy',code:'DSH_SUBAGENT_DISABLED'}}
}
export function protectAgent(ctx,agent,root){
 if(!agent?.ctx||agent.session?.header?.origin==='subagent'||attached.has(agent)||!needsIsolation(ctx,agent,root))return
 const state={release:[]}
 try{
   // Restrict inherited subagent contributions only. Same-scope calls also pass the global guard.
   if(agent.ctx.tools.restrict)state.release.push(agent.ctx.tools.restrict({deny:[...subagentTools]}))
   registerTools(ctx,agent.ctx.tools,state)
   attached.set(agent,state)
   return ()=>{
     if(attached.get(agent)!==state)return
     attached.delete(agent)
     for(const dispose of state.release.reverse())try{dispose()}catch{/* Agent scope already disposed. */}
   }
 }catch(error){
   for(const dispose of state.release.reverse())try{dispose()}catch{/* Agent scope already disposed. */}
   throw error
 }
}
// An already mounted tool can retain a disposed profile context during a Cordis hot upgrade.
// Only recover a pre-dispatch context failure. Never replay a submitted or denied operation.
export async function recoverContext(ctx,exec,result,next,invoke=runTool){
 const decision=await next()
 const value=result.value
 if(decision.kind!=='accept'||decision.value!==undefined||decision.content!==undefined||result.isError||
    !isolatedTools.has(exec.name)||exec.signal?.aborted||value?.ok!==false||value.error?.code!=='CONTEXT_UNAVAILABLE'||
    value.error?.action!==exec.name.slice(7)||value.error?.stage||exec.agent?.session?.header?.origin==='subagent')return decision
 try{
    const input={...contextOf(ctx,exec),action:value.error.action,args:exec.arguments||{}}
    if(input.action==='develop'&&input.args.usePlan){
      if(input.args.tasks!==undefined||input.args.nextBatch||input.args.resumeUnstarted)return decision
      input.args={...input.args,usePlan:undefined,...checkedTasks(exec.agent.session,true)}
      input.fromPlan=true
    }
    if(input.action==='result'&&input.args.assessments)input.seenHandoffs=seenHandoffs(exec.agent.session)
    return {...decision,value:await invoke(input,exec.signal)}
 }catch{return decision}
}
export function bindAgents(ctx,rules,root,clock=globalThis){
 const index=bindings(ctx,root)
 index.refresh()
 monitor(ctx,ownerOf,clock,index.refresh)
 const live=new Map()
 const attach=agent=>{
   if(!agent?.session||agent.session.header?.origin==='subagent')return
   try{index.bind(ownerOf(ctx,agent.session.id))}catch{/* The registry may be pending. Retry on claim and sweep. */}
   try{
     const release=protectAgent(ctx,agent)
     if(release)live.set(agent,release)
   }catch{ /* Retry attaching the extra tools on the next inbox claim. */ }
 }
 ctx.tools.guard(exec=>workspaceGuard(ctx,exec))
 ctx.on('tools/post-execute',(exec,result,next)=>recoverContext(ctx,exec,result,next),{global:true})
 // Inbox claims precede ToolStep.capture. agent/status alone fires before user input is recorded.
 ctx.on('agent/inbox/claimed',({agent})=>attach(agent),{global:true})
 ctx.on('agent/status',({agent,status})=>{
   if(status!=='running')return
   if(live.has(agent)&&!needsIsolation(ctx,agent)){live.get(agent)();live.delete(agent)}
   attach(agent)
 },{global:true})
 ctx.on('agent/created',({agent})=>{attach(agent)},{global:true})
 ctx.on('agent/disposed',({agent})=>{live.delete(agent)},{global:true})
 ctx.effect(()=>()=>{for(const release of live.values())release();live.clear()},'pirten: agent tools')
 for(const agent of ctx.agents.list())attach(agent)
 ctx.systemPrompt.section({name:'pirten:bound-project',order:120,interpolate:false,
   text:({agent})=>needsIsolation(ctx,agent)?rules:''})
}
export function apply(ctx,config={}){
 if(!config.scoped){
 bindAgents(ctx,readFileSync(join(dir,'dispatch-rules.md'),'utf8'))
 const logFile=join(dir,'dashboard.log')
 let diagnostic=''
 const service=spawn(process.execPath,[join(dir,'dashboard.mjs')],{windowsHide:true,stdio:['ignore','ignore','pipe']})
 const record=(code,signal)=>{
  if(service.exitCode===0&&!signal&&!diagnostic)return
  try{writeFileSync(logFile,JSON.stringify({at:Date.now(),pid:service.pid??null,code:code??null,signal:signal??null,stderr:diagnostic.slice(-1500)}))}catch{}
 }
 service.stderr?.on('data',chunk=>{if(diagnostic.length<4000)diagnostic+=chunk.toString('utf8')})
 service.on('error',error=>record(error.code||'DASHBOARD_SPAWN_FAILED'))
 service.on('exit',(code,signal)=>record(code,signal))
 ctx.effect(()=>()=>{if(service.exitCode===null&&!service.killed)service.kill()},'pirten: dashboard')
  writeFileSync(join(dir,'active.json'),JSON.stringify({version:'2.9.7',pid:process.pid,at:Date.now()}))
  return
 }
 registerTools(ctx,ctx.tools)
}
function registerTools(ctx,registry,state){
 const str={type:'string'}
 const job={type:'object',additionalProperties:false,required:['task','files','acceptance'],properties:{task:str,estimated_turns:{type:'integer',minimum:1,maximum:67,description:'可选的实际工作量预计调用数，低于 18 时适合主会话处理'},files:{type:'array',items:str},acceptance:str}}
 const parallel={type:'integer',minimum:1,maximum:32,description:'本批并发数。省略时根据任务数和可用容量计算。'}
 const topics={type:'array',items:{...str,minLength:10,maxLength:500},minItems:1,maxItems:32}
 const count={type:'integer',minimum:1,maximum:32}
 const group={type:'object',required:['size','groups'],additionalProperties:false,properties:{size:count,groups:count},description:'同时分组，例如每组 4 项共 8 组'}
 const batchSize={...count,description:'顺序分批时每批最多执行的项数'}
 const stages={stage:{type:'string',enum:['pilot','approve','expand'],description:'试跑、通过试跑后继续、扩容'},target:{...count,minimum:2,description:'试跑与扩容的目标容量'}}
 const confirm={type:'boolean',description:'用户已确认上一轮新项目方案'}
 const tools={
  inspect:['查看隔离快照。tree 列文件，find 按 term 搜索，read 读 path，offset 翻页。',{mode:{type:'string',enum:['tree','find','read']},path:str,term:str,offset:{type:'integer',minimum:0}}],
  plan:['预检开发任务 tasks 或研究专题 topics，返回文件冲突和可用并发，不启动执行。',{topics,group,batchSize,tasks:{type:'array',items:job}}],
  recover:['inspect 查看可恢复项，merge 验证并合并成果，resume 新建隔离会话接续未完成项。',{mode:{type:'string',enum:['inspect','merge','resume']}}],
  diagnose:['查看错误链、现场和 Git 审计，必要时复验合并结果。',{}],
  workspace:['当前工作区的项目、基线和已有任务。绑定由插件处理。',{}],
  propose:['记录新项目的目标和验收方案，供用户确认。',{summary:str}],
  develop:['执行开发任务。传 tasks 或用 usePlan 复用本轮预检，parallel 指定并发。nextBatch 接续已登记的下一批，resumeUnstarted 仅用于原专项测试的未启动项。',{parallel,...stages,group,batchSize,confirm,nextBatch:{type:'boolean'},resumeUnstarted:{type:'boolean'},usePlan:{type:'boolean'},tasks:{type:'array',items:job}}],
  review:['并发研究现有代码。topics 包含各项的背景、目标和可独立验证的问题，parallel 指定并发。产物为报告。',{topics,parallel,group}],
  status:['查询当前任务、队列和验收进度。wait 可等待状态变化。',{wait:{type:'integer',minimum:0,maximum:30}}],
  result:['读取交接、审计和报告。items 选取条目，assessments 提交已读条目的结论和依据。单独传 verify 可断网复测已合并版本的 tests/，查看 projectTests.ok。',{verify:{type:'string',enum:['node-test','python-unittest']},items:{type:'array',items:{type:'integer',minimum:1,maximum:32},maxItems:6},assessments:{type:'array',minItems:1,maxItems:32,items:{type:'object',required:['item','decision','reason'],additionalProperties:false,properties:{item:{type:'integer',minimum:1,maximum:32},decision:{type:'string',enum:['complete','continue','blocked','uncertain']},reason:{type:'string',minLength:6,maxLength:300}}}}}],
  check:['运行插件自身的隔离回归测试。',{...stages,count:{type:'integer',enum:[2,32]},inherit:{type:'boolean'},resumeUnstarted:{type:'boolean'}}],
  sync:['从用户消息中的公开仓库链接获取源码快照。支持多个仓库。无链接时复用绑定来源或选内置来源。',{source:{type:'string',enum:['maa']},setup:{type:'boolean'}}],
  recycle:['预览可回收的隔离副本。确认后传 confirm 执行清理。',{confirm:{type:'boolean'}}]
 }
 for(const [action,[description,properties]] of Object.entries(tools)){
  const dispose=registry.register({name:'pirten_'+action,host:'independent',description,timeoutMs:['sync','status','review','develop','check','recover'].includes(action)?3000000:240000,
   parameters:{type:'object',properties,additionalProperties:false,...(action==='review'?{required:['topics']}:{})},
   output:{schema:{type:'object',additionalProperties:true},render:(_,value)=>[{type:'text',text:JSON.stringify(value)}]},
   async execute(args,exec){
    try{
      let source
      try{source=contextOf(exec.agent?.ctx?.workspaceRegistry?exec.agent.ctx:ctx,exec,action)}
      catch{source=contextOf(ctx,exec,action)}
      if(action==='develop'&&args.usePlan===true){
        if(args.tasks!==undefined||args.nextBatch||args.resumeUnstarted)throw Error('MIXED_PLAN')
        source.fromPlan=true
        args={...args,usePlan:undefined,...checkedTasks(exec.agent.session,true)}
      }
      if(action==='result'&&args.assessments)source.seenHandoffs=seenHandoffs(exec.agent.session)
      return await runTool({...source,action,args},exec.signal)
    }
    catch(e){return {ok:false,error:{action,code:/^[A-Z_0-9]+$/.test(e.message)?e.message:'CONTEXT_UNAVAILABLE',retryable:true,next:e.message==='PLAN_REQUIRED'?'先调用 pirten_plan 预检本轮剩余工作。已登记清单的后续批次请单独传 nextBatch=true':'重新读取当前上下文，不要询问内部参数或重复派发'}}}
   }
  })
  if(state)state.release.push(dispose)
 }
}
