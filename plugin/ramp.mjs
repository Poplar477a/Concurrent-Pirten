import {needsAssessment} from './handoff.mjs'
import {createHash} from 'node:crypto'
import {validateExpansion} from './parallel-intent.mjs'
import {fail} from './safety.mjs'

const hash=s=>createHash('sha256').update(s).digest('hex')
export function rampRequest(args={}){
 const {stage:type,target}=args
 if(type===undefined&&target===undefined)return null
 if(!['pilot','approve','expand'].includes(type)||type==='approve'&&target!==undefined||
    type!=='approve'&&(!Number.isSafeInteger(target)||target<2||target>32))fail('INVALID_STAGE','试跑和扩容需提供目标并发数，批准试跑沿用原目标')
 return {type,target}
}
export function audited(s,count){
 return s.status==='finished'&&!s.pause&&!s.error&&s.telemetry!=='unavailable'&&count>0&&s.jobs?.length===count&&
  s.jobs.every(m=>m.exit===0&&m.gitAudit==='verified'&&m.sealed&&m.archived&&!m.outside&&!m.providerDenied&&!m.uncommitted)
}
export function rampView(r,s){
 const v=r.ramp
 if(!v)return {}
 const blocked=s.error||s.pause||s.telemetry==='unavailable'||s.jobs?.some(j=>j.providerDenied||j.outside||j.gitAudit==='review'||j.exit>0)
 const lengthBlocked=s.jobs?.some(m=>m.lengthState&&m.lengthState!=='ready')
 const needsRead=s.jobs?.some(needsAssessment)
 const passed=audited(s,v.count)&&!lengthBlocked&&!needsRead
 return {stage:v.stage,target:v.target,planned:v.count,acceptedPilot:v.stage==='main',readyForApproval:v.stage==='pilot'&&passed,
  next:r.published?'已合并，按 completion 分开汇报有正文的判断与历史未知项':needsRead?(s.assessment?.guidance||'使用 pirten_result 核对交接正文，未核验前不扩容'):lengthBlocked?'调用长度未达本地标准或需要交接，保留成果，不扩容、不补投':blocked?'保留成果且不扩容，核对首个异常':v.stage==='pilot'?(passed?'试跑结束，等待用户确认合格，不能自行认定平台通过':'只监看试跑，不提前启动后续任务'):passed?'核对归档及合并结果，汇报已验收范围':'后台执行中，允许按明确新要求仅补充独立任务'}
}
// IO owns the workspace mutex, account policy, plan validation and durable records.
export async function stageWork(ctx,r,io){
 const intent=rampRequest(ctx.args)
 if(!intent||!['check','develop'].includes(ctx.action))return null
 const test=ctx.action==='check'

 if(test!==!!r.test||r.recycled||r.diverged||r.blank)fail('SCOPE_CHANGED','当前项目不符合分阶段派发条件')
 const prev=r.ramp
 if(r.successor||prev&&ctx.turn<=prev.turn)return {status:'registered',dispatched:false,stage:prev?.stage,target:prev?.target}
 let stage,prior=[],origin=r,base=null,offset=0,capacity,goal=intent.target
 if(intent.type==='pilot'){
   if(prev||r.id)fail('PILOT_EXISTS','已登记过该任务，检查原有结果')
   stage='pilot';capacity=2
 }else{
   if(prev&&ctx.lastCancellation>=prev.turn)fail('CANCELLED','先前计划已被用户停止或更改，不恢复旧任务')
   if(!prev||!r.id)fail('NO_PILOT','没有本对话已登记的试跑，不能从简短回复推测新的授权')
   if(prev.stage==='main'&&intent.type==='approve')return {status:'registered',dispatched:false,stage:'main',target:prev.target}
   if(intent.type==='expand'&&(prev.stage!=='main'||goal<=prev.count))return {status:'unchanged',dispatched:false,target:prev.target}
   const s=await io.summary(r)
   if(s.jobs?.some(m=>m.lengthState&&m.lengthState!=='ready'))fail('LENGTH_BLOCKED','调用长度未达标或需交接，保留已验证成果，暂停扩容')
   if(s.jobs?.some(needsAssessment))fail('HANDOFF_PENDING','交接尚未确认完成，暂停扩容',s.assessment?.guidance)
   const plan=await io.load(r)
   if(plan.scope.account!==io.account||plan.scope.provider!==io.provider)fail('ACCOUNT_CHANGED','原任务与当前账号不一致，保留已有进度')
   stage='main'
   if(intent.type==='approve'){
     if(prev.stage!=='pilot'||!audited(s,prev.count))fail('PILOT_NOT_VERIFIED','试跑尚未全部通过 Git 和执行审计，不启动下一批')
     goal=prev.target
     capacity=goal
     base=await io.merge(r,s)
     const sid=hash('next:'+r.session+':'+r.id+':'+ctx.turn)
     origin={workspace:r.workspace,session:sid,project:'zone-'+sid.slice(0,28),head:base.head,previousJob:r.id,
       test:r.test,blank:false,kit:r.kit,maa:r.maa}
   }else{
     if(r.supplement&&!r.supplement.extension||!['pending','finished'].includes(s.status)||s.pause||s.error||s.telemetry==='unavailable'||
        s.jobs?.some(m=>m.error||m.outside||m.gitAudit==='review'||m.exit>0||m.providerDenied||m.notStarted))fail('EXPANSION_BLOCKED','原批次已发布、存在异常或已扩容，不重复派发')
     prior=[...plan.w.tasks]
     for(const extra of [...(r.extensions||[]),...(r.supplement?[r.supplement]:[])]){
       const saved=await io.load(r,extra.id)
       if(saved.scope.account!==io.account||saved.scope.provider!==io.provider)fail('ACCOUNT_CHANGED','在途任务归属变化')
       prior.push(...saved.w.tasks)
     }
     offset=prior.length
     if(offset!==prev.count)fail('PLAN_CHANGED','在途计划不一致')
     capacity=goal-offset
   }
 }
 const allowance=Math.min(capacity,io.limit-offset)
 if(allowance<1)fail('LIMIT_REACHED','当前面板上限没有新增容量，保留原任务')
 const list=await io.jobs(stage,offset,allowance)
 if(!Array.isArray(list)||!list.length)fail('TASK_REQUIRED','需按原业务目标拆出可独立验证的任务，不能以并发数量代替业务需求')
 if(list.length>allowance)fail('FANOUT','新增任务超出本次余量','缩小任务清单，不改账号或并发设置')
 const w=io.plan(origin.project,list)
 w.tasks.forEach((t,i)=>{t.slot='task'+(offset+i+1)})
 validateExpansion(prior,w.tasks,allowance)
 io.compile({...w,parallel:offset+w.tasks.length,tasks:prior.concat(w.tasks)})
 if(base)await io.open(origin,base)
 const {id}=await io.submit(w,origin,{stage,goal,turn:ctx.turn,prior:r.id})
 if(offset&&origin.published){
   origin.originHead=origin.next.head
   origin.previousPublication=origin.next
   delete origin.published
   delete origin.next
 }
 if(offset&&origin.supplement)origin.extensions=[...(origin.extensions||[]),origin.supplement]
 if(offset)origin.supplement={id,slots:w.tasks.map(t=>t.slot),extension:true}
 else origin.id=id
 origin.ramp={stage,count:offset+w.tasks.length,target:goal,turn:ctx.turn}
 origin.dispatchedTurn=ctx.turn
 origin.requestHash=hash(ctx.request.trim())
 await io.save(origin)
 if(base){
   r.successor={session:origin.session,turn:ctx.turn}
   await io.save(r)
 }
 return {status:'queued',stage,target:goal,jobs:w.tasks.length,previous:offset,planned:origin.ramp.count,
  effectiveLimit:io.limit,background:stage==='main',next:stage==='pilot'?'跟踪试跑并核对审计，不自动升档':'已启动独立任务并在后台监看，保持对话可用。汇报本次增量与原有任务，不能把计划当成实际峰值'}
}
