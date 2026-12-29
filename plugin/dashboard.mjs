import {retentionMs,scheduleRetention} from './retention.mjs'
import {operatorPause,setOperatorPause} from './lifecycle.mjs'
import {readSidecar} from './sidecar.mjs'
import {externalRecovery} from './coordinator.mjs'
import {classifySlots,transportState,acknowledge} from './transport.mjs'
import {policy,seats,updateLimit,levels,profiles,switchAccount} from './limits.mjs'
import {bindingStats} from './bindings.mjs'
import {rollup} from './supervision.mjs'
import {sourceActivity} from './source-job.mjs'
import {importProfile} from './accounts.mjs'
import {safeText,sentPrompt,historicPrompt} from './instructions.mjs'
import {catalog,loadPlan} from './isolation.mjs'
import http from 'node:http'
import fs from 'node:fs'
import {join} from 'node:path'
import {homedir} from 'node:os'
import {createHash} from 'node:crypto'
import {compile,reviewSuffix,status,history,lengthState,wave,project,leases,outcomeFor} from './core.mjs'
import {listEmergency,inspectEmergency,runEmergency,collectEmergency,occupied,publicRecord,listRecords} from './emergency.mjs'

const defaultRoot=join(homedir(),'.dsh/state/pirten')
const version=JSON.parse(fs.readFileSync(new URL('./package.json',import.meta.url))).version
const POST_PATHS=['/limit','/account-import','/account-switch','/transport-release','/operator-pause','/remedy','/emergency']
const EXTERNAL_POST=['/remedy','/operator-pause','/emergency']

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

export function createDashboard({state=defaultRoot,external=false,port=external?18734:18732,listen=true,maxConcurrent=64,maxStreams=16}={}){
 const connectionCap=Number.isInteger(maxConcurrent)&&maxConcurrent>0?maxConcurrent:64
 const streamCap=Number.isInteger(maxStreams)&&maxStreams>0?maxStreams:16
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
       return {...(compact?{}:publicRecord(run)),runId,slot,phase,exit,callsBefore,callsAfter,callsObserved,sessionPreserved,governorNote,note,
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
      batches:list({updates:true}),...profiles(state),...p,levels}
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
      if(telemetry.sealed&&!telemetry.released){
        const at=telemetry.sealedAt??fs.statSync(join(state,batch.id,slot+'.final')).mtimeMs
        if(!history.some(r=>['reserved','launched'].includes(r.phase)))
          telemetry.expiresAt=Math.max(at,...history.map(r=>r.finishedAt||0))+retentionMs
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
 const clients=new Set()
 let inFlight=0
 let sampling=false
 let host='127.0.0.1:'+port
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
 async function publish(){
  if(!clients.size||sampling)return
  sampling=true
  try{
    const snapshot=await data('/batches')
    const active=snapshot.batches.filter(b=>b.active&&b.state==='pending')
    const states=await Promise.all(active.map(b=>data('/batch/'+b.id)))
    const rows=states.flatMap(r=>r.rows)
    const running=states.some(s=>s.telemetry)?null:rows.filter(r=>(r.executorRunning||r.running)&&!r.sealed).length
    const frame=JSON.stringify({...snapshot,running,queued:rows.filter(r=>r.queued).length,at:Date.now()})
    for(const res of clients)if(!res.writableNeedDrain)res.write('data: '+frame+'\n\n')
  }catch{for(const res of clients)res.write('event: unavailable\ndata: {}\n\n')}
  finally{sampling=false}
 }
 const web=http.createServer(async(req,res)=>{
   res.setHeader('Cache-Control','no-store')
   res.setHeader('X-Content-Type-Options','nosniff')
   res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'")
   res.setHeader('Cross-Origin-Resource-Policy','same-origin')
   const end=(code,body='')=>{res.writeHead(code);res.end(body)}
   if(req.headers.host!==host||
      (req.headers.origin&&req.headers.origin!=='http://'+host))return end(403)
   try{
    // /health stays available (and read-only) even while connection slots are saturated.
    if(req.method==='GET'&&req.url==='/health'){
      if(req.headers['x-pirten-view']!=='1')return end(403)
      res.setHeader('Content-Type','application/json')
      let body
      try{body=JSON.stringify(health())}catch{body=JSON.stringify({ok:false,name:'pirten-dashboard',version})}
      return end(200,body)
    }
    if(inFlight>=connectionCap){
      res.setHeader('Content-Type','application/json')
      res.setHeader('Retry-After','1')
      return end(503,JSON.stringify({ok:false,code:'BUSY'}))
    }
    inFlight++
    let released=false
    const release=()=>{if(released)return;released=true;inFlight--}
    res.once('finish',release)
    res.once('close',release)
    res.once('error',release)
    if(external&&req.method==='POST'&&!EXTERNAL_POST.includes(req.url))return end(403)
    if(req.method==='POST'&&POST_PATHS.includes(req.url)){
      const max=req.url==='/account-import'?262144:req.url==='/emergency'?65536:req.url==='/remedy'?512:256
      if(req.headers.origin!=='http://'+host||req.headers['x-pirten-view']!=='1'||
         req.headers['content-type']!=='application/json')return end(403)
      if(req.headers['content-length']!==undefined&&!(Number(req.headers['content-length'])<=max))return end(413)
      req.setEncoding('utf8')
      const chunks=[]
      let bytes=0
      for await(const chunk of req){
        bytes+=Buffer.byteLength(chunk)
        if(bytes>max)return end(413)
        chunks.push(chunk)
      }
      const body=chunks.join('')
      let next
      try{
        const input=JSON.parse(body)
        if(req.url==='/operator-pause'){
          const p=policy(state)
          if(input.rev!==p.rev||input.account!==p.account||typeof input.paused!=='boolean')return end(409,'{}')
          next={ok:true,operatorUntil:setOperatorPause(state,p.account,input.until??0,input.paused)}
        }else if(req.url==='/remedy'){
          if(!/^[a-f0-9]{64}$/.test(input.batch)||!input.receipt||!input.validUntil||input.confirm!==true)return end(400)
          const result=await externalRecovery(input.batch,input)
          next={ok:result.ok,code:result.error?.code,dispatched:!!result.dispatched,jobs:result.jobs}
        }else if(req.url==='/emergency'){
          const action=input?.action||'run'
          try{
            if(action==='inspect'){
              if(typeof input.batch!=='string'||typeof input.slot!=='string')return end(400)
              next=await inspectEmergency(input.batch,input.slot,{state})
            }else if(action==='run'){
              if(typeof input.batch!=='string'||typeof input.slot!=='string')return end(400)
              const prompt=typeof input.prompt==='string'&&input.prompt.trim()?input.prompt:undefined
              next=await runEmergency({batch:input.batch,slot:input.slot,prompt,state})
            }else if(action==='collect'){
              if(typeof input.runId!=='string'||!/^[a-f0-9]{32}$/.test(input.runId))return end(400)
              next={ok:true,action:'emergency-status',...publicRecord(await collectEmergency(input.runId,{state}))}
            }else if(action==='list'){
              next=inventory()
            }else return end(400)
          }catch(error){
            next={ok:false,code:error.code||'EMERGENCY_FAILED',message:String(error.message||'').slice(0,300)}
          }
        }else if(req.url==='/transport-release'){
          const p=policy(state)
          if(input.rev!==p.rev||seats(state).length)return end(409,'{}')
          next=acknowledge(state,p,input.revision)
        }else next=req.url==='/limit'?updateLimit(input,state):req.url==='/account-switch'?switchAccount(input,state):await importProfile(input)
      }catch{return end(400)}
      res.setHeader('Content-Type','application/json')
      if(!next)return end(409,'{}')
      cache.delete('batches')
      void publish()
      return end(200,JSON.stringify(next))
    }
    if(req.method!=='GET')return end(403)
    if(req.url==='/events'){
      if(req.headers['sec-fetch-site']!=='same-origin')return end(403)
      if(clients.size>=streamCap){
        res.setHeader('Content-Type','application/json')
        return end(503,JSON.stringify({ok:false,code:'STREAM_LIMIT'}))
      }
      res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Connection':'keep-alive'})
      res.write('retry: 2500\n\n')
      clients.add(res)
      res.once('close',()=>clients.delete(res))
      void publish()
      return
    }
    if(req.url==='/'||req.url==='/view.js'){
      const js=req.url!=='/'
      res.setHeader('Content-Type',js?'text/javascript; charset=utf-8':'text/html; charset=utf-8')
      return end(200,fs.readFileSync(new URL(js?'./view.js':'./dashboard.html',import.meta.url)))
    }
    if(req.headers['x-pirten-view']!=='1')return end(403)
    res.setHeader('Content-Type','application/json')
    const payload=await data(req.url)
    return payload?end(200,JSON.stringify(payload)):end(404)
   }catch{return end(503)}
 })
 web.on('error',e=>{if(e.code!=='EADDRINUSE')console.error('Pirten dashboard unavailable')})
 web.headersTimeout=15000
 web.requestTimeout=30000
 web.keepAliveTimeout=5000
 let stopRetention
 web.once('listening',()=>{
   if(!external&&state===defaultRoot&&port===18732)stopRetention=scheduleRetention(state)
   const address=web.address()
   if(address&&typeof address==='object')host='127.0.0.1:'+address.port
 })
 const tick=setInterval(publish,1000);tick.unref()
 const rescueTick=setInterval(collectEmergencies,5000);rescueTick.unref()
 web.once('close',()=>{clearInterval(tick);clearInterval(rescueTick);stopRetention?.()})
 if(listen)web.listen(port,'127.0.0.1')
 return web
}
export function dashboard(options={}){return createDashboard(options)}
if(process.argv[1]&&import.meta.filename===process.argv[1]){
 const external=process.argv[2]==='--remedy'
 createDashboard({external,port:external?18734:18732})
}
