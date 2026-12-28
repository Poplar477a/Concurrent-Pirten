import {eligibleLength} from './handoff.mjs'
import {fail} from './safety.mjs'
import {createHash} from 'node:crypto'

const digest=data=>createHash('sha256').update(JSON.stringify(data)).digest('hex')
const blocked=message=>fail('RECOVERY_BLOCKED',message,'保留原批次和现场。核对失败阶段、Git 状态、交接与账号限制，不能重投整批。')
const noChange=new Set(['nonzero_exit','below_18','no_committed_diff','stream_interrupted','audit_review'])
export function classify(r,s,manual){
 if(!r.id||r.recycled||r.diverged||r.test||r.review||r.blank||r.ramp||r.supplement||r.extensions?.length||r.repairOf&&!manual||r.successor)
   blocked('此批次不支持再次恢复')
 if(s.status!=='needs_review'||s.error||s.telemetry==='unavailable'||s.pause?.reason!=='audit_review'||!s.jobs?.length)
   blocked('任务未稳定或不属于可恢复的响应流中断')
 const accepted=[],failed=[],drafts=[]
 for(const m of s.jobs){
   if(manual?.unstarted?.includes(m.slot)&&m.notStarted&&m.exit==null&&!m.error&&!m.running&&!m.sealed&&!m.commit&&!m.calls){
     failed.push(m.slot)
     continue
   }
   const draft=m.uncommitted===true&&Number.isInteger(m.dirtyCount)&&m.dirtyCount>0&&m.completion?.source==='worker'&&m.completion.state==='continue'
   if(!m.sealed||!m.rulesVerified||!m.gitVerified||!m.pirtenModelMatched||!m.highEffort||m.sessions!==1||
      m.providerDenied||m.cleanupError||m.executionError||m.outside!==0||!draft&&(m.uncommitted!==false||m.dirtyCount!==0)||
      m.readError||m.malformedRecords||m.notStarted||m.running||m.governor==='stop'||m.governor==='invalid')
      blocked('存在未封存、未核实、越界、限流或无法验证的改动')
   if(m.exit===0&&m.archived&&m.gitAudit==='verified'&&!m.error&&m.completion?.source==='worker'&&m.completion.state==='complete'&&eligibleLength(m)){
     accepted.push(m.slot)
   }else if(m.exit===1&&m.gitAudit==='review'&&m.error?.code==='STREAM_INTERRUPTED'&&m.error.stage==='transport'&&
      m.streamFailure&&m.flags?.includes('stream_interrupted')&&m.flags.every(x=>noChange.has(x)||draft&&x==='dirty')&&
      Number.isSafeInteger(m.calls)&&m.calls>0&&m.calls<68&&m.commit===r.head&&m.changed===0&&m.commitCount===0&&!m.archived&&
      (draft||m.completion?.state==='unknown')){
     if(draft)drafts.push(m.slot)
     failed.push(m.slot)
   }else blocked('只接续无提交且无改动或具备经核验草稿的传输中断项。其余各项需完成交接与审计')
 }
 if(!failed.includes(s.pause.slot))blocked('暂停原因与失败记录不匹配')
 return {accepted,failed,drafts,key:digest([r.id,r.head,s.jobs.map(m=>[m.slot,m.exit,m.commit,m.completion?.state,m.calls]).sort()])}
}

export function selection(r,s,plan,manual){
 if(manual&&(!r.repairOf||r.repairOf!==plan.scope.repairOf||r.previousJob!==r.repairOf||manual.batch!==r.id||
   JSON.stringify(r.repairedItems)!==JSON.stringify(plan.scope.repairedItems)))blocked('缺少前一批接手凭证')
 const items=classify(r,s,manual)
 const tasks=plan.w.tasks,scope=plan.scope
 if(!scope.native||scope.test||scope.mode!=='implement'||scope.recoveryOf||scope.repairOf&&!manual||scope.channel!=='pirten'||
    tasks.length!==s.jobs.length||new Set(s.jobs.map(m=>m.slot)).size!==tasks.length||
    tasks.some(t=>!s.jobs.some(m=>m.slot===t.slot)))blocked('原计划与执行清单不一致')
 if(items.accepted.length&&!manual&&(!r.maa||!r.kit||r.kit!==scope.kit||!tasks.filter(t=>items.accepted.includes(t.slot)).every(t=>t.owned_files.length===1&&/^src\/Rust\/inference_trial\/[a-z0-9_]+\.rs$/.test(t.owned_files[0]))))
   blocked('缺少该项目部分合并所需的联合验证程序')
 if(r.published&&(!r.partial||r.partial.key!==items.key||r.partial.head!==r.next?.head||!r.partial.tests?.ok||
     r.partial.count!==items.accepted.length))blocked('部分合并凭证不一致')
 if(manual){
   if(!items.accepted.length||!items.drafts.length||!items.drafts.includes(s.pause.slot)||
     !tasks.every(t=>t.owned_files.every(f=>f.startsWith(manual.root+'/'))&&t.owned_files.some(f=>f.startsWith(manual.root+'/tests/test_')&&f.endsWith('.py'))))
     blocked('无法确认独占草稿与同一项目的联合测试范围')
 }
 const pending=tasks.filter(t=>items.failed.includes(t.slot))
 return {...items,pending,files:pending.flatMap(t=>t.owned_files)}
}

export function checkRecoveryRequest(ctx,r,selected,active,plan,head){
 if(!Number.isSafeInteger(r.dispatchedTurn)||(!ctx.maintenance&&(ctx.turn<=r.dispatchedTurn||ctx.lastCancellation>=r.dispatchedTurn&&
   !/明确授权|重新授权|准许修改|授权恢复/.test(ctx.request))))blocked('需要中断之后新的开发授权，不能在原轮次复投')
 if(ctx.action==='recover'&&ctx.args?.mode==='resume'&&/(只|仅)(?:验证并|复测并)?合并/.test(ctx.request))
   fail('STATUS_ONLY','本轮仅允许合并')
 if(!/(继续推进|继续执行|接续|修复|修好|恢复开发|重新开发|恢复失败|重试失败|合并开始下一轮|合并并继续)/.test(ctx.request)||
   /只查|只看|仅看|只读|监控|只汇报|仅汇报|不再|暂停|取消|不要|不允许|不调用|不派发|禁止|[?？]/.test(ctx.request))
   fail('STATUS_ONLY','本轮只允许查询，保留中断现场')
 if(head!==(r.published?r.next.head:r.head))fail('STALE_BASE','工作区基线变化，请重新核对差异和独占文件')
 if(active.account!==plan.scope.account||active.provider!==plan.scope.provider)fail('ACCOUNT_CHANGED','账号已变化，禁止跨账号接续')
 if(selected.failed.length>active.limit)fail('GROUP_CAPACITY','当前并发上限不足以恢复全部失败项')
 const jobs=ctx.args?.tasks
 if(jobs!==undefined&&JSON.stringify(jobs.map(t=>t.files))!==JSON.stringify(selected.pending.map(t=>t.owned_files)))
   fail('RECOVERY_SCOPE','仅允许接续已核验的中断项','使用 pirten_recover 的 inspect 模式查看待接续文件，再使用 resume 模式沿用原任务')
}

export function shortOriginal(s){
 return s.jobs?.some(m=>!m.notStarted&&(!Number.isSafeInteger(m.calls)||m.calls<18||m.lengthState==='short'||m.lengthState==='unknown'))
}
export function describeRecovery(r,s){
 if(!r.id||s.status!=='needs_review'||!s.jobs?.some(m=>m.error?.code==='STREAM_INTERRUPTED'))return
 try{
   const items=classify(r,s)
   if(shortOriginal(s))return {blocked:true,failed:items.failed.map(slot=>Number(slot.slice(4))),code:'ORIGINAL_SESSION_REQUIRED',next:'短会话不能转新会话。仅核实原会话可否接续真实未完成工作。禁止自动改派。'}
   return {drafts:items.drafts.length,accepted:items.accepted.length,failed:items.failed.map(slot=>Number(slot.slice(4))),
     published:r.partial?.count||0,tests:r.partial?.tests,
     next:'先调用 pirten_recover(mode=inspect) 核对失败文件。本轮用户在中断后明确授权继续开发，才能用 mode=resume 验证、合并并接续失败项。仅检查时汇报现状。'}
 }catch(e){return {blocked:true,code:e.code,next:e.message}}
}
