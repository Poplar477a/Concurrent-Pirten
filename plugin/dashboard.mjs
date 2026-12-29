import {createWorkspaceExport} from './workspace-export.mjs'
import {scheduleRetention} from './retention.mjs'
import {sealedExpiry} from './session-policy.mjs'
import {operatorPause,updateOperatorPause} from './operators.mjs'
import {readSidecar} from './sidecar.mjs'
import {externalRecovery} from './coordinator.mjs'
import {classifySlots,transportState,acknowledge} from './transport.mjs'
import {servePanel} from './panel-http.mjs'
import {policy,seats,updateLimit,levels,developerLimit,profiles,switchAccount} from './limits.mjs'
import {bindingStats} from './bindings.mjs'
import {rollup} from './supervision.mjs'
import {sourceActivity} from './source-job.mjs'
import {importProfile,deleteProfile,expireProfileCredentials,persistProfile} from './accounts.mjs'
import {safeText,sentPrompt,historicPrompt} from './instructions.mjs'
import {catalog,loadPlan} from './isolation.mjs'
import fs from 'node:fs'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {homedir} from 'node:os'
import {createHash} from 'node:crypto'
import {compile,reviewSuffix,status,history,lengthState,wave,project,leases,outcomeFor} from './core.mjs'
import {listEmergency,inspectEmergency,runEmergency,collectEmergency,occupied,publicRecord,listRecords} from './emergency.mjs'

// Source checkouts also support the original --codex service invocation.
// The standalone DSH installation has no Codex entry or credential helper.
const codexEntry=join(import.meta.dirname,'codex-web.mjs')
const codex=fs.existsSync(codexEntry)?await import(pathToFileURL(codexEntry)):null
const defaultRoot=join(homedir(),'.dsh/state/pirten')
const version=JSON.parse(fs.readFileSync(new URL('./package.json',import.meta.url))).version

export function groups(base=defaultRoot){
 const dir=join(base,'native')
 if(!fs.existsSync(dir))return []
 const all=[]
 for(const ws of fs.readdirSync(dir).filter(x=>/^[0-9a-f]{64}$/.test(x))){
   for(const name of fs.readdirSync(join(dir,ws)).filter(x=>/^[0-9a-f]{64}\.json$/.test(x))){
     try{
       const r=JSON.parse(fs.readFileSync(join(dir,ws,name),'utf8'))
       if(r.workspace!==ws||name!==r.session+'.json'||r.ramp?.stage!=='main')continue
       const report=rollup(base,r)
       if(!report)continue
       const ids=[r.id,...(r.extensions||[]).map(v=>v.id),...(r.supplement?[r.supplement.id]:[])]
       all.push({ids,report})
     }catch{}
   }
 }
 return all
}
// The seal is immutable. Only a validated same-session receipt can replace
// displayed usage. Git acceptance and recovery decisions still use the seal.
function usage(row,receipt){
 if(!receipt||receipt.callsAfter<(row.calls??0))return row
 const calls=receipt.callsAfter
 const peakInput=Math.max(row.peakInput??0,receipt.peakAfter)
 const keep=f=>!['below_18','length_short','length_unknown','usage_unknown'].includes(f)||calls<18
 return {...row,sealedCalls:row.calls??null,calls,peakInput,
   ...(row.flags?{flags:row.flags.filter(keep)}:{}),
   ...(row.issues?{issues:row.issues.filter(keep)}:{}),
   ...(row.lengthState?{lengthState:lengthState({...row,calls,peakInput})}:{})}
}

function webEmergency(record){
 const {sessionId,sessionIdAfter,session,...view}=publicRecord(record)
 return {...view,...(session?{session:{verified:!!session.id,calls:session.calls}}:{})}
}

export function createDashboard({state=defaultRoot,external=false,codexAccounts=false,port=external?18734:18732,listen=true,maxConcurrent=64,maxStreams=16}={}){
 if(codexAccounts){
   if(!codex||external||state===defaultRoot)throw Error('Invalid Codex dashboard')
   return codex.createCodexWeb({state,port,listen,maxConcurrent,maxStreams})
 }
 const cache=new Map()
 function inventory(compact=false){
   const {items}=listEmergency({state})
   const display=items.map(item=>{
     const receipt=readSidecar(state,item.batchId,item.slot)
     return {...usage(item,receipt),verifiedRun:receipt?.runId}
   }).filter(item=>item.issues.length||['reserved','launched'].includes(item.lastEmergency?.phase))
   // Include every running slot even when more than 30 repairs overlap.
   const records=listRecords(state).filter((run,i)=>i<32||['reserved','launched'].includes(run.phase))
     .map(run=>{
       const {runId,slot,phase,exit,callsBefore,callsAfter,callsObserved,sessionPreserved,governorNote,note}=run
       return {...(compact?{}:webEmergency(run)),runId,slot,phase,exit,callsBefore,callsAfter,callsObserved,sessionPreserved,governorNote,note,
         outsideCount:run.outsideFiles?.length,verified:phase==='done'&&readSidecar(state,run.batch,slot)?.runId===runId}
     })
   return {ok:true,count:display.length,items:display,runs:records,policy:policy(state),occupied:occupied(state)}
 }
 function repairKey(){
   // Both the CLI and web collector publish each attempt by atomic rename.
   return fs.statSync(join(state,'emergency'),{throwIfNoEntry:false})?.mtimeMs??0
 }
 function memo(key,ttl,get,revision){
  const old=cache.get(key)
  if(old&&old.revision===revision&&old.until>Date.now())return old.promise
  const entry={until:Infinity,revision}
  entry.promise=get().then(value=>{
    entry.until=Date.now()+ttl
    return {...value,measured:Date.now()}
  }).catch(error=>{if(cache.get(key)===entry)cache.delete(key);throw error})
  cache.set(key,entry)
  return entry.promise
 }
 function list({updates=false}={}){
  if(!fs.existsSync(state))return []
  const running=leases(state)
  const active=fs.existsSync(join(state,'active'))?fs.readFileSync(join(state,'active'),'utf8').trim():''
  return fs.readdirSync(state).filter(id=>/^[a-f0-9]{64}$/.test(id)).flatMap(id=>{
    try{
      const dir=join(state,id),plan=join(dir,'plan.json')
      const {w,key,head,version,account,series,layout}=JSON.parse(fs.readFileSync(plan,'utf8'))
      if(!(version===2?project.safeParse(w.project).success&&Array.isArray(w.tasks)&&w.tasks.every(t=>/^[a-z][a-z0-9_-]{0,31}$/.test(t.slot)):wave.safeParse(w).success)||key!=='p'+id.slice(0,15)||!/^[a-f0-9]{40,64}$/.test(head))return []
      const outcome=outcomeFor(dir),stateName=outcome.status
      const progress=series&&[series.batch,series.previous,series.remaining].every(n=>Number.isInteger(n)&&n>=0&&n<=32)&&series.batch>0&&
        series.previous+w.tasks.length+series.remaining<=32?{batch:series.batch,previous:series.previous,remaining:series.remaining,fixed:!!series.fixed}:undefined
      const grouping=layout&&Number.isInteger(layout.size)&&layout.size>=1&&layout.size<=32&&
        layout.slots===w.tasks.length&&layout.groups===Math.ceil(w.tasks.length/layout.size)?
        {size:layout.size,groups:layout.groups,slots:layout.slots}:undefined
      const slots=w.tasks.map(t=>t.slot)
      const receipts=updates&&version===2?slots.map(slot=>readSidecar(state,id,slot)).filter(Boolean):undefined
      const emergencyUpdates=receipts?.length
      const repairVersion=emergencyUpdates?createHash('sha256').update(JSON.stringify(receipts)).digest('hex'):undefined
      return [{id,account,revision:head.slice(0,12),progress,layout:grouping,legacy:version!==2,project:w.project,slots,emergencyUpdates,repairVersion,state:stateName,pause:outcome.pause,peaks:outcome.peaks,started:outcome.started,active:stateName==='pending'||id===active||running.includes(id),start:fs.statSync(plan).mtimeMs}]
    }catch{return []}
  }).sort((a,b)=>Number(b.active)-Number(a.active)||b.start-a.start)
 }
 async function taskList(batch){
  const file=join(state,batch.id,'plan.json')
  const plan=batch.legacy?JSON.parse(fs.readFileSync(file,'utf8')):await loadPlan(batch.id)
  return plan.w.tasks.map(t=>({slot:t.slot,task:safeText(t.task),acceptance:safeText(t.acceptance),files:t.owned_files.map(safeText)}))
 }
 async function data(path){
  const remedy=path.match(/^\/remedy\/([a-f0-9]{64})$/)
  if(remedy)return externalRecovery(remedy[1])
  const old=path.match(/^\/past\/([a-f0-9]{64})$/)
  if(old)return {text:await historicPrompt(old[1]),kind:'历史首条用户指令'}
  const request=path.match(/^\/instruction\/([a-f0-9]{64})\/([a-z][a-z0-9_-]{0,31})$/)
  if(request){
    const [,id,slot]=request,b=list().find(x=>x.id===id)
    if(!b||!b.slots.includes(slot))return null
    const file=join(state,id,slot+'.final')
    const metrics=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')).metrics:null
    const started=b.legacy||fs.existsSync(join(state,id,slot+'.live'))
    if(started&&!metrics?.notStarted){
      if(metrics?.released){
        const prepared=join(state,id,slot+'.prepared')
        const receipt=fs.existsSync(prepared)?JSON.parse(fs.readFileSync(prepared,'utf8')):{}
        const plan=await loadPlan(id),t=compile(plan.w).find(t=>t.slot===slot)
        const prompt=t.prompt+(plan.scope?.mode==='review'?reviewSuffix:'')
        if(receipt.promptHash===createHash('sha256').update(prompt).digest('hex'))
          return {text:safeText(prompt),kind:'已核对原派发指令 · 已释放容器'}
        return {text:safeText(t.handoff),kind:'历史任务书 · 无法核对当时的规则版本'}
      }
      const text=await sentPrompt(b,slot).catch(()=>null)
      if(text)return {text,kind:metrics?.interrupted?'已下发至容器 · 运行中断':'已下发至容器'}
    }
    const t=(await taskList(b)).find(t=>t.slot===slot)
    return {text:[t.task,'独占范围：'+t.files.join(', '),'验收：'+t.acceptance].join('\n\n'),kind:started&&!metrics?.notStarted?'任务书 · 下发原文不可用':'计划指令 · 未下发'}
  }
  if(path==='/workspaces')return memo('catalog',9000,async()=>({projects:await catalog()}))
  if(path==='/emergency')return inventory()
  if(path==='/emergency-view')return inventory(true)
  if(path==='/retention'){
    try{return JSON.parse(fs.readFileSync(join(state,'retention.json'),'utf8'))}catch{return {pending:true}}
  }
  if(path==='/batches')return memo('batches',1500,async()=>{
    const slots=seats(state).length,total=occupied(state),p=policy(state)
    return {version,repairRevision:repairKey(),repairing:Math.max(0,total-slots),occupied:total,
      operatorUntil:operatorPause(state,p.account),transport:transportState(state,p),
      bindings:bindingStats(join(state,'native')),groups:groups(state),preparations:sourceActivity(),
      batches:list({updates:true}),...profiles(state),...p,levels,developerLimit}
  })
  if(path==='/recent'){
    const sample=await memo('recent',45000,async()=>({recent:await history()}))
    return {...sample,recent:sample.recent.map(row=>{
      const [id,slot]=row.ref?.split('/')||[]
      return slot?usage(row,readSidecar(state,id,slot)):row
    })}
  }
  const batch=list().find(x=>path==='/batch/'+x.id)
  if(!batch)return null
  // An atomic sidecar rename changes the directory even for repairs run from the CLI.
  const revision=!batch.legacy?[fs.statSync(join(state,batch.id)).mtimeMs,repairKey()].join(':'):undefined
  return memo(batch.id+batch.state,batch.state==='pending'?650:30000,async()=>{
    const [r,plan]=await Promise.all([status(batch.id,undefined,state),memo('plan:'+batch.id,600000,async()=>({tasks:await taskList(batch)})).catch(()=>({tasks:[]}))])
    const repairs=listRecords(state).filter(r=>r.batch===batch.id)
    const rows=batch.slots.map(slot=>{
      const {exit,seconds}=r.results?.find(x=>x.slot===slot)||{}
      const loc=r.workspaces?.find(x=>x.slot===slot)
      const {note,providerDetail,retiring,...telemetry}=r.slots?.[slot]||{}
      const history=repairs.filter(r=>r.slot===slot)
      const latest=history[0]
      if(latest){
        const {phase,callsObserved,runId,exit,sessionPreserved}=latest
        telemetry.repair={phase,callsObserved,runId,exit,sessionPreserved,verified:telemetry.emergency?.runId===runId}
      }
      if(history.some(record=>record.sessionRecorded===true))telemetry.sessionRecorded=true
      if(telemetry.sealed&&!telemetry.released){
        try{telemetry.expiresAt=sealedExpiry(telemetry,history,Math.ceil(fs.statSync(join(state,batch.id,slot+'.final')).mtimeMs))}
        catch{telemetry.retentionUnknown=true}
      }
      return usage({slot,exit,seconds,summary:plan.tasks.find(t=>t.slot===slot)?.task?.slice(0,115),container:loc?.name,dir:loc?.dir,base:r.head,legacy:r.legacy,expected:loc?.branch,...telemetry},telemetry.emergency)
    })
    return {telemetry:r.telemetry,pause:r.pause,peaks:r.peaks,started:r.started,rows,classification:classifySlots(rows)}
  },revision)
 }
 let collecting=false
 async function collectEmergencies(){
  if(collecting)return
  collecting=true
  try{
   for(const record of listRecords(state)){
    if(record.phase!=='launched')continue
    try{await collectEmergency(record.runId,{state})}catch{continue}
   }
  }catch{}finally{collecting=false}
 }
// Read-only diagnostic snapshot. Strict whitelist: never includes task text,
// prompts, credentials, paths, session/workspace hashes or raw error messages.
 function health(){
  const out={ok:true,name:'pirten-dashboard',version,account:null,provider:null,limit:null,occupied:null,
   operatorPaused:false,operatorUntil:0,
   transport:{paused:true,unavailable:true,reason:'STATUS_UNAVAILABLE'},
   counts:{batches:null,active:null}}
  let scope=null
  try{
   const p=policy(state)
   scope={account:p.account,provider:p.provider}
   out.account=p.account
   out.provider=p.provider
   out.limit=Number.isSafeInteger(p.limit)?p.limit:null
  }catch{}
  try{out.occupied=occupied(state)}catch{}
  if(scope){
   try{
    const until=operatorPause(state,scope.account)
    out.operatorPaused=Number.isSafeInteger(until)&&until>Date.now()
    out.operatorUntil=Number.isSafeInteger(until)&&until>0?until:0
   }catch{}
   try{
    const t=transportState(state,scope),transport={paused:!!t.paused}
    if(t.unavailable===true)transport.unavailable=true
    if(typeof t.reason==='string'&&/^[A-Z][A-Z0-9_]{0,63}$/.test(t.reason))transport.reason=t.reason
    else if(t.unavailable===true)transport.reason='TRANSPORT_UNAVAILABLE'
    out.transport=transport
   }catch{out.transport={paused:true,unavailable:true,reason:'TRANSPORT_UNAVAILABLE'}}
  }else out.transport={paused:true,unavailable:true,reason:'TRANSPORT_SCOPE_UNAVAILABLE'}
  try{
   const all=list()
   out.counts={batches:all.length,active:all.filter(b=>b.active).length}
  }catch{}
  return out
 }
 const exportWorkspace=createWorkspaceExport({root:state,mode:'dsh',accounts:()=>profiles(state)})
 async function post(path,input){
  if(path==='/workspace-export')return exportWorkspace(input)
  let next
  if(path==='/operator-pause'){
    next=updateOperatorPause(input,state)
  }else if(path==='/remedy'){
    if(!/^[a-f0-9]{64}$/.test(input.batch)||!input.receipt||!input.validUntil||input.confirm!==true)throw Error('invalid request')
    const result=await externalRecovery(input.batch,input)
    next={ok:result.ok,code:result.error?.code,dispatched:!!result.dispatched,jobs:result.jobs}
  }else if(path==='/emergency'){
    const action=input?.action||'run'
    if(!['run','inspect','collect','list'].includes(action)||
       ['run','inspect'].includes(action)&&(typeof input.batch!=='string'||typeof input.slot!=='string')||
       action==='collect'&&(typeof input.runId!=='string'||!/^[a-f0-9]{32}$/.test(input.runId)))throw Error('invalid request')
    try{
      if(action==='inspect'){
        next=webEmergency(await inspectEmergency(input.batch,input.slot,{state}))
      }else if(action==='run'){
        const prompt=typeof input.prompt==='string'&&input.prompt.trim()?input.prompt:undefined
        next=webEmergency(await runEmergency({batch:input.batch,slot:input.slot,prompt,state}))
      }else if(action==='collect'){
        next={ok:true,action:'emergency-status',...webEmergency(await collectEmergency(input.runId,{state}))}
      }else if(action==='list'){
        next=inventory()
      }
    }catch(error){
      next={ok:false,code:error.code||'EMERGENCY_FAILED',message:String(error.message||'').slice(0,300)}
    }
  }else if(path==='/transport-release'){
    const p=policy(state)
    if(input.rev!==p.rev||seats(state).length)return null
    next=acknowledge(state,p,input.revision)
  }else if(path==='/account-persist'){
    next=persistProfile(input,state)
  }else if(path==='/account-delete'){
    next=deleteProfile(input,state)
  }else if(path==='/account-switch'){
    next=switchAccount(input,state)
  }else if(path==='/limit')next=typeof input.account==='string'?updateLimit(input,state):null
  else next=await importProfile(input)
  if(next)cache.delete('batches')
  return next
 }
 return servePanel({data,health,post,external,port,version,listen,maxConcurrent,maxStreams,collectEmergencies,
   onListen:()=>{
     if(external)return
     const sweep=()=>{try{expireProfileCredentials(state)}catch{}}
     sweep()
     const timer=setInterval(sweep,60000);timer.unref()
     const stop=state===defaultRoot&&port===18732?scheduleRetention(state):null
     return ()=>{clearInterval(timer);stop?.()}
   }})
}
export function dashboard(options={}){return createDashboard(options)}
if(process.argv[1]&&import.meta.filename===process.argv[1]){
 const external=process.argv[2]==='--remedy'
 if(process.argv[2]==='--codex'){
   if(!codex)throw Error('Codex Web is not installed')
   codex.startCodexWeb()
 }
 else createDashboard({external,port:external?18734:18732})
}
