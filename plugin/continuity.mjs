import {createHash} from 'node:crypto'
import {eligibleLength} from './handoff.mjs'
import {touches,replan} from './baseline.mjs'
import {groupLayout,fileWaves,compileSeries} from './mediation.mjs'
import {validateExpansion} from './parallel-intent.mjs'
import {fail} from './safety.mjs'

const hash=s=>createHash('sha256').update(s).digest('hex')
const isSha=v=>typeof v==='string'&&/^[0-9a-f]{64}$/.test(v)
export function batchEvidence(jobs){
 if(!Array.isArray(jobs)||!jobs.length||!jobs.every(m=>m&&isSha(m.patchSha256)))return null
 const rows=jobs.map(m=>[m.slot??null,m.patchSha256]).sort((a,b)=>{
   const x=a[0]===null?'':String(a[0]),y=b[0]===null?'':String(b[0])
   return x<y?-1:x>y?1:0
 })
 return hash(JSON.stringify(rows))
}
const uniqueGoal=t=>hash(t.task.normalize('NFKC').replace(/\s+/g,'').toLowerCase())
const scopeFor=f=>[f.slice(0,f.lastIndexOf('/')+1),f.split('.').at(-1)].join('|')
const compact=t=>({task:uniqueGoal(t),owned_files:t.owned_files})
export function seriesPolicy(args,r){
 if(r.blank||r.ramp||r.test||r.recycled||r.diverged)return null
 const {group,batchSize}=args
 if(group&&batchSize!==undefined)fail('GROUP_CONFLICT','分组并发与串行分批参数冲突')
 if(group)groupLayout(group,1,32)
 if(batchSize!==undefined&&(!Number.isSafeInteger(batchSize)||batchSize<1||batchSize>32))fail('FANOUT','批次大小应在 1 到 32 之间')
 if(!group&&!batchSize&&!args.tasks?.length)return null
 return {width:group?group.size*group.groups:batchSize??32,total:32,batches:32,...(group?{group}:{})}
}

export function requireSettled(r,s,head){
 if(!r.id||r.test||r.blank||r.review||r.ramp||r.recycled||r.diverged||r.supplement||r.extensions?.length)
    fail('SERIES_MODE','该批次不允许普通开发接续','沿用原测试、复核或恢复流程，不改变工作类型')
 if(!s?.jobs?.length||s.status!=='finished'||s.pause||s.error||s.telemetry==='unavailable'||
    !s.jobs.every(m=>m.exit===0&&m.sealed&&m.archived&&m.gitAudit==='verified'&&!m.outside&&!m.uncommitted&&!m.providerDenied&&!m.error&&!m.cleanupError&&m.rulesVerified===true))
    fail('PREVIOUS_UNSETTLED','上一批仍在执行或存在异常','核对原批次状态和审计，禁止复投')
 if(s.jobs.some(m=>m.completion?.source!=='worker'||m.completion.state!=='complete'))
    fail('ASSESSMENT_REQUIRED','上一批尚未逐项确认完成','按 assessment.next 核对交接并处理未完成项，不能强行通过')
 if(s.jobs.some(m=>!eligibleLength(m)))
    fail('SERIES_BUDGET','上一批触发调用预算保护，暂停新增派发','保留真实交付结论，不补投')
 if(!r.published||!r.next||r.next.head!==head||!head||head===r.head)
    fail('STALE_BASE','当前工作区与上批合并版本不一致','先核对工作区最新基线，禁止从过期版本继续')
}

export function continuedRequest(ctx,r){
 const same=r.dispatchedTurn===ctx.turn
 const pinned=r.requestHash===hash(ctx.request.trim())
 if(same&&!pinned)fail('REQUEST_CHANGED','当前请求发生变化，不能沿用本轮授权')
 if(ctx.turn<r.dispatchedTurn||ctx.lastCancellation>=r.dispatchedTurn)
    fail('CANCELLED','原计划已被暂停或变更，不自动恢复')
 return same||pinned||!!ctx.args?.nextBatch
}

// All task text stays in the isolated plan vault. Only progress counts go to the host.
export function makeBatch({ctx,r,active,previous,policy,jobs,compilePlan,changes=[],rechecked=false,newTurn=false,linkedId=null,previousEvidence}){
 const queue=previous?.scope?.sequence
 if(previous){
   if(previous.scope.account!==active.account||previous.scope.provider!==active.provider||
      !previous.scope.native||previous.scope.channel!=='pirten'||previous.scope.mode!=='implement')
      fail('ACCOUNT_CHANGED','接续账号或任务类型发生变化，不自动切换')
   if(!newTurn&&queue&&(!policy?.group||ctx.args?.nextBatch))policy=queue.policy
 }
 if(!policy)fail('NO_SERIES','没有连续开发授权','仅汇报本批结果，不重复派发')
 const affected=queue?.remaining?.some(t=>touches(changes,t.files))
 if(ctx.args?.nextBatch){
   if(affected)replan(changes,queue.remaining)
   if(jobs!==undefined||ctx.args?.usePlan||ctx.args?.resumeUnstarted)fail('MIXED_PLAN','接续清单请单独使用 nextBatch')
   if(!queue?.remaining.length)fail('NO_REMAINING','原清单没有待派发任务','汇报已有进度，不重复派发')
   jobs=queue.remaining
 }else if(queue?.remaining.length){
   // On recheck a job already satisfied externally may be omitted, never added.
   const key=t=>JSON.stringify(queue.ordered?[t.task,t.files,t.acceptance]:t.files)
   if(queue.ordered&&Array.isArray(jobs)){
     const selected=new Set(jobs.map(key))
     const ordered=queue.remaining.map(key).filter(k=>selected.has(k))
     if(JSON.stringify(ordered)!==JSON.stringify(jobs.map(key)))
       fail('PLAN_PINNED','依赖顺序或任务内容变化','核对原清单并保留未完成的原任务')
   }
   const pinned=new Set(queue.remaining.map(key))
   const included=new Set((Array.isArray(jobs)?jobs:[]).map(key))
   if(!affected||!rechecked||!included.size||[...included].some(k=>!pinned.has(k))||
      queue.remaining.some(t=>!included.has(key(t))&&!touches(changes,t.files)))
     fail('PLAN_PINNED','仍有已经预检的任务清单',affected?'重新核对剩余清单的原文件范围，禁止替换或扩大范围':'单独使用 pirten_develop(nextBatch=true)，不要重建清单')
 }else if(!newTurn&&queue?.fixed)fail('PLAN_EXHAUSTED','原计划已用完，不追加任务')
 if(!Array.isArray(jobs)||!jobs.length)fail('TASK_REQUIRED','请先预检实际开发任务')
 const history=previous?[...(queue?.prior||[]),...previous.w.tasks.map(compact)]:[]
 // Only invalidate tasks whose entire target set changed outside this conversation.
 // Retain their cost against the grant, even when they now need further work.
 const prior=history.map(t=>!t.retired&&t.owned_files.every(f=>touches(changes,[f]))?{...t,retired:true}:t)
 const batch=previous&&!newTurn?(queue?.batch||1)+1:1
 const limit=Math.min(active.limit,policy.width)
 if(newTurn){
   const proposed=compileSeries(r.project,jobs,compilePlan,fileWaves(jobs,limit)).map(compact)
   // Old work constrains replay, but does not consume the new turn's capacity.
   for(const old of prior.filter(t=>!t.retired))for(const job of proposed)validateExpansion([old],[job],1)
   return makeBatch({ctx,r,active,policy,jobs,compilePlan,changes,rechecked,previous:null,newTurn:false,linkedId:r.id})
 }
 const layout=policy.group?groupLayout(policy.group,jobs.length,active.limit):undefined
 if(layout&&jobs.length>limit)fail('GROUP_CAPACITY','一次派发的任务超过当前并发上限','保留原分组，按实际可用额度核对并发，不自动改为串行或切换账号')
 if(!Number.isInteger(limit)||limit<1||prior.length+jobs.length>policy.total||batch>policy.batches)
    fail('FANOUT','超出本轮任务总数或批次数限制','保持原范围并汇报已完成工作')
 const schedule=fileWaves(jobs,limit)
 if(layout&&schedule.dependencies.length)fail('PLAN_OVERLAP','同时启动的分组不能共享写入文件','由主控合并相关任务或重新划分独占文件')
 const proposed=compileSeries(r.project,jobs,compilePlan,schedule)
 if(!rechecked&&proposed.some(t=>touches(changes,t.owned_files)))replan(changes,jobs)
 const frozen=!!queue?.ordered&&!!queue.remaining?.length&&(!!ctx.args?.nextBatch||affected&&rechecked)
 const historyLive=prior.filter(t=>!t.retired)
 if(!frozen&&schedule.dependencies.length)
   for(const t of proposed)validateExpansion(historyLive,[compact(t)],policy.total-prior.length)
 validateExpansion(historyLive,proposed.map(compact),policy.total-prior.length,frozen||schedule.dependencies.length>0)
 if(previous&&!ctx.args?.nextBatch&&!queue?.remaining?.length){
   const scopes=new Set(queue?.scopes||previous.w.tasks.flatMap(t=>t.owned_files.map(scopeFor)))
   if(proposed.some(t=>t.owned_files.some(f=>!scopes.has(scopeFor(f)))))
     fail('SERIES_SCOPE','补充分工超出本轮已登记的目录或文件类型','保留已合并成果，不自行扩大范围')
 }
 const first=new Set(schedule.waves[0])
 const current=jobs.filter((_,i)=>first.has(i)),remaining=jobs.filter((_,i)=>!first.has(i)).map(({task,files,acceptance})=>({task,files,acceptance}))
 const fixed=!!layout||!!queue?.fixed||remaining.length>0||prior.length+jobs.length===policy.total||batch===policy.batches
 const scopes=queue?.scopes||[...new Set((previous?.w.tasks||proposed).flatMap(t=>t.owned_files.map(scopeFor)))]
 if(schedule.waves.length>policy.batches-batch+1)fail('FANOUT','剩余任务超过可用批次的容量')
 const sequence={ordered:frozen||schedule.dependencies.length>0,policy:layout?{...policy,group:{size:layout.size,groups:layout.groups}}:policy,prior,remaining,batch,fixed,scopes}
 const progress={...(isSha(previousEvidence)?{evidenceBefore:previousEvidence}:{}),...(layout?{layout}:{}),batch,previous:prior.length,size:current.length,remaining:remaining.length,
    total:prior.length+jobs.length,limit,fixed,dependencies:schedule.dependencies,currentItems:[...first].map(i=>i+1)}
 return {current,sequence,progress,layout,previousId:previous?r.id:linkedId,account:active.account,provider:active.provider}
}
export function progressView(r,s){
 const p=r.progress
 if(!p)return
 let done=false
 try{
   requireSettled(r,s,r.next?.head)
   done=s.jobs.length===p.size
 }catch{/* A blocked handoff must never advertise an actionable next batch. */}
 let action=!done?'hold':p.remaining?'nextBatch':p.fixed?'done':'checkScope'
 let noProgress=null
 if(action==='nextBatch'){
   const jobs=Array.isArray(s.jobs)?s.jobs:[]
   if(jobs.length&&(jobs.every(m=>m?.commitCount===0)||jobs.every(m=>m?.changed===0)))noProgress='NO_COMMITS'
   else if(isSha(p.evidenceBefore)&&batchEvidence(jobs)===p.evidenceBefore)noProgress='SAME_EVIDENCE'
   if(noProgress)action='hold'
 }
 const guidance=noProgress==='NO_COMMITS'?
   '上一批没有产生任何新提交，已停止自动接续。可从交接正文和审计记录定位原因。':
   noProgress==='SAME_EVIDENCE'?
   '上一批的补丁证据与上一轮完全相同，没有产生新的改动，已停止自动接续。可从交接正文和审计记录定位原因。':
   action==='nextBatch'?'上一批已验收合并。pirten_develop(nextBatch=true) 可接续剩余清单。':
   action==='hold'?'先核对本批执行、交接、预算和合并状态。未满足条件不能启动后续任务。':
   action==='done'?'本轮清单已经处理完毕，汇报全部批次。':'如本轮授权还有明确的独立工作，仅预检剩余文件并接续。完成即汇报。'
 return {...p,merged:p.previous+(r.partial?.count??(r.published?p.size:0)),action,...(noProgress?{noProgress}:{}),guidance}
}
