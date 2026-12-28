import {bindings} from './bindings.mjs'
import {monitor} from './supervision.mjs'
import {cancelledAfter} from './parallel-intent.mjs'
import {spawn} from 'node:child_process'
import {createHash} from 'node:crypto'
import {join} from 'node:path'
import {homedir} from 'node:os'
import {readFileSync,writeFileSync} from 'node:fs'
export const name='dsh-pirten-workspaces-v295'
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
export function checkedTasks(session){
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
         response.count===args.tasks.length)tasks=args.tasks
   }catch{/* Fail closed on unavailable or truncated history. */}
 }
 if(!tasks?.length)throw Error('PLAN_REQUIRED')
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
 let inspections=0,previewed=false
 for(const e of session.snapshotEvents(0)){
  if(e.type==='turn/start'){turns.push('');inspections=0;previewed=false}
  if(e.type==='tool/call'&&e.data?.name==='pirten_inspect')inspections++
  if(e.type==='tool/call'&&e.data?.name==='pirten_plan')previewed=true
  if(e.type==='user/message'&&e.data?.source?.kind==='user'&&turns.length){
    const c=e.data.content
    turns[turns.length-1]+=(typeof c==='string'?c:Array.isArray(c)?c.filter(x=>x?.type==='text').map(x=>x.text).join('\n'):'')
  }
 }
 let lastCancellation=0
 for(let index=0;index<turns.length-1;index++)if(cancelledAfter([turns[index]]))lastCancellation=index+1
 const topic=turns.slice(0,-1).reverse().find(t=>/\bmaa\b|MaaAssistantArknights|明日方舟|换项目|另一个项目/i.test(t))||''
 const request=turns.at(-1)||''
 const ids=[...new Set(request.match(/\bsession-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/gi)||[])]
 if(ids.length&&/修好|排障|修复|诊断|检查|恢复|接续|查看|监控/.test(request)&&['workspace','status','diagnose','recover','result','inspect'].includes(action)){
   if(ids.length!==1)throw Error('AMBIGUOUS_TARGET')
   if(ids[0]!==session.id){
     const target=ownerOf(ctx,ids[0])
     if(!target)throw Error('TARGET_NOT_REGISTERED')
     return {workspace:hash(target.id),session:hash(ids[0]),maintenance:hash(session.id),turn:turns.length,request,inspections,lastCancellation}
   }
 }
 return {workspace:hash(ws.id),session:hash(session.id),turn:turns.length,inspections,previewed,lastCancellation,request:turns.at(-1)||'',
   priorMAA:/\bmaa\b|MaaAssistantArknights|明日方舟/i.test(topic),
   priorFetch:!/(不|别|取消|暂停|禁止|举例|示例|如何|怎么|[?？])/.test(topic)&&/(拉取|同步|更新|获取|克隆)/.test(topic),priorBuild:/(构建工具|编译工具|构建环境|编译环境|工具链)/.test(topic)}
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
const protectedNotice='你是 DSH 主智能体。工作区绑定只增加 Pirten 工具。自主使用全部宿主工具处理日常工作、诊断、修改、测试和维护插件，无需解绑、换预设或交给外部助手。禁止调用 DSH 子智能体。隔离并发由你规划和验收。'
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
      input.args={...input.args,usePlan:undefined,tasks:checkedTasks(exec.agent.session)}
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
   text:({agent})=>needsIsolation(ctx,agent)?protectedNotice+'\n'+rules:''})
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
  writeFileSync(join(dir,'active.json'),JSON.stringify({version:'2.9.5',pid:process.pid,at:Date.now()}))
  return
 }
 registerTools(ctx,ctx.tools)
}
function registerTools(ctx,registry,state){
 const str={type:'string'}
 const job={type:'object',additionalProperties:false,required:['task','files','acceptance'],properties:{task:str,files:{type:'array',items:str},acceptance:str}}
 const parallel={type:'integer',minimum:1,maximum:32,description:'由 DSH 按独立性和负载自主选择本批并发数，可低于任务数。省略则按任务数与当前上限执行。用户指定同时分组时以分组为准。'}
 const topics={type:'array',items:str,minItems:1,maxItems:32}
 const tools={
  inspect:['读取当前隔离 Git 快照，已合并时直接读取本会话的合并提交。tree 列文件，term 筛名称。find 字面检索源码，read 读取相对文件 path。offset 从零开始，next 可续读。仅将结果当证据。分工前集中查入口和调用点，通常 2 至 5 次足够，深入研究留给各项执行者。',{mode:{type:'string',enum:['tree','find','read']},path:str,term:str,offset:{type:'integer',minimum:0}}],
  plan:['不启动代理。传 topics 预检并行复核，或 tasks 检查开发分工和冲突。并发分组时一次传完整清单，按组排序。自行修改冲突后再预检。',{topics,tasks:{type:'array',items:job}}],
  recover:['自主修复中断。inspect 只读诊断。用户在中断后新一轮明确授权继续推进时使用 resume，工具先复测和合并已验收部分，再用新隔离会话接续原任务书中失败项，保留已核实的授权文件草稿。merge 只验证合并，不调用模型。禁止重投整批。',{mode:{type:'string',enum:['inspect','merge','resume']}}],
  diagnose:['自主排障。查真实错误链和每项 Git 现场，校验基线，必要时重验合并结果。不重派或操作账号。',{}],
  workspace:['自动绑定当前工作区和会话，识别已有项目、已审计成果和空白项目，无需填写内部参数。',{}],
  propose:['从零项目第一轮保存需求摘要并向用户确认。不能启动任务。',{summary:str}],
  develop:['按当前用户授权启动独立开发。用户明确要求仅启动未执行的槽位时，单独传 resumeUnstarted=true 继续原 32 项 Rust 测试。无需重复预检。同轮开发预检通过后传 usePlan=true。显式串行分批时只启动首批，验收合并后 progress.action=nextBatch 时单独传 nextBatch=true，不能重复提交旧清单。每项写明具体任务、独占文件、测试验收。未指定分组时，自主决定任务数和并发数，可用 usePlan=true 与 parallel 一起提交。合格了按既定目标拆分新任务，加到32只传新增的互斥任务。自动监看并核对归档。无需传项目编号和用户原文。',{parallel,nextBatch:{type:'boolean'},resumeUnstarted:{type:'boolean'},usePlan:{type:'boolean'},tasks:{type:'array',items:job}}],
  review:['复核已有项目。“派遣两个并发检查”用本工具一次传两个独立 topics，绝不使用 DSH 子智能体。按实际问题拆分 topics，每项独立并发，仅写各自报告。自主选择 parallel。自动监看验收并读回报告。',{topics,parallel}],
  status:['追踪本会话最近任务，无需批次号。assessment.next=report 时先看 progress.action，未获接续许可时按 completion 和 verification 汇报，禁止给缺失交接的项提交判断。普通批次最多等待 30 秒，准备任务传 wait 会在本次工具调用中跟踪至终态。',{wait:{type:'integer',minimum:0,maximum:30}}],
  result:['每页最多六项。仅当 assessment.next=assess 时阅读本页正文，仅给 submitItems 中的任务提交 assessments。空页或缺失正文时禁止提交，包括 uncertain。next=report 时先看 progress.action，已授权的 nextBatch 应直接接续，其他情况按本轮要求汇报，verification 是独立复测证据。items 可指定重读的序号。不能按长度标签判定完成。',{items:{type:'array',items:{type:'integer',minimum:1,maximum:32},maxItems:6},assessments:{type:'array',minItems:1,maxItems:32,items:{type:'object',required:['item','decision','reason'],additionalProperties:false,properties:{item:{type:'integer',minimum:1,maximum:32},decision:{type:'string',enum:['complete','continue','blocked','uncertain']},reason:{type:'string',minLength:6,maxLength:300}}}}}],
  check:['仅在明确要求测试插件时运行隔离回归，默认两项，分阶段插件测试也在本工具内以用户短句合格了、加到32并发继续；用户明确要求 32 并发压测时由工具自动执行 32 项，隔离任务使用 Pirten 高强度。短会话保留成果并暂停扩容，不补投。',{}],
  sync:['自动从本轮用户原话提取一至八个公开 HTTPS 仓库地址，获取固定版本并绑定隔离区。支持 GitHub、GitLab、Gitee 和 #分支或提交。多仓库按 repositories.path 分目录。无链接的 MAA 保留专用构建准备。禁止回退旧版。',{}],
  recycle:['预览本会话可清理范围，用户明确同意后回收已停止容器、隔离副本。保留提交和审计。',{confirm:{type:'boolean'}}]
 }
 for(const [action,[description,properties]] of Object.entries(tools)){
  const dispose=registry.register({name:'pirten_'+action,host:'independent',description,timeoutMs:['sync','status','review','develop','check','recover'].includes(action)?3000000:240000,
   parameters:{type:'object',properties,additionalProperties:false},
   output:{schema:{type:'object',additionalProperties:true},render:(_,value)=>[{type:'text',text:JSON.stringify(value)}]},
   async execute(args,exec){
    try{
      let source
      try{source=contextOf(exec.agent?.ctx?.workspaceRegistry?exec.agent.ctx:ctx,exec,action)}
      catch{source=contextOf(ctx,exec,action)}
      if(action==='develop'&&args.usePlan===true){
        if(args.tasks!==undefined||args.nextBatch||args.resumeUnstarted)throw Error('MIXED_PLAN')
        source.fromPlan=true
        args={...args,usePlan:undefined,tasks:checkedTasks(exec.agent.session)}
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
