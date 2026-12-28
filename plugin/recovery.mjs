import {eligibleLength} from './handoff.mjs'
import {fail} from './safety.mjs'
import {createHash} from 'node:crypto'

const digest=data=>createHash('sha256').update(JSON.stringify(data)).digest('hex')
const blocked=message=>fail('RECOVERY_BLOCKED',message,'保留原批次和现场。核对失败阶段、Git 状态、交接与账号限制，不能重投整批。')
const noChange=new Set(['nonzero_exit','below_18','no_committed_diff','stream_interrupted','audit_review'])
// Recovery is based on execution evidence, never on the wording of the retry.
function cleanFailure(m,head){
 const e=m.error
 return m.gitAudit==='review'&&m.commit===head&&m.changed===0&&m.commitCount===0&&!m.archived&&
   (m.exit===0||m.exit===1)&&m.uncommitted===false&&m.dirtyCount===0&&
   Number.isSafeInteger(m.calls)&&m.calls>0&&m.calls<68&&
   (e?.stage==='audit'&&e.code==='AUDIT_REVIEW'||e?.stage==='worker'&&e.retryable===true)&&
   !m.streamFailure&&!e.status&&!m.secretFindings?.length&&['unknown','continue'].includes(m.completion?.state)&&
   Array.isArray(m.flags)&&m.flags.length>0&&m.flags.every(x=>noChange.has(x)&&x!=='stream_interrupted')
}
export function classify(r,s,manual){
 if(!r.id||r.recycled||r.diverged||r.test||r.review||r.blank||r.ramp||r.supplement||r.extensions?.length||r.repairOf&&!manual||r.successor)
   blocked('此批次不支持再次恢复')
 if(s.status!=='needs_review'||s.error||s.telemetry==='unavailable'||s.pause?.reason!=='audit_review'||!s.jobs?.length)
   blocked('任务未稳定或缺少待复核的执行记录')
 const accepted=[],failed=[],drafts=[]
 for(const m of s.jobs){
   if(m.notStarted===true&&m.exit==null&&!m.error&&!m.running&&!m.sealed&&!m.commit&&!m.calls&&!m.sessions&&
      !m.uncommitted&&!m.dirtyCount&&!m.outside&&!m.archived&&!m.providerDenied&&!m.cleanupError&&!m.executionError&&
      (manual?manual.unstarted?.includes(m.slot):m.flags?.length===1&&m.flags[0]==='not_started')){
     failed.push(m.slot)
     continue
   }
   const draft=m.uncommitted===true&&Number.isInteger(m.dirtyCount)&&m.dirtyCount>0&&m.completion?.source==='worker'&&m.completion.state==='continue'
   if(!m.sealed||!m.rulesVerified||!m.gitVerified||!m.pirtenModelMatched||!m.highEffort||m.sessions!==1||
      m.providerDenied||m.cleanupError||m.executionError||m.secretFindings?.length||m.outside!==0||!draft&&(m.uncommitted!==false||m.dirtyCount!==0)||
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
   }else if(cleanFailure(m,r.head)){
     failed.push(m.slot)
   }else blocked('未能核实失败现场、草稿或执行状态，保留该批次待检查')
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
 if(items.accepted.length&&r.maa&&(!r.kit||r.kit!==scope.kit||!tasks.filter(t=>items.accepted.includes(t.slot)).every(t=>t.owned_files.length===1&&/^src\/Rust\/inference_trial\/[a-z0-9_]+\.rs$/.test(t.owned_files[0]))))
   blocked('缺少该项目部分合并所需的联合验证程序')
 if(r.published&&(!r.partial||r.partial.key!==items.key||r.partial.head!==r.next?.head||!(r.partial.tests?.ok||!r.maa&&r.partial.tests?.kind==='git-audit'&&
     r.partial.tests.revision===r.next.head&&r.partial.tests.ran===false)||
     r.partial.count!==items.accepted.length))blocked('部分合并凭证不一致')
 if(manual?.root){
   if(!tasks.every(t=>t.owned_files.every(f=>f.startsWith(manual.root+'/'))&&t.owned_files.some(f=>f.startsWith(manual.root+'/tests/test_')&&f.endsWith('.py'))))
     blocked('无法确认独占草稿与同一项目的联合测试范围')
 }
 const pending=tasks.filter(t=>items.failed.includes(t.slot))
 return {...items,pending,files:pending.flatMap(t=>t.owned_files)}
}

export function checkRecoveryRequest(ctx,r,selected,active,plan,head){
 if(!Number.isSafeInteger(r.dispatchedTurn)||(!ctx.maintenance&&(ctx.turn<=r.dispatchedTurn||ctx.lastCancellation>=r.dispatchedTurn)))blocked('需要中断之后新的开发授权，不能在原轮次复投')
 if(head!==(r.published?r.next.head:r.head))fail('STALE_BASE','工作区基线变化，请重新核对差异和独占文件')
 if(active.account!==plan.scope.account||active.provider!==plan.scope.provider)fail('ACCOUNT_CHANGED','账号已变化，禁止跨账号接续')
 if(selected.failed.length>active.limit)fail('GROUP_CAPACITY','当前并发上限不足以恢复全部失败项')
 const jobs=ctx.args?.tasks
 if(jobs!==undefined&&JSON.stringify(jobs.map(t=>t.files))!==JSON.stringify(selected.pending.map(t=>t.owned_files)))
   fail('RECOVERY_SCOPE','仅允许接续已核验的中断项','使用 pirten_recover 的 inspect 模式查看待接续文件，再使用 resume 模式沿用原任务')
}

export const emergencyRepairHint='请改用同一会话的紧急修复入口：node plugin/emergency.mjs inspect 批次前缀 槽位 核对现场，node plugin/emergency.mjs run 批次前缀 槽位 在原会话续跑，或在控制面板「封存会话紧急修复」操作。'
export function shortOriginal(s){
 return s.jobs?.some(m=>!m.notStarted&&(!Number.isSafeInteger(m.calls)||m.calls<18||m.lengthState==='short'||m.lengthState==='unknown'))
}
export function describeRecovery(r,s){
 if(!r.id||s.status!=='needs_review'||s.pause?.reason!=='audit_review')return
 if(r.repairOf&&!r.maa&&!shortOriginal(s))return {requiresInspection:true,next:'pirten_recover(mode=inspect) 可核对上批接续记录与未启动项。'}
 try{
   const items=classify(r,s)
   if(shortOriginal(s))return {blocked:true,failed:items.failed.map(slot=>Number(slot.slice(4))),code:'ORIGINAL_SESSION_REQUIRED',next:'短会话不能转新会话。仅核实原会话可否接续真实未完成工作。禁止自动改派。'+emergencyRepairHint}
   return {drafts:items.drafts.length,accepted:items.accepted.length,failed:items.failed.map(slot=>Number(slot.slice(4))),
     published:r.partial?.count||0,tests:r.partial?.tests,
     next:'pirten_recover 可检查失败文件、合并已验收成果或接续未完成项。'}
 }catch(e){return {blocked:true,code:e.code,next:e.message}}
}
