import {unsafe} from './core.mjs'
import {draftProof} from './draft.mjs'
import {selection,checkRecoveryRequest,describeRecovery,shortOriginal,emergencyRepairHint} from './recovery.mjs'
import {rustAcceptance} from './rust-acceptance.mjs'
import {publicationChain,compareChain,touches,stale,replan} from './baseline.mjs'
import {requireTransport,transportState} from './transport.mjs'
import {seriesPolicy,requireSettled,continuedRequest,makeBatch,progressView,batchEvidence} from './continuity.mjs'
import {offlineEvidence,projectEvidence} from './verification.mjs'
import {assessmentPlan,needsAssessment,completionCounts,reviewRows,handoffPage} from './handoff.mjs'
import {dispatchWidth,groupLayout,reviews,preflight,evidence,diagnosis,overview,snapshotView} from './mediation.mjs'
import fs from 'node:fs'
import {join} from 'node:path'
import {homedir} from 'node:os'
import {createHash,randomUUID} from 'node:crypto'
import {setTimeout as sleep} from 'node:timers/promises'
import {wave,compile,digest,start,status,bindAccount,registered} from './core.mjs'
import {savePlan,loadPlan,inspect,docker,vault,input} from './isolation.mjs'
import {collectAudited,runAcceptance,verifyPythonCandidate,verifyProject} from './acceptance.mjs'
import {sourceOptions,publicSources} from './intent.mjs'
import {launchSource,readSync,showSync} from './source-job.mjs'
import {fault,fail,redact} from './safety.mjs'
import {readZone,readZoneReference,readOutcome,readFinal,validateStoredPlan} from './state.mjs'
import {policy} from './limits.mjs'
import {operatorPause,cooldown,removeVerified} from './lifecycle.mjs'
import {finishPending} from './unstarted.mjs'
import {sourcesFor,nextJobs} from './inherit.mjs'
import {rampRequest,rampView,stageWork,audited} from './ramp.mjs'
import {stress,checkSize} from './stress.mjs'
import {checks,seed} from './selfcheck.mjs'
const state=join(homedir(),'.dsh/state/pirten')
const hash=s=>createHash('sha256').update(s).digest('hex')
const read=f=>JSON.parse(fs.readFileSync(f,'utf8'))
function save(file,data){
 const tmp=file+'.'+randomUUID()
 fs.writeFileSync(tmp,JSON.stringify(data),{flag:'wx'})
 fs.renameSync(tmp,file)
}
const code=fs.readFileSync(new URL('./zone.py',import.meta.url),'utf8')
async function zone(op,r,src={}){
 return JSON.parse(await docker('exec',await inspect(vault),'python3','-I','-B','-c',code,op,r.workspace,r.session,r.project,src.source||'',src.head||r.head||''))
}
const taskRules='请先核对现有源码、测试入口与实际依赖，再依据任务逐项验证。只在列出的独占文件中新增或修改，保持相邻模块的既有公开接口和默认行为。使用本地可用的工具完成正常路径、边界条件与异常输入的离线验证。记录具体测试命令和实际结果，说明未验证事项。出现与授权范围冲突的情况立即停止。完成时核对改动文件，确保没有临时产物或无关修改，通过验证后仅提交指定文件并汇报结论。'
export function planTasks(project,jobs){
 const w=wave.parse({project,parallel:jobs.length,tasks:jobs.map(({task,files,acceptance,estimated_turns=24},i)=>{
 if(typeof task!=='string'||task.trim().length<10)fail('TASK_REQUIRED','任务缺少具体目标')
 if(/[\w.+-]+@[\w.-]+\.\w+|\b1[3-9]\d{9}\b|\b[\w-]{48,}\b/.test(task+acceptance))fail('PRIVACY','请先移除潜在个人信息或长标识')
 return {slot:'task'+(i+1),estimated_turns,owned_files:files,task:task+'\n'+taskRules,acceptance}
 })})
 compile(w)
 return w
}
export function authorize(action,request,turn,r={},n){
 if(!request?.trim())fail('NO_AUTHORITY','缺少用户消息')
 const state=r??{}
 const blank=!!state.blank
 // Only structured state and numeric budget limits remain hard failures.
 if(action==='recycle'&&(!state.preview||turn!==state.preview+1))
   fail('PREVIEW_REQUIRED','需先预览，再单独确认回收')
 if(action==='develop'&&blank&&(!state.proposal||turn!==state.proposal.turn+1))
   fail('CONFIRM_REQUIRED','先分析新项目需求，下一轮由用户主动确认方案')
 if(['develop','review'].includes(action)&&n>Math.min(32,blank?state.proposal?.ceiling??32:32)){
   fail('FANOUT','超过本轮任务预算','合并重复范围并按自然边界减少任务数')
 }
 return true
}
export function countJobs(jobs){
 const count=f=>jobs.filter(f).length
 return {total:jobs.length,executing:count(m=>m.running===true),withCalls:count(m=>m.calls>0),
  committed:count(m=>m.commitCount>0),verified:count(m=>m.gitAudit==='verified'),
  archived:count(m=>m.archived),released:count(m=>m.released),rateLimited:count(m=>m.providerDenied===429),
  failed:count(m=>m.exit>0||m.gitAudit==='review'||m.phase==='prepare_failed'||m.phase==='failed'),
  incomplete:count(m=>m.exit==null&&!m.notStarted),notStarted:count(m=>m.notStarted),
  unknown:count(m=>m.phase==='unknown'),below18Finished:count(m=>m.exit!=null&&m.calls<18)}
}
function extras(r){return [...(r.extensions||[]),...(r.supplement?[r.supplement]:[])]}
function batchFor(r,slot){return extras(r).find(p=>p.slots.includes(slot))?.id||r.id}
async function summary(r){
 if(!r.id)return {status:'idle'}
 if(!registered(r.id))fail('BATCH_GONE','本会话任务记录已归档或不可用','保留当前基线，不自动重新派发')
 const s=await status(r.id)
 for(const extra of extras(r)){
  const sub=await status(extra.id)
  for(const slot of extra.slots){
   if(!sub.slots?.[slot])fail('RECOVERY_UNKNOWN','进度暂不可用')
   s.slots[slot]=sub.slots[slot]
   s.results=s.results.filter(m=>m.slot!==slot).concat(sub.results.filter(m=>m.slot===slot))
  }
  if(extra.extension){
    s.pause??=sub.pause
    s.error??=sub.error
    if(sub.status!=='finished'&&sub.status!=='pending')s.status=sub.status
    else if(sub.status==='pending'&&s.status==='finished')s.status='pending'
    s.peaks={first:s.peaks,additional:sub.peaks}
  }else{
    s.peaks={first:s.peaks,additional:sub.peaks}
    s.pause=sub.pause
    s.error??=sub.error
    if(sub.status==='pending')s.status='pending'
    else if(sub.status==='finished'&&Object.values(s.slots).every(m=>m.gitAudit==='verified'&&m.archived))s.status='finished'
  }
  if(!extra.extension&&!sub.pause&&s.status==='finished')s.pause=null
  if(sub.telemetry)s.telemetry=sub.telemetry
 }
 const jobs=Object.entries(s.slots||{}).map(([slot,m])=>({slot,...m,exit:s.results.find(x=>x.slot===slot)?.exit}))
 for(const m of jobs)if(m.note)Object.defineProperty(m,'note',{enumerable:false})
 const length={minimum:18,wrap:60,handoff:68,withinTarget:jobs.filter(m=>m.lengthState==='ready').length,short:jobs.filter(m=>m.lengthState==='short').length,unknown:jobs.filter(m=>m.lengthState==='unknown').length,budgetWarnings:jobs.filter(m=>['handoff','limit'].includes(m.lengthState)).length}
 const completion=completionCounts(jobs)
 const assessment=assessmentPlan(jobs,s.status)
 const verification=offlineEvidence(state,r,jobs,batchFor)
 if(verification&&assessment.next==='report')assessment.guidance+=' 已有此版本离线复测数据，使用 verification 直接回答产物与测试问题，无需逐文件重复搜索。'
 const result={status:s.status,...(r.layout?{layout:r.layout}:{}),completion,assessment,verification,completionBasis:'执行状态与长度仅用于调度。按交接正文逐项判定交付。unknown 为缺少有效正文，不能据此认定完成。',length,counts:countJobs(jobs),jobs,peaks:s.peaks,pause:s.pause,error:s.error,telemetry:s.telemetry}
 const protection=transportState(state,policy())
 if(protection.paused)result.transportHold=protection
 const recovery=describeRecovery(r,result)
 if(recovery)result.recovery=recovery
 if(length.short)result.shortCallNotice='存在未满 18 次的会话。保留真实交付和中断草稿，暂停扩容，主智能体核验交接，不以调用数替代验收。'
 if(r.repairOf)result.recoveredItems=r.repairedItems
 if(r.ramp)result.parallel={...rampView(r,result),pluginTest:!!r.test}
 return result
}
async function verifiedPlan(r,id=r.id){
 const info=validateStoredPlan(await loadPlan(id))
 if(digest(info.w,info.head,info.scope)!==id||info.head!==r.head||info.w.project!==r.project||!!info.scope.test!==!!r.test)fail('AUDIT_MISMATCH','任务归属不一致')
 return info
}
// Runs inside the workspace mutex both for previews and actual launches.
export async function checkWriters(dir,r,files,lookup=verifiedPlan,root=state){
 for(const name of fs.readdirSync(dir)){
   if(!/^[a-f0-9]{64}\.json$/.test(name)||name===r.session+'.json')continue
   const other=readZoneReference(join(dir,name),{workspace:r.workspace})
   if(other.workspace!==r.workspace||other.session+'.json'!==name||other.review||other.test||other.recycled||other.published||!other.id)continue
   for(const id of [other.id,...extras(other).map(x=>x.id)]){
     if(!/^[0-9a-f]{64}$/.test(id)||!fs.existsSync(join(root,id))||fs.existsSync(join(root,id,'outcome.json')))continue
     const plan=await lookup(other,id)
     const owned=plan.w.tasks.flatMap(t=>t.owned_files)
     const index=files.findIndex(f=>touches(owned,[f]))
     if(index!==-1)fail('WORKSPACE_BUSY','另一个会话正在修改 '+files[index],'主智能体改派独立文件，或等当前任务交接后核对最新基线重新预检')
   }
 }
}
async function combineAudited(r,s,partial=false){
 const plans=new Map([[r.id,await verifiedPlan(r)]])
 for(const add of extras(r).filter(x=>x.extension))plans.set(add.id,await verifiedPlan(r,add.id))
 if(r.supplement&&!r.test){
   const first=plans.get(r.id),extra=await verifiedPlan(r,r.supplement.id)
   const replaced=new Set(r.supplement.slots)
   const expected=first.w.tasks.filter(t=>replaced.has(t.slot))
   if(extra.scope.recoveryOf!==r.id||extra.scope.account!==first.scope.account||extra.scope.provider!==first.scope.provider||
      expected.length!==replaced.size||JSON.stringify(expected)!==JSON.stringify(extra.w.tasks))fail('AUDIT_MISMATCH','续接清单无法核验')
   plans.set(r.id,{...first,w:{...first.w,tasks:first.w.tasks.filter(t=>!replaced.has(t.slot))}})
   plans.set(r.supplement.id,extra)
 }
 const bundle=collectAudited(s,plans,partial)
 const merge=fs.readFileSync(new URL('./combine.py',import.meta.url),'utf8')
 const next=JSON.parse(await input(['exec','-i',await inspect(vault),'python3','-I','-B','-c',merge,r.id,r.project,r.head,...(partial?['--partial']:[])],JSON.stringify(bundle)))
 return {next,bundle}
}
function receiptKey(r){return hash([r.id,...extras(r).map(b=>b.id)].join('/'))}
async function acceptStage(r,s,file){
 if(!r.ramp||!r.id||s.status==='pending'||s.telemetry==='unavailable'||s.jobs?.some(needsAssessment))return
 if([r.id,...extras(r).map(b=>b.id)].some(id=>!fs.existsSync(join(state,id,'outcome.json'))))return
 const key=receiptKey(r)
 if(r.inspection?.key===key)return r.inspection
 const partial=!audited(s,r.ramp.count)
 if(!s.jobs.some(job=>job.archived))return
 let inspection
 try{
   const {next,bundle}=await combineAudited(r,s,partial)
   const regression=r.test?await runAcceptance(next,bundle):undefined
   inspection={key,partial,accepted:bundle.length,head:next.head.slice(0,12),regression,
     eligible:!partial&&(!r.test||regression.passed)}
   r.verifiedCandidate=next
 }catch(e){
   inspection={key,partial,eligible:false,error:fault(e,'combined_verification')}
 }
 r.inspection=inspection
 save(file,r)
 return inspection
}
async function publish(r,dir,file){
 if(!r.id||r.published||r.test||r.review||r.recycled||r.ramp?.stage==='pilot')return
 if(r.ramp&&(!r.inspection?.eligible||r.inspection.key!==receiptKey(r)))return
 const s=await summary(r)
 if(!audited(s,s.jobs?.length)||s.jobs.some(needsAssessment))return
 const dest=join(dir,'baseline.json')
 if(fs.existsSync(dest)&&read(dest).head!==(r.originHead||r.head)){
   r.diverged=true;save(file,r);return
 }
 const {next,bundle}=await combineAudited(r,s)
 if(r.repairOf&&r.maa&&r.kit&&bundle.every(b=>b.files.every(f=>/^src\/Rust\/inference_trial\/[a-z0-9_]+\.rs$/.test(f)))){
   r.repairTests=await verifyTrial(r,next,bundle)
 }
 if(r.kit)next.kit=r.kit
 save(dest,next)
 r.published=true;r.next=next;save(file,r)
}
async function staged(ctx,r,dir){
 const active=policy()
 return stageWork(ctx,r,{
   ...active,summary,load:async(owner,id)=>{
     const plan=await verifiedPlan(owner,id)
     if(plan.scope.channel!=='pirten')fail('PLATFORM_CHANGED','旧平台任务仅保留查询，不自动跨平台续投')
     return plan
   },merge:async(owner,s)=>{
     const checked=await acceptStage(owner,s,join(dir,owner.session+'.json'))
     if(!checked?.eligible)fail('PILOT_REGRESSION','试跑的合并或回归未通过，保留成果，未启动下一批')
     return (await combineAudited(owner,s)).next
   },
   jobs:(stage,offset,max)=>r.test?(stage==='pilot'?checks:stress).slice(offset,offset+max):ctx.args?.tasks,
   plan:planTasks,compile,
   open:async(owner,source)=>{
     if((await zone('open',owner,source)).head!==source.head)fail('BASE_CHANGED','试跑合并基线发生变化')
     owner.originHead=r.head
   },
   submit:async(w,owner,phase)=>{
     const scope=bindAccount({native:true,...(owner.kit?{kit:owner.kit}:{}),test:!!owner.test,mode:'implement',
       maxTasks:w.tasks.length,phase:{...phase,workspace:owner.workspace,session:owner.session},fingerprint:hash(ctx.workspace+ctx.session+ctx.turn+ctx.request)})
     if(active.account!==scope.account||scope.provider!==active.provider)fail('ACCOUNT_CHANGED','账号已经变更')
     requireTransport(state,scope)
     if(operatorPause(state,scope.account))fail('OPERATOR_PAUSE','本机已暂停新增会话，保留在途任务')
 const wait=cooldown(state,scope.account)
     if(wait)throw Object.assign(Error('账号限流等待中'),{status:429,retryAfter:Math.ceil(wait/1000)})
     const id=digest(w,owner.head,scope)
     await savePlan(id,{w,head:owner.head,scope,until:Date.now()+900000})
     await start(w,owner.head,id,scope)
     return {id}
   },
   save:owner=>save(join(dir,owner.session+'.json'),owner)
 })
}
async function open(ctx,dir,file){
 const {workspace,session,request}=ctx
 const r={workspace,session,project:'zone-'+session.slice(0,28)}
 const base=join(dir,'baseline.json')
 for(const name of fs.readdirSync(dir).filter(x=>/^[a-f0-9]{64}\.json$/.test(x))){
  const f=join(dir,name),old=readZone(f,undefined,{legacyHeadless:true})
  if(old.workspace===workspace&&old.id&&registered(old.id)&&fs.existsSync(join(state,old.id,'outcome.json')))await publish(old,dir,f)
 }
 let src=fs.existsSync(base)?read(base):null
 if(src&&ctx.action==='propose')fail('PROJECT_EXISTS','当前工作区已有项目')
 const upstream=join(dir,'upstream.json')
 if(!src&&ctx.action!=='propose'&&fs.existsSync(upstream))src=read(upstream)
 r.maa=!!(src&&!src.urls&&(/^\/workspace\/maa-/.test(src.source)||fs.existsSync(join(dir,'isolated-maa.json'))))
 if(r.maa)save(join(dir,'isolated-maa.json'),{workspace})
 if(src?.urls)r.urls=src.urls
 if(src?.kit)r.kit=src.kit
 r.blank=!src
 r.head=(await zone('open',r,src||{})).head
 if(src&&!fs.existsSync(base))save(base,src)
 save(file,r)
 return r
}
// Ambiguous source wording returns guidance instead of dispatching or falling back to an old snapshot.
const sourceGuidance=(action,code,message,next,extra={})=>({ok:false,status:'source_required',dispatched:false,code,message,next,
  error:{stage:action,code,type:'Error',message,next},...extra})
// The source job belongs to this DSH conversation. A downstream model job has a separate ledger.
export async function routeSource(ctx,dir,file,r,launch=launchSource,inspectZone=zone){
 const {workspace,session,turn,action}=ctx
 const marker=join(dir,'isolated-maa.json'),base=join(dir,'baseline.json')
 const bound=fs.existsSync(marker)||fs.existsSync(base)&&/^\/workspace\/maa-/.test(read(base).source)
 const sync=readSync(dir,r)
 const prior=join(dir,'upstream.json')
 const saved=fs.existsSync(prior)?read(prior):null
 const record={...r,sync:sync||(!r?.id&&saved?.urls?{urls:saved.urls,state:'ready'}:undefined)}
 const intent=sourceOptions(ctx,record,bound)
 if(intent.invalid)fail('SOURCE_URL','无法确认公开仓库地址')
 if(action==='sync'&&!intent.urls&&!intent.maa)
   return sourceGuidance(action,'NO_SOURCE_REQUEST','没有已绑定的来源','公开仓库使用用户提供的链接，内置 MAA 来源可选 source=maa',{bound})
 if(action==='sync'&&sync?.turn!==turn&&!['pending','unknown'].includes(sync?.state)){
   if(r?.recycled)fail('RECYCLED','本次工作区已回收')
   const owner=r||{workspace,session,project:'zone-'+session.slice(0,28),sourceOnly:true}
   owner.maa=!intent.urls
   if(owner.maa)save(marker,{workspace})
   return launch(dir,file,owner,turn,intent.setup,intent.urls)
 }
 if(sync&&ctx.args?.verify!==undefined&&sync.state!=='ready')fail('NOT_PUBLISHED','来源尚未就绪，无法核验合并快照')
 if(sync&&['pending','unknown'].includes(sync.state))return showSync(sync)
 const requested=publicSources(ctx.request)
 if(['workspace','review','develop','plan'].includes(action)&&requested.length&&
    JSON.stringify(requested)!==JSON.stringify(sync?.urls||r?.urls||saved?.urls))
   return {ok:action==='workspace',status:'source_required',kind:'existing',bound:false,git:false,next:'pirten_sync 可一次绑定这组仓库。'}
 if(!sync)return null
 const view=showSync(sync)
 if(action==='sync'||sync.state!=='ready')return view
 if(!/^[a-f0-9]{40}$/.test(sync.head)||sync.bound!==hash('sync:'+session+':'+sync.head))fail('SOURCE_OWNER','取源副本归属不一致')
 const sid=sync.bound,child=join(dir,sid+'.json')
 if(ctx.maintenance&&!fs.existsSync(child))fail('TARGET_NOT_FOUND','指定对话尚无隔离任务')
 const zoneRecord=fs.existsSync(child)?readZone(child,{workspace,session:sid,project:'zone-'+sid.slice(0,28)},{legacyHeadless:true}):{workspace,session:sid,project:'zone-'+sid.slice(0,28),head:sync.head,blank:false,maa:!sync.urls,urls:sync.urls}
 if(zoneRecord.head!==sync.head||zoneRecord.workspace!==workspace||zoneRecord.session!==sid)fail('SOURCE_OWNER','隔离基线不匹配')
 if(sync.urls&&!ctx.maintenance&&ctx.args?.verify===undefined&&saved?.head===sync.head){
   // Only advance an untouched public snapshot. Never replace an audited development tip.
   const tip=fs.existsSync(base)?read(base):null
   if(!tip||tip.urls&&tip.source==='/workspace/src-'+tip.head.slice(0,32))save(base,saved)
 }
 if(sync.build?.kit)zoneRecord.kit=sync.build.kit
 if(!ctx.maintenance&&ctx.args?.verify===undefined)save(child,zoneRecord)
 if(['status','result'].includes(action)&&!zoneRecord.id){
   if(ctx.args?.verify!==undefined)fail('NOT_PUBLISHED','源码快照尚无已发布的开发批次')
   if(zoneRecord.recycled)return {...view,status:'recycled'}
   const proof=await inspectZone('inspect',zoneRecord)
   if(proof.head!==zoneRecord.head)fail('BASE_CHANGED','已准备的源码副本基线发生变化')
   return {...view,bound:true,git:true}
 }
 if(action==='check'||action==='propose')fail('SOURCE_BOUND','该对话已绑定现有源码')
 const result=await handle({...ctx,session:sid,fromSource:true},dir,child)
 return action==='workspace'?{...result,preparation:view}:result
}
// A JSON tool call cannot manufacture this capability. Recheck under the workspace lock.
const batchStep=Symbol('verified batch')
const newRecord=Symbol('unlinked child')
const verifiedBase=Symbol('workspace tip')
async function latest(r,dir){
 const head=r.published?r.next.head:r.head
 const file=join(dir,'baseline.json')
 const current={head,owner:r,changes:[]}
 if(r.blank||r.test||r.ramp||r.recycled||r.diverged)return current
 if(!fs.existsSync(file)){
   if(r.published)stale()
   return current
 }
 const tip=read(file)
 if(tip.head===head)return current
 const records=fs.readdirSync(dir).filter(f=>/^[0-9a-f]{64}\.json$/.test(f))
   .map(f=>{const m=readZone(join(dir,f),{workspace:r.workspace},{legacyHeadless:true});return f===m.session+'.json'?m:null})
 const chain=publicationChain(r,tip,records)
 for(const m of chain){
   const s=await summary(m)
   const info=await verifiedPlan(m)
   if(m.partial)selection(m,s,info)
   else requireSettled(m,s,m.next.head)
   if(info.w.tasks.length!==s.jobs.length)stale()
 }
 let changes
 try{changes=await compareChain(chain)}
 catch(cause){throw Object.assign(Error('无法核实最新 Git 合并链'),{code:'STALE_BASE',cause,next:'保留成果，核查 Git 归属与快照，禁止从旧基线派发'})}
 const owner=chain.at(-1)
 return {head:tip.head,owner,from:owner.next,changes,advanced:true}
}
const previewKey=(ctx,tasks)=>hash(JSON.stringify([ctx.session,ctx.turn,ctx.request,
  ctx.args?.group?.size,ctx.args?.group?.groups,ctx.args?.batchSize,
  tasks.map(t=>[t?.task,t?.files,t?.acceptance,t?.estimated_turns])]))
function checkPreview(ctx,file,base){
 const tasks=ctx.args?.tasks
 if(!Array.isArray(tasks))return false
 const receipt=fs.existsSync(file+'.preview')?read(file+'.preview'):null
 const match=receipt?.key===previewKey(ctx,tasks)
 if(ctx.fromPlan&&!match)fail('PLAN_REQUIRED','本轮预检与待派任务不匹配','请重新预检当前剩余工作')
 const affected=tasks.some(t=>Array.isArray(t?.files)&&t.files.every(f=>typeof f==='string')&&touches(base.changes,t.files))
 if(match){
   const active=policy()
   if(receipt.account!==active.account||receipt.provider!==active.provider)fail('ACCOUNT_CHANGED','预检后账号已改变，未启动任务')
   if(receipt.head===base.head)return true
   // The preview may predate a different version than the last published batch.
   if(receipt.head!==base.origin||affected)replan(base.changes,tasks)
 }
 if(affected)replan(base.changes,tasks)
 return false
}
async function verifyTrial(r,next,bundle){
 const result=await rustAcceptance({...r,next},bundle.flatMap(t=>t.files))
 if(!result.ok)throw Object.assign(Error('候选版本的独立测试或联合编译未通过，保留原基线'),{
    code:'RECOVERY_TEST_FAILED',detail:JSON.stringify({failed:result.failed,integration:result.integration}),
    next:'检查失败模块及兼容性，不派发、不推进版本'})
 return {ok:true,modules:result.files,passed:result.passed,combined:result.integration.passed,revision:result.head}
}
const repair=Symbol('verified interrupted slots')
async function recoveryFlow(ctx,r,dir,file,mode){
 if(!r?.id)fail('NO_RECOVERY','本会话没有需要恢复的任务')
 const s=await summary(r)
 if(mode==='inspect'&&!s.recovery)return {...s,dispatched:false,next:'当前没有可恢复项'}
 const plan=await verifiedPlan(r)
 if(!r.repairOf&&s.jobs?.some(m=>m.notStarted))verifyUnstarted(r,s)
 const manual=ctx[external]?.manual??(r.repairOf&&!r.maa?await manualProof(r,dir,plan,s):undefined)
 const selected=selection(r,s,plan,manual)
 if(mode!=='merge'&&shortOriginal(s)){
   if(mode==='inspect')return {...s,dispatched:false,next:'原会话过短，禁止通过新会话补救。'+emergencyRepairHint}
   fail('ORIGINAL_SESSION_REQUIRED','原会话过短或用量未知，禁止派生新会话','保留封存记录，不重投。只核对原会话的真实未完成工作。'+emergencyRepairHint)
 }
 const {accepted,failed,key,pending,files}=selected
 const drafts={}
 for(const [i,t] of pending.entries()){
   if(selected.drafts.includes(t.slot)){
     const ref=await draftProof(r,t,s.jobs.find(m=>m.slot===t.slot),unsafe)
     if(manual&&ref.proof!==manual.proofs[t.slot])stale()
     drafts['task'+(i+1)]=ref
   }
 }
 const tasks=pending.map(t=>{
   const suffix='\n'+taskRules
   if(!t.task.endsWith(suffix))fail('RECOVERY_SCOPE','无法还原原始任务书')
   const extra=selected.drafts.includes(t.slot)?'\n接续本项因传输中断保留的未提交草稿。启动前已按独占路径、原始 Git 版本和摘要校验并还原。先核对 git diff，把草稿作为未验收代码继续完成原任务。不得丢弃原有工作，完成缺失的边界测试、实际验证并提交。':''
   return {task:t.task.slice(0,-suffix.length)+extra,files:t.owned_files,acceptance:t.acceptance}
 })
 const baseFile=join(dir,'baseline.json')
 const current=()=>fs.existsSync(baseFile)?read(baseFile).head:null
 const active=policy()
 const view={drafts:selected.drafts.length,accepted:accepted.length,merged:r.partial?.count||0,items:failed.map(t=>Number(t.slice(4))),files,tests:r.partial?.tests}
 if(mode==='inspect')return {status:'needs_review',dispatched:false,recovery:view,
   next:'已核实中断项。pirten_recover 的 resume 可接续未完成项，merge 仅合并已验收成果。'}
 if(!['plan','merge','resume'].includes(mode))fail('INVALID_RECOVERY','无效的恢复方式')
 authorize('develop',ctx.request,ctx.turn,r,tasks.length)
 checkRecoveryRequest(ctx,r,selected,active,plan,current())
 if(mode!=='merge')await checkWriters(dir,r,files)
 if(mode==='resume')requireTransport(state,active)
 if(mode!=='merge'&&operatorPause(state,active.account))fail('OPERATOR_PAUSE','本机已暂停新增会话，保留在途任务')
 const wait=cooldown(state,active.account)
 if(wait)throw Object.assign(Error('账号限流保护中'),{status:429,retryAfter:Math.ceil(wait/1000)})
 const preview=preflight(r,{tasks},active.limit,planTasks)
 if(mode==='plan'){
   save(file+'.preview',{key:previewKey(ctx,ctx.args.tasks),head:current(),account:active.account,provider:active.provider,recovery:key})
   return {...preview,recovery:view,revision:current().slice(0,12),
      next:'仅接续原清单中断项，沿用经核验的原任务书。调用 pirten_develop(usePlan=true) 或 pirten_recover(mode=resume)，先复测合格成果，再从新基线启动。'}
 }
 if(ctx.action==='develop'){
   const receipt=fs.existsSync(file+'.preview')?read(file+'.preview'):null
   if(!ctx.fromPlan||!Array.isArray(ctx.args.tasks)||receipt?.key!==previewKey(ctx,ctx.args.tasks)||receipt.recovery!==key||receipt.head!==current())
      fail('PLAN_REQUIRED','需要同轮失败项预检','使用 pirten_recover(mode=inspect) 核对范围，再按授权调用 resume')
 }
 if(!r.published&&accepted.length){
   const {next,bundle}=await combineAudited(r,s,true)
   if(bundle.length!==accepted.length||bundle.some(t=>!accepted.includes(t.slot)))fail('AUDIT_MISMATCH','部分成果清单不匹配')
   // A Git-only merge is not evidence that project integration tests ran.
   const tests=manual?.root?await verifyPythonCandidate(next,manual.root,bundle.length):
     r.maa?await verifyTrial(r,next,bundle):{kind:'git-audit',ran:false,revision:next.head}
   checkRecoveryRequest(ctx,r,selected,policy(),plan,current())
   if(selection(r,await summary(r),await verifiedPlan(r),manual).key!==key)stale()
   if(r.kit)next.kit=r.kit
   r.partial={key,count:accepted.length,failed,head:next.head,tests}
   r.published=true;r.next=next
   save(file,r)
   save(baseFile,next)
 }
 view.merged=r.partial?.count||0
 view.tests=r.partial?.tests
 if(mode==='merge')return {status:'needs_review',dispatched:false,recovery:view,revision:current().slice(0,12)}
 const from=r.published?r.next:{head:r.head,source:'/workspace/'+r.project}
 const previous=(r.progress?.previous||0)+accepted.length
 const step={current:tasks,drafts,account:active.account,provider:active.provider,repairOf:r.id,repairedItems:view.items,
   progress:{batch:(r.progress?.batch||1)+1,previous,size:tasks.length,remaining:0,
    total:previous+tasks.length,limit:tasks.length,fixed:true}}
 return followUp({...ctx,turn:ctx.maintenance?r.dispatchedTurn:ctx.turn,action:'develop',args:{tasks},[repair]:from,[batchStep]:step},dir,file,r)
}
async function developmentStep(ctx,r,dir){
 const {request,turn,args={}}=ctx
 const grant=seriesPolicy(args,r)
 if(!grant&&!args.nextBatch)return
 const base=ctx[verifiedBase]
 const refreshed=turn>r.dispatchedTurn&&base.advanced&&(ctx.action==='plan'||base.rechecked)&&
   args.tasks?.length&&args.tasks.every(t=>t.files.every(f=>touches(base.changes,[f])))
 const repeated=r.id&&turn>r.dispatchedTurn&&r.requestHash===hash(request.trim())
 const same=r.id&&!refreshed&&(r.dispatchedTurn>=turn||repeated)
 let previous,previousEvidence
 if(args.nextBatch&&!r.id)fail('NO_REMAINING','没有已登记的后续批次')
 const groupChange=grant?.group&&r.progress&&!r.progress.fixed&&turn>r.dispatchedTurn
 if(same||args.nextBatch||groupChange){
   if(!groupChange||same||args.nextBatch)continuedRequest(ctx,r)
   const s=await summary(r)
   requireSettled(r,s,ctx[verifiedBase].origin)
   previous=await verifiedPlan(r)
   previousEvidence=batchEvidence(s.jobs)
   if(s.jobs.length!==previous.w.tasks.length)fail('AUDIT_MISMATCH','上批审计项数不完整')
 }
 const pinnedLayout=!!(groupChange&&previous?.scope?.sequence&&!args.nextBatch)
 const step=makeBatch({ctx,r,active:policy(),previous,previousEvidence,policy:grant,jobs:args.tasks,compilePlan:planTasks,
    changes:base.changes,rechecked:ctx.action==='plan'||base.rechecked,newTurn:repeated&&!args.nextBatch&&!pinnedLayout})
 // An explicit continuation can only consume the previously approved frozen queue.
 if(args.nextBatch||pinnedLayout)step.resume=true
 return step
}
function withProgress(s,r,ctx){
 if(!r.progress)return s
 const p=progressView(r,s)
 if(s.transportHold?.paused&&['nextBatch','checkScope'].includes(p.action)){
   p.action='hold'
   p.guidance='集中断流保护中，保留队列并核对已验收成果。禁止重放请求。'
 }
 if(['nextBatch','checkScope'].includes(p.action)){
   try{
     continuedRequest({...ctx,args:{nextBatch:true}},r)
     if(p.action==='checkScope'&&r.requestHash!==hash(ctx.request.trim()))throw Error()
   }catch{p.action='hold';p.guidance='仅汇报已合并和剩余任务数。本轮未授权继续原计划。'}
 }
 s.progress=p
 if(s.assessment?.next==='report'){
   s.next=p.guidance
   s.assessment={...s.assessment,guidance:p.guidance}
 }
 return s
}
// Keep one user conversation, but hand each authorized follow-up to a new immutable starting point.
export function nextAction(r,ctx,s){
 if(!['review','develop'].includes(ctx.action)||!r.id||r.test||r.recycled||r.diverged)return null
 if(s.status!=='finished'||s.pause||s.error||s.telemetry==='unavailable'||!s.jobs?.length||
    !s.jobs.every(m=>m.exit===0&&m.archived&&m.sealed&&m.gitAudit==='verified'))return null
 if(!r.published&&s.jobs.some(needsAssessment))return null
 const step=ctx[batchStep]
 if(!Number.isSafeInteger(r.dispatchedTurn)||r.dispatchedTurn>ctx.turn)return null
 const tip=ctx[verifiedBase]
 const refreshed=ctx.turn>r.dispatchedTurn&&tip?.advanced&&(
   ctx.action==='review'&&tip.changes.length>0||
   ctx.action==='develop'&&tip.rechecked&&ctx.args.tasks.every(t=>t.files.every(f=>touches(tip.changes,[f]))))
 if((r.dispatchedTurn===ctx.turn||r.requestHash===hash(ctx.request.trim()))&&step?.previousId!==r.id&&!refreshed)return null
 if(!r.review&&!r.published)return null
 const from=tip?.from||(r.review?{source:'/workspace/'+r.project,head:r.head}:r.published&&r.next)
 if(!from||!/^[0-9a-f]{40}$/.test(from.head))return null
 const n=ctx.action==='review'?(ctx.args?.topics?.length||1):ctx.args?.tasks?.length||1
 const rampPilot=ctx.action==='develop'&&rampRequest(ctx.args)?.type==='pilot'
 if(!step?.resume&&!rampPilot){
   authorize(ctx.action,ctx.request,ctx.turn,{blank:false},n)
 }
 return successor(r,ctx,from)
}
function successor(r,ctx,from){
 const key=r.id||hash('base:'+r.head)
 const session=hash('next:'+r.session+':'+key+':'+ctx.turn+':'+from.head)
 return {from,record:{workspace:r.workspace,session,project:'zone-'+session.slice(0,28),head:from.head,
   blank:false,maa:r.maa,...(r.urls?{urls:r.urls}:{}),kit:from.kit||r.kit,previousJob:key}}
}
async function followUp(ctx,dir,file,r){
 const s=await summary(r)
 await publish(r,dir,file)
 const next=ctx[repair]?successor(r,ctx,ctx[repair]):r.id?nextAction(r,ctx,s):successor(r,ctx,ctx[verifiedBase].from)
 if(!next&&ctx[batchStep])fail('BATCH_NOT_STARTED','原批次不满足接续条件，未启动新任务','核对原任务和交接，禁止重复派发')
 if(!next)return {...s,dispatched:false,reason:'NO_NEW_DISPATCH',next:'已读取原任务，请按实际进度与审计结果汇报。不得重复派发。'}
 const {record,from}=next
 const child=join(dir,record.session+'.json')
 if(fs.existsSync(child))fail('BINDING_EXISTS','检测到已登记的后续工作，保留现场')
 const prepare=async()=>{
   const proof=await zone('open',record,from)
   if(proof.head!==from.head)fail('BASE_CHANGED','后续工作基线不一致')
 }
 const stagedPilot=rampRequest(ctx.args)?.type==='pilot'
 if(stagedPilot)await prepare()
 // A failed preflight, toolchain or cooldown must not hide the last successful batch.
 const result=await handle({...ctx,session:record.session,[newRecord]:{record,prepare:stagedPilot?null:prepare}},dir,child)
 if(fs.existsSync(child)&&readZone(child,{workspace:r.workspace,session:record.session,project:record.project}).id){
   r.successor={turn:ctx.turn,session:record.session,baseline:from.head}
   save(file,r)
 }
 return result
}
async function handle(ctx,dir,file){
 const {action,workspace,session,request,turn}=ctx
 let args=ctx.args||{}
 if(!request.trim()&&(['check','review','develop','sync','propose'].includes(action)||action==='recover'&&args.mode==='resume'||action==='recycle'&&args.confirm))
   fail('NO_AUTHORITY','自动通知不带用户授权')
 if(args.verify!==undefined){
   if(!request.trim()||ctx.maintenance)fail('NO_AUTHORITY','仅当前用户会话可以发起项目复测')
   if(action!=='result'||Object.keys(args).length!==1||!['node-test','python-unittest'].includes(args.verify))
     fail('INVALID_RUNNER','请单独提供 verify 并选择支持的离线测试类型')
 }
 if(action==='develop'&&[args.stage,args.nextBatch,args.resumeUnstarted].filter(Boolean).length>1)fail('MIXED_PLAN','接续方式冲突')
 let r=ctx[newRecord]?.record??(fs.existsSync(file)?readZone(file,{workspace,session,project:'zone-'+session.slice(0,28)},{legacyHeadless:true}):null)
 if(r&&(r.workspace!==workspace||r.session!==session||r.project!=='zone-'+session.slice(0,28)))fail('BINDING_MISMATCH','工作区归属不一致')
 if(r?.testSession){
   const sid=hash('test:'+session)
   if(r.testSession!==sid)fail('BINDING_MISMATCH','测试副本归属不一致')
   if(['result','status','recycle','diagnose','inspect','plan'].includes(action)||action==='check'&&(args.inherit===true||args.resumeUnstarted===true||rampRequest(args)))return handle({...ctx,session:sid},dir,join(dir,sid+'.json'))
   if(action==='workspace')return handle({...ctx,session:sid},dir,join(dir,sid+'.json'))
   fail('ALREADY_DISPATCHED','本对话已有测试，请查询结果，不重复派发')
 }
 if(!r?.test&&!ctx.fromSource&&!ctx[newRecord]){
   const routed=await routeSource(ctx,dir,file,r)
   if(routed)return routed
 }
 if(r?.successor){
   const parent=r.id||hash('base:'+r.head)
   const baseline=r.successor.baseline
   const sid=hash('next:'+session+':'+parent+':'+r.successor.turn+(baseline?':'+baseline:''))
   const sub=join(dir,sid+'.json')
   if(sid!==r.successor.session||!fs.existsSync(sub))fail('BINDING_MISMATCH','后续工作无法确认归属')
   const child=readZone(sub,{workspace,session:sid,project:'zone-'+sid.slice(0,28)})
   if(child.previousJob!==parent||baseline&&child.head!==baseline)fail('BINDING_MISMATCH','后续工作无法确认归属')
   return handle({...ctx,session:sid},dir,sub)
 }
 // An explicit retest observes an existing publication. Never publish or assess as a side effect.
 if(action==='result'&&args.verify!==undefined){
   if(!r?.published||!registered(r.id))fail('NOT_PUBLISHED','请先完成交接判定，确认本批已合并')
   const view=snapshotView(r)
   const receipt=join(dir,'project-tests-'+r.id+'.json')
   const identity={version:1,id:r.id,base:r.head}
   // Invalidate any prior pass before starting a new check, including interrupted checks.
   save(receipt,identity)
   const projectTests=await verifyProject(r,args.verify)
   save(receipt,{...identity,result:projectTests})
   return {...view,projectTests,published:true,dispatched:false}
 }
 if(action==='recover')return recoveryFlow(ctx,r,dir,file,args.mode??'inspect')
 if(action==='status'||action==='result'||action==='diagnose'){
   if(!r)return {status:'idle',next:'当前会话暂无任务。公开仓库可用 pirten_sync 获取，已有项目可用 pirten_workspace 查看。'}
   let s=await summary(r)
   let assessed=[],skipped=[]
   if(action==='result'&&args.assessments!==undefined){
     if(!s.jobs||s.status==='pending'||s.telemetry==='unavailable'||r.recycled)fail('NOT_SETTLED','待执行记录稳定后再判定')
     const rows=reviewRows(s.jobs,args.assessments,ctx.seenHandoffs)
     for(const row of rows){
       if(row.skipped){skipped.push(row.item);continue}
       assessed.push(Number(row.slot.slice(4)))
       const id=batchFor(r,row.slot)
       if(!registered(id)||!/^task(?:[1-9]|[12]\d|3[0-2])$/.test(row.slot))fail('BINDING_MISMATCH','交接归属不一致')
       save(join(state,id,row.slot+'.assessment.json'),row)
     }
     if(assessed.length)s=await summary(r)
   }
   const diagnosing=action==='diagnose'
   if(diagnosing&&r.inspection?.error?.retryable&&!r.rechecked&&r.inspection.key===receiptKey(r)){
     r.rechecked=true
     delete r.inspection
     save(file,r)
   }
   const inspection=await acceptStage(r,s,file)
   if(inspection){
     const {key,...publicView}=inspection
     s.inspection=publicView
     if(!inspection.eligible&&s.parallel){
       s.parallel.readyForApproval=false
       s.parallel.next='仅保留已核验的成果，存在未通过项，不能继续扩容'
     }
   }
   if(!diagnosing&&(s.counts?.failed||s.error||s.pause))s.diagnosis=diagnosis(s)
   if(diagnosing){
     const report={...diagnosis(s),recovery:s.recovery,completion:s.completion,assessment:s.assessment,verification:s.verification}
     if(r.recycled)return {...report,recycled:true}
     try{
       const proof=await zone('inspect',r)
       report.baseline=proof.head===r.head?'verified':'changed'
     if(r.published)Object.assign(report,await overview(r),{published:true,next:s.assessment?.guidance||'基线已合并，可核验代码。'})
     }catch(e){report.baseline='unverified';report.baselineError=fault(e,'verify_git')}
     return report
   }
   await publish(r,dir,file)
   withProgress(s,r,ctx)
   if(s.recovery&&s.assessment?.next==='report'){
     s.next=s.recovery.next;s.assessment.guidance=s.next
     if(s.progress)s.progress.guidance=s.next
   }
   if(r.repairTests)s.verification=r.repairTests
   const projectTests=projectEvidence(dir,r)
   if(projectTests)s.projectTests=projectTests
   if(action==='result'&&r.id&&s.jobs){
    Object.assign(s,handoffPage(s.jobs,args.items,s.status),{assessed,skipped})
    if(!s.handoffs.length)s.guidance=s.assessment.guidance
    if(skipped.length)s.skipReason='这些项未留有效交接正文，已跳过且未写入判断。请直接汇报，勿重复提交。'
    if(s.handoffs.length)s.assessment={...s.assessment,next:'assess',guidance:s.guidance}
    const page=new Set(s.handoffs.map(h=>'task'+h.item))
    const paged=s.jobs.some(m=>m.note)||args.items!==undefined
    if(paged){
      s.jobs=s.jobs.filter(m=>page.has(m.slot)||args.items?.includes(Number(m.slot.slice(4)))||m.completion?.state==='unknown'&&args.items===undefined&&!page.size&&!skipped.length)
    }
    const archived=s.jobs.filter(x=>x.archived)
    const container=archived.length?await inspect(vault):null
    for(const m of archived){
     const path='/audit/'+(batchFor(r,m.slot))+'/'+m.slot
     const git=(...args)=>docker('exec',container,'git','--no-replace-objects','-C',path,...args)
     const [head,subject]= (await git('log','-1','--format=%H%n%s')).split(/\r?\n/)
     if(head!==m.commit)fail('ARCHIVE_CHANGED','归档校验失败')
     m.summary=redact(subject)
     if(r.review)m.report=redact(await git('show','HEAD:'+(r.reports?.[m.slot]||r.report)))
    }
   }
   if(s.verification&&action==='result')await overview(r)
   return {...s,...(r.published&&!r.recycled?snapshotView(r):{}),diverged:r.diverged,published:r.published,dispatched:false}
 }
 const ramp=rampRequest(args)
 if(ramp&&['develop','check'].includes(action)){
   if(ramp.type==='pilot'&&action==='develop'&&r?.id&&!r.test&&!r.ramp)return followUp(ctx,dir,file,r)
   if(ramp.type==='pilot'&&action==='check'){
     if(r?.blank&&!r.id&&!r.test&&!r.proposal&&!r.recycled){
       const sid=hash('test:'+session)
       const result=await handle({...ctx,session:sid},dir,join(dir,sid+'.json'))
       r.testSession=sid;save(file,r);return result
     }
     if(!r){
       r={workspace,session,project:'zone-'+session.slice(0,28),test:true,count:2}
       r.head=await seed(r.project,workspace,session,true)
       save(file,r)
     }
   }
   if(!r&&ramp.type==='pilot'&&action==='develop')r=await open(ctx,dir,file)
   if(!r)fail('NO_PILOT','当前对话没有试跑，仅检查已有成果')
   return staged(ctx,r,dir)
 }
 if(r?.ramp?.stage==='pilot'&&['develop','check','review'].includes(action))return {...await summary(r),dispatched:false}
 let parents
 if(action==='check'){
   const count=checkSize(args.count)
   authorize(action,request,turn,{},count)
   if(r?.test&&args.resumeUnstarted&&!r.supplement&&count===32)return finishPending(r,dir,file,save)
   if(r?.blank&&!r.id&&!r.proposal&&!r.recycled&&!r.test){
    // The DSH session remains bound to the original worktree. Test in a sibling with a separate owner.
    const sid=hash('test:'+session)
    const child=join(dir,sid+'.json')
    const result=await handle({...ctx,session:sid},dir,child)
    r.testSession=sid;save(file,r)
    return result
   }
   if(r){
    if(args.inherit!==true||count!==32||r.lastCheckTurn>=turn)fail('ALREADY_TESTED','已登记独立回归，查询状态即可')
    parents=await sourcesFor(r,digest)
   }else{
    if(args.inherit===true)fail('NO_PREVIOUS','本会话没有上一轮可接续的测试')
    r={workspace,session,project:'zone-'+session.slice(0,28),test:true,count}
    r.head=await seed(r.project,workspace,session,count===32)
    save(file,r)
   }
 }else if(!r)r=await open(ctx,dir,file)
 if(r.recycled)return {status:'recycled',next:'当前会话已完成回收，保留审计'}
 if(action==='inspect'){
   const current=await latest(r,dir)
   const data=await evidence(current.owner,args)
   if(current.advanced)data.baselineAdvanced=true
   return data
 }
 if(action==='plan'){
   const grant=seriesPolicy(args,r)
   const preview=preflight(r,args,policy().limit,planTasks,!!grant&&!grant.group&&!ramp)
   if(preview.mode==='develop'&&!r.test)await checkWriters(dir,r,args.tasks.flatMap(j=>j.files))
   if(ramp)return preview
   if(preview.mode==='develop'&&r.id&&!r.test&&!r.review&&!r.ramp){
      const prior=await summary(r)
      if(prior.status==='needs_review')return recoveryFlow(ctx,r,dir,file,'plan')
      if(prior.status!=='finished'||prior.pause||prior.error||prior.jobs.some(needsAssessment))
        fail('PREVIOUS_UNSETTLED','上一批仍在执行或待验收','核对原交接和审计状态，不重复派发')
   }
   const base=await latest(r,dir)
   if(preview.mode!=='develop')return {...preview,revision:base.head.slice(0,12),baselineAdvanced:!!base.advanced}
   base.origin=r.published?r.next.head:r.head
   const step=await developmentStep({...ctx,[verifiedBase]:base},r,dir)
   const {account,provider}=policy()
   if(step||preview.withinBudget)save(file+'.preview',{key:previewKey(ctx,args.tasks),head:base.head,account,provider})
   const info={...preview,revision:base.head.slice(0,12),baselineAdvanced:!!base.advanced}
   if(!step)return info
   return {...info,withinBudget:true,suggestedParallel:step.current.length,progress:step.progress,
     next:step.layout?'分组清单已校验。pirten_develop(usePlan=true) 可启动全部分组。':'清单已校验。pirten_develop(usePlan=true) 可启动本批。'}
 }
 if(action==='workspace'){
   const proof=await zone('inspect',r)
   if(proof.head!==r.head)fail('BASE_CHANGED','基线发生变更')
   const current=await summary(r)
   await publish(r,dir,file)
   const currentBase=await latest(r,dir)
   const view=await overview(currentBase.owner)
   if(currentBase.advanced)view.baselineAdvanced=true
   withProgress(current,r,ctx)
   return {progress:current.progress,kind:r.blank?'blank':'existing',bound:true,git:true,...view,published:!!r.published,status:current.status,completion:current.completion,assessment:current.assessment,verification:current.verification,...(r.ramp?{parallel:{...r.ramp,pluginTest:!!r.test}}:{}),test:!!r.test,proposal:r.proposal?.summary,limit:policy().limit}
 }
 if(action==='propose'){
   if(!r.blank||r.id||!args.summary?.trim())fail('INVALID_PROPOSAL','仅空白项目可登记需求摘要')
   r.proposal={turn,summary:redact(args.summary),ceiling:32}
   save(file,r);return {status:'await_user',summary:r.proposal.summary}
 }
 if(action==='recycle'){
   const s=await summary(r)
   if(r.id&&(s.status!=='finished'||s.jobs.some(m=>!m.sealed||!m.archived||m.gitAudit!=='verified')))fail('NOT_SAFE','仍在运行或有未完成审计，保留现场')
   if(!r.published&&s.jobs?.some(needsAssessment))fail('HANDOFF_PENDING','交接尚未确认完成，保留隔离工作区')
   await publish(r,dir,file)
   if(r.diverged)fail('DIVERGED','存在未合入的独立成果，不能回收')
   if(r.id&&!r.test&&!r.review)await combineAudited(r,s)
   if(!args.confirm){r.preview=turn;save(file,r);return {status:'preview',copies:1,containers:s.jobs?.filter(m=>!m.released).length||0,retained:'Git 归档与可恢复副本'}}
   authorize(action,request,turn,r)
   if(args.confirm!==true)fail('PREVIEW_REQUIRED','待确认清理范围')
   for(const m of s.jobs||[])if(!m.released){
    const batch=batchFor(r,m.slot)
    const path=join(state,batch,m.slot+'.final')
    await removeVerified(read(join(state,batch,m.slot+'.prepared')).cid,batch,m.slot)
    const record=readFinal(path,m.slot);record.metrics.released=true;save(path,record)
   }
   r.recycled=await zone('recycle',r);save(file,r)
   return {status:'recycled',retained:'审计和恢复副本'}
 }
 if(r.test&&action!=='check')fail('TEST_ONLY','回归区不接收业务任务')
 if(action==='develop'&&r.blank&&args.confirm!==true)fail('CONFIRM_REQUIRED','新项目方案确认后传 confirm=true')
 if(action==='develop'&&args.nextBatch&&(args.tasks!==undefined||args.usePlan||args.resumeUnstarted))fail('MIXED_PLAN','接续清单请单独使用 nextBatch')
 if(action==='develop'&&r.id&&args.resumeUnstarted===true){
   if(args.tasks!==undefined)fail('RESUME_SCOPE','只允许接续原批次未启动任务')
   return finishPending(r,dir,file,save,true)
 }
 if(action==='review'&&!ctx[newRecord]&&!ramp&&!r.blank)ctx={...ctx,[verifiedBase]:await latest(r,dir)}
 if(action==='develop'&&!ctx[newRecord]&&!ramp){
   if(r.id&&!r.test&&!r.review&&!r.ramp&&(await summary(r)).status==='needs_review')
      return recoveryFlow(ctx,r,dir,file,'resume')
   const base=await latest(r,dir)
   base.origin=r.published?r.next.head:r.head
   base.rechecked=checkPreview(ctx,file,base)
   ctx={...ctx,[verifiedBase]:base}
   const step=await developmentStep(ctx,r,dir)
   if(step){
     args={tasks:step.current,parallel:args.parallel,confirm:args.confirm}
     ctx={...ctx,args,[batchStep]:step}
   }
 }
 if(!r.id&&!ctx[newRecord]&&ctx[verifiedBase]?.advanced){
   authorize(action,request,turn,r,args.tasks?.length||args.topics?.length||1)
   return followUp(ctx,dir,file,r)
 }
 if(r.id&&!parents)return followUp(ctx,dir,file,r)
 if(!['review','develop','check'].includes(action))fail('UNKNOWN_ACTION','未知能力')
 if(action==='review'&&r.blank)fail('NO_PROJECT','暂无已有项目基线','确认业务项目或按新项目流程分析，不能追问内部标识')
 const review=action==='review'
 r.review=review
 const jobs=parents?nextJobs(parents):r.test?(r.count===32?stress:checks):review?reviews(session,args.topics,!!r.urls):args.tasks
 if(review)r.reports=Object.fromEntries(jobs.map((j,i)=>['task'+(i+1),j.files[0]]))
 if(!Array.isArray(jobs)||!jobs.length)fail('TASK_REQUIRED','缺少具体开发任务')
 const step=ctx[batchStep]
 if(!step?.resume)authorize(action,request,turn,r,jobs.length)
 if(!r.test)preflight(r,review?{topics:args.topics}:{tasks:jobs},policy().limit,planTasks)
 const w=planTasks(r.project,r.proposal?jobs.map(j=>({...j,task:'已确认目标 '+r.proposal.summary+'\n'+j.task})):jobs)
 if(action==='develop'&&!r.test)await checkWriters(dir,r,jobs.flatMap(j=>j.files))
 if(action==='develop'&&!r.test&&jobs.some(j=>j.files.some(f=>f.endsWith('.rs')))){
   const {prepareToolchain}=await import('./toolchain.mjs')
   r.kit=(await prepareToolchain({rust:true})).kit
 }
 const layout=step?.layout??(review?groupLayout(args.group,jobs.length,policy().limit):undefined)
 if(layout&&jobs.length>layout.target)fail('GROUP_CAPACITY','当前上限不足以同时启动各组，请先核对上限')
 if(!r.test)w.parallel=dispatchWidth(args.parallel,jobs.length,policy().limit,layout)
 const scope=bindAccount({native:true,...(step?.repairOf?{repairOf:step.repairOf,repairedItems:step.repairedItems,drafts:step.drafts}:{}),...(layout?{layout}:{}),...(step?{sequence:step.sequence}:{}),...(r.kit?{kit:r.kit}:{}),...(parents?{parents,previous:r.id}:{}),test:!!r.test,mode:review?'review':'implement',maxTasks:jobs.length,fingerprint:hash(JSON.stringify([workspace,session,turn,request,r.head]))})
 if(step&&(scope.account!==step.account||scope.provider!==step.provider||policy().limit<jobs.length))
    fail('POLICY_CHANGED','派发策略已变更，未启动新任务','重新核对当前账号和上限')
 requireTransport(state,scope)
 if(operatorPause(state,scope.account))fail('OPERATOR_PAUSE','本机已暂停新增会话，保留在途任务')
 const wait=cooldown(state,scope.account)
 if(wait)throw Object.assign(Error('当前账号处于限流等待期'),{status:429,retryAfter:Math.ceil(wait/1000)})
 if(ctx[newRecord]?.prepare)await ctx[newRecord].prepare()
 const id=digest(w,r.head,scope)
 await savePlan(id,{w,head:r.head,scope,until:Date.now()+900000})
 if(parents){
   r.previous=[...(r.previous||[]),r.id]
   r.preview=null
 }
 if(r.test)r.lastCheckTurn=turn
 await start(w,r.head,id,scope)
 if(step?.repairOf){r.repairOf=step.repairOf;r.repairedItems=step.repairedItems}
 if(step)r.progress=step.progress
 if(layout)r.layout=layout
 r.id=id;r.dispatchedTurn=turn;r.requestHash=hash(request.trim());save(file,r)
 return {status:'queued',dispatched:true,parallel:w.parallel,layout,revision:r.head.slice(0,12),baselineAdvanced:!!ctx[verifiedBase]?.advanced,progress:r.progress,jobs:jobs.length,...(parents?{inherited:32,recovered:Object.values(parents).filter(t=>t.kind==='draft').length}:{}),channel:'pirten',model:'gpt-6.3-astra',effort:'high'}
}
// External maintenance resolves the exact original record. Never follow a stale
// "resume" click into a successor, even if the successor has since failed.
const external=Symbol('external-recovery')
export async function externalRecovery(prefix,approval){
 if(typeof prefix!=='string'||!/^[a-f0-9]{6,64}$/.test(prefix))fail('INVALID_BATCH','请输入面板中的批次前缀')
 const ids=fs.readdirSync(state).filter(n=>/^[a-f0-9]{64}$/.test(n)&&n.startsWith(prefix))
 if(ids.length!==1)fail('AMBIGUOUS_BATCH','没有唯一匹配的已登记批次')
 const id=ids[0],matches=[],root=join(state,'native')
 for(const workspace of fs.readdirSync(root).filter(n=>/^[a-f0-9]{64}$/.test(n))){
   const dir=join(root,workspace)
   if(!fs.lstatSync(dir).isDirectory())continue
   for(const name of fs.readdirSync(dir).filter(n=>/^[a-f0-9]{64}\.json$/.test(n))){
     const path=join(dir,name)
     if(!fs.lstatSync(path).isFile())continue
     const r=readZone(path,{workspace,session:name.slice(0,64),project:'zone-'+name.slice(0,28)},{legacyHeadless:true})
     if(r.id===id&&r.workspace===workspace&&name===r.session+'.json')matches.push(r)
   }
 }
 if(matches.length!==1)fail('BINDING_MISMATCH','批次归属记录无法唯一核实')
 const r=matches[0]
 return dispatch({workspace:r.workspace,session:r.session,action:'recover',maintenance:id,turn:r.dispatchedTurn,
   request:approval?JSON.stringify({batch:id,mode:'resume'}):'',args:{mode:approval?'resume':'inspect'},[external]:{id,approval}})
}
// No slot classified from a missing file alone may be resubmitted.
function verifyUnstarted(r,s){
 const check=ok=>{if(!ok)fail('RECOVERY_SCOPE','未启动项的执行记录或所属批次不一致')}
 const path=join(state,r.id),out=readOutcome(join(path,'outcome.json'))
 const unstarted=s.jobs.filter(m=>m.notStarted).map(m=>m.slot)
 check(out.status==='needs_review'&&out.pause?.reason==='audit_review'&&Array.isArray(out.results)&&out.results.length===s.jobs.length-unstarted.length&&
   out.started?.executing===out.results.length&&out.started?.prepared===out.results.length&&
   new Set(out.results.map(x=>x.slot)).size===out.results.length&&
   out.results.every(x=>s.jobs.some(j=>j.slot===x.slot&&!j.notStarted&&j.exit===x.exit))&&
   unstarted.every(slot=>!fs.readdirSync(path).some(n=>n.startsWith(slot+'.'))))
 return unstarted
}
async function manualProof(r,dir,plan,s){
 const check=ok=>{if(!ok)fail('RECOVERY_SCOPE','二次中断的接手凭证或未启动记录不一致')}
 const parents=fs.readdirSync(dir).filter(n=>/^[a-f0-9]{64}\.json$/.test(n)).map(n=>readZone(join(dir,n),{workspace:r.workspace},{legacyHeadless:true})).filter(t=>t.id===r.repairOf)
 check(parents.length===1)
 const parent=parents[0],link=parent.successor
 check(parent.workspace===r.workspace&&(parent.published?parent.next?.head:parent.head)===r.head&&
   link?.session===r.session&&r.session===hash('next:'+parent.session+':'+parent.id+':'+link.turn+(link.baseline?':'+link.baseline:''))&&
   (!link.baseline||link.baseline===r.head)&&r.repairedItems.length===plan.w.tasks.length)
 const before=await verifiedPlan(parent)
 check(before.scope.account===plan.scope.account&&before.scope.provider===plan.scope.provider&&
   new Set(r.repairedItems).size===plan.w.tasks.length&&plan.w.tasks.every((t,i)=>{
     const prev=before.w.tasks.find(j=>j.slot==='task'+r.repairedItems[i])
     return prev&&JSON.stringify(prev.owned_files)===JSON.stringify(t.owned_files)&&prev.acceptance===t.acceptance
   }))
 const root=plan.w.tasks[0].owned_files[0].split('/')[0]
 const python=!r.maa&&/^[a-zA-Z0-9_][\w-]*$/.test(root)&&plan.w.tasks.every(t=>t.owned_files.every(f=>f.startsWith(root+'/'))&&
   t.owned_files.some(f=>f.startsWith(root+'/tests/test_')&&f.endsWith('.py')))
 const unstarted=verifyUnstarted(r,s)
 const manual={batch:r.id,root:python?root:undefined,unstarted,proofs:{}}
 const selected=selection(r,s,plan,manual)
 for(const t of selected.pending.filter(t=>selected.drafts.includes(t.slot))){
   manual.proofs[t.slot]=(await draftProof(r,t,s.jobs.find(m=>m.slot===t.slot),unsafe)).proof
 }
 return manual
}
async function inspectSealed(ctx,dir,file){
 const {id,approval}=ctx[external],r=readZone(file,{workspace:ctx.workspace,session:ctx.session,project:'zone-'+ctx.session.slice(0,28)},{legacyHeadless:true})
 if(r.id!==id||r.session!==ctx.session||r.workspace!==ctx.workspace||r.project!=='zone-'+ctx.session.slice(0,28)||
    r.dispatchedTurn!==ctx.turn||r.recycled)fail('BINDING_MISMATCH','原批次已变化')
 const plan=await verifiedPlan(r),s=await summary(r)
 const report={batch:id.slice(0,12),status:s.status,dispatched:false,items:s.jobs.map(m=>({
    slot:m.slot,calls:m.calls,commitCount:m.commitCount,dirtyCount:m.dirtyCount,exit:m.exit,
    notStarted:!!m.notStarted,sealed:!!m.sealed,gitAudit:m.gitAudit,completion:m.completion?.state,issue:m.error?.code,
    streamFailure:m.streamFailure,toolsPending:m.pendingTools,toolsUnmatched:m.unmatchedTools
 }))}
 if(r.successor){
   if(approval)fail('ALREADY_ASSIGNED','原任务已有接手批次，不再派发')
   const {session,baseline,turn}=r.successor
   if(!/^[a-f0-9]{64}$/.test(session)||session!==hash('next:'+r.session+':'+id+':'+turn+(baseline?':'+baseline:'')))fail('BINDING_MISMATCH','无法验证接手记录')
   const child=readZone(join(dir,session+'.json'),{workspace:r.workspace,session,project:'zone-'+session.slice(0,28)})
   if(child.session!==session||child.workspace!==r.workspace||child.previousJob!==id||baseline&&baseline!==child.head||
      !/^[a-f0-9]{64}$/.test(child.id))fail('BINDING_MISMATCH','接手工作区不符')
   const next=await verifiedPlan(child)
   report.successor=child.id.slice(0,12)
   report.successorId=child.id
   report.baseChanged=child.head!==r.head
   if(child.repairOf===id){
     for(const [i,n] of child.repairedItems.entries()){
       const slot='task'+n,item=report.items.find(m=>m.slot===slot)
       const before=plan.w.tasks.find(t=>t.slot===slot),after=next.w.tasks[i]
       if(!item||!before||!after||item.takenBy||!before.owned_files.every(f=>after.owned_files.includes(f)))
         fail('RECOVERY_SCOPE','接手清单与原文件范围不符')
       const path=join(state,child.id,after.slot+'.final')
       const m=fs.existsSync(path)?readFinal(path,after.slot).metrics:null
       item.takenBy=after.slot
       item.takeoverAudit=m?.notStarted?'notStarted':m?.gitAudit||'pending'
     }
   }
   return {...report,blocked:'ALREADY_ASSIGNED'}
 }
 if(s.status!=='needs_review'||r.review||r.test||r.ramp||s.transportHold){
   if(approval)fail('RECOVERY_BLOCKED','本批次不具备补救条件')
   return {...report,blocked:s.transportHold?'TRANSPORT_HOLD':'REVIEW_REQUIRED'}
 }
 const active=policy()
 let selectionView
 try{
   if(shortOriginal(s))fail('ORIGINAL_SESSION_REQUIRED','原会话过短或用量未知，禁止新开会话补救','保留封存记录，不重投。只核对原会话的真实未完成工作。'+emergencyRepairHint)
   if(!r.repairOf&&s.jobs?.some(m=>m.notStarted))verifyUnstarted(r,s)
   if(r.repairOf)ctx[external].manual=await manualProof(r,dir,plan,s)
   const selected=selection(r,s,plan,ctx[external]?.manual)
   const tip=read(join(dir,'baseline.json'))
   if(tip.head!==(r.published?r.next.head:r.head))stale()
   if(active.account!==plan.scope.account||active.provider!==plan.scope.provider)fail('ACCOUNT_CHANGED','账号或接口变化')
   if(operatorPause(state,active.account))fail('OPERATOR_PAUSE','本机暂停新增会话')
   if(cooldown(state,active.account))fail('RATE_LIMITED','限流等待中')
   if(selected.failed.length>active.limit)fail('GROUP_CAPACITY','可用并发不足')
   await checkWriters(dir,r,selected.files)
   selectionView=selected
 }catch(e){
   if(approval)throw e
   return {...report,blocked:e.code||'RECOVERY_BLOCKED',...(e.next?{next:e.next}:{})}
 }
 const validUntil=approval?.validUntil??Date.now()+600000
 const receipt=hash(JSON.stringify([id,r.workspace,r.session,selectionView.key,active.rev,report,validUntil,ctx[external].manual]))
 if(!approval)return {...report,receipt,validUntil,itemsToResume:selectionView.failed}
 if(approval.confirm!==true||approval.receipt!==receipt||!Number.isSafeInteger(validUntil)||
    validUntil<Date.now()||validUntil>Date.now()+600000)fail('STALE_RECOVERY','补救凭证失效，请重新检查')
 return recoveryFlow(ctx,r,dir,file,'resume')
}
const LOCK_STALE_MS=30000
function processAlive(pid){
 if(!Number.isSafeInteger(pid)||pid<=0)return false
 try{process.kill(pid,0);return true}catch(error){return error.code==='EPERM'}
}
function lockIsStale(lock){
 let data=null,stat=null
 try{stat=fs.statSync(lock);data=JSON.parse(fs.readFileSync(lock,'utf8'))}catch{}
 if(!stat)return false
 const at=Number(data?.at)
 if(Number.isFinite(at)&&Date.now()-at<LOCK_STALE_MS)return false
 if(!data&&Date.now()-stat.mtimeMs<LOCK_STALE_MS)return false
 return !processAlive(Number(data?.pid))
}
function reclaimLock(lock){
 if(!lockIsStale(lock))return false
 const moved=lock+'.reclaim.'+randomUUID()
 try{fs.renameSync(lock,moved);try{fs.unlinkSync(moved)}catch{};return true}catch{return false}
}
export async function acquireWorkspaceLock(lock,{timeoutMs=20000,intervalMs=125}={}){
 const token=randomUUID(),deadline=Date.now()+timeoutMs
 for(;;){
  let fd
  try{fd=fs.openSync(lock,'wx')}catch(error){
   if(error.code!=='EEXIST')throw error
   if(reclaimLock(lock))continue
   if(Date.now()>=deadline)fail('LOCKED','工作区正在办理其他操作')
   await sleep(intervalMs);continue
  }
  try{fs.writeSync(fd,JSON.stringify({pid:process.pid,token,at:Date.now()}))}finally{fs.closeSync(fd)}
  return token
 }
}
export function releaseWorkspaceLock(lock,token){
 try{const held=JSON.parse(fs.readFileSync(lock,'utf8'));if(held.token===token&&held.pid===process.pid)fs.unlinkSync(lock)}catch{}
}
export async function dispatch(ctx){
 try{
  if(![ctx.workspace,ctx.session].every(x=>/^[0-9a-f]{64}$/.test(x))||!Number.isSafeInteger(ctx.turn)||typeof ctx.request!=='string')fail('INVALID_CONTEXT','当前上下文不完整')
  const dir=join(state,'native',ctx.workspace),file=join(dir,ctx.session+'.json'),lock=join(dir,'mutex')
  if(ctx.maintenance&&(!/^[a-f0-9]{64}$/.test(ctx.maintenance)||!fs.existsSync(file)||
     !['workspace','status','diagnose','recover','result','inspect'].includes(ctx.action)))
    fail('TARGET_NOT_FOUND','没有找到指定对话已登记的任务','用宿主工具核对原始对话和插件记录，不新建或重派')
  fs.mkdirSync(dir,{recursive:true})
  const end=Date.now()+Math.min(30,Math.max(0,Number(ctx.args?.wait)||0))*1000
  for(;;){
   const token=await acquireWorkspaceLock(lock)
   let result
   try{result=ctx[external]?await inspectSealed(ctx,dir,file):await handle(ctx,dir,file)}
   finally{releaseWorkspaceLock(lock,token)}
   if(ctx.action!=='status'||result.status!=='pending'||Date.now()>=end)return {ok:true,...result}
   await sleep(1700)
  }
 }catch(e){return {ok:false,error:fault(e,ctx.action)}}
}
if(process.argv[1]===import.meta.filename){
 let raw=''
 process.stdin.setEncoding('utf8')
 for await(const s of process.stdin)raw+=s
 console.log(JSON.stringify(await dispatch(JSON.parse(raw))))
}
