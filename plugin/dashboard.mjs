import {operatorPause,setOperatorPause} from './lifecycle.mjs'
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
import {compile,reviewSuffix,status,history,wave,project,leases,outcomeFor} from './core.mjs'

const root=join(homedir(),'.dsh/state/pirten')
const external=process.argv[1]===import.meta.filename&&process.argv[2]==='--remedy'
const port=external?18734:18732
const host='127.0.0.1:'+port
const version=JSON.parse(fs.readFileSync(new URL('./package.json',import.meta.url))).version
const cache=new Map()
function memo(key,ttl,get){
 const old=cache.get(key)
 if(old&&old.until>Date.now())return old.promise
 const entry={until:Infinity}
 entry.promise=get().then(value=>{
   entry.until=Date.now()+ttl
   return {...value,measured:Date.now()}
 }).catch(error=>{cache.delete(key);throw error})
 cache.set(key,entry)
 return entry.promise
}
function list(){
 if(!fs.existsSync(root))return []
 const running=leases()
 const active=fs.existsSync(join(root,'active'))?fs.readFileSync(join(root,'active'),'utf8').trim():''
 return fs.readdirSync(root).filter(id=>/^[a-f0-9]{64}$/.test(id)).flatMap(id=>{
   try{
     const dir=join(root,id),plan=join(dir,'plan.json'),out=join(dir,'outcome.json')
     const {w,key,head,version,account,series,layout}=JSON.parse(fs.readFileSync(plan,'utf8'))
     if(!(version===2?project.safeParse(w.project).success&&Array.isArray(w.tasks)&&w.tasks.every(t=>/^[a-z][a-z0-9_-]{0,31}$/.test(t.slot)):wave.safeParse(w).success)||key!=='p'+id.slice(0,15)||!/^[a-f0-9]{40,64}$/.test(head))return []
      const outcome=outcomeFor(dir),state=outcome.status
      const progress=series&&[series.batch,series.previous,series.remaining].every(n=>Number.isInteger(n)&&n>=0&&n<=32)&&series.batch>0&&
        series.previous+w.tasks.length+series.remaining<=32?{batch:series.batch,previous:series.previous,remaining:series.remaining,fixed:!!series.fixed}:undefined
      const grouping=layout&&Number.isInteger(layout.size)&&layout.size>=1&&layout.size<=32&&
        layout.slots===w.tasks.length&&layout.groups===Math.ceil(w.tasks.length/layout.size)?
        {size:layout.size,groups:layout.groups,slots:layout.slots}:undefined
      return [{id,account,revision:head.slice(0,12),progress,layout:grouping,legacy:version!==2,project:w.project,slots:w.tasks.map(t=>t.slot),state,pause:outcome.pause,peaks:outcome.peaks,started:outcome.started,active:state==='pending'||id===active||running.includes(id),start:fs.statSync(plan).mtimeMs}]
   }catch{return []}
 }).sort((a,b)=>Number(b.active)-Number(a.active)||b.start-a.start)
}
export function groups(base=root){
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
async function taskList(batch){
 const file=join(root,batch.id,'plan.json')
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
   const file=join(root,id,slot+'.final')
   const metrics=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')).metrics:null
   const started=b.legacy||fs.existsSync(join(root,id,slot+'.live'))
   if(started&&!metrics?.notStarted){
     if(metrics?.released){
       const prepared=join(root,id,slot+'.prepared')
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
 if(path==='/batches')return {version,operatorUntil:operatorPause(root,policy().account),transport:transportState(root,policy()),bindings:bindingStats(join(root,'native')),groups:groups(),preparations:sourceActivity(),batches:list(),...profiles(),...policy(),levels,occupied:seats().length}
 if(path==='/recent')return memo('recent',45000,async()=>({recent:await history()}))
 const batch=list().find(x=>path==='/batch/'+x.id)
 if(!batch)return null
 return memo(batch.id+batch.state,batch.state==='pending'?650:30000,async()=>{
   const [r,plan]=await Promise.all([status(batch.id),memo('plan:'+batch.id,600000,async()=>({tasks:await taskList(batch)})).catch(()=>({tasks:[]}))])
    const rows=batch.slots.map(slot=>{
     const {exit,seconds}=r.results?.find(x=>x.slot===slot)||{}
     const loc=r.workspaces?.find(x=>x.slot===slot)
     const {note,providerDetail,...telemetry}=r.slots?.[slot]||{}
     return {slot,exit,seconds,summary:plan.tasks.find(t=>t.slot===slot)?.task?.slice(0,115),container:loc?.name,dir:loc?.dir,base:r.head,legacy:r.legacy,expected:loc?.branch,...telemetry}
   })
    return {telemetry:r.telemetry,pause:r.pause,peaks:r.peaks,started:r.started,rows,classification:classifySlots(rows)}
 })
}
const clients=new Set()
let sampling=false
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
export function dashboard(){
 const web=http.createServer(async(req,res)=>{
   res.setHeader('Cache-Control','no-store')
   res.setHeader('X-Content-Type-Options','nosniff')
   res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'")
   res.setHeader('Cross-Origin-Resource-Policy','same-origin')
   const end=(code,body='')=>{res.writeHead(code);res.end(body)}
   if(req.headers.host!==host||
      (req.headers.origin&&req.headers.origin!=='http://'+host))return end(403)
   try{
     if(external&&req.method==='POST'&&!['/remedy','/operator-pause'].includes(req.url))return end(403)
     if(req.method==='POST'&&['/limit','/account-import','/account-switch','/transport-release','/operator-pause','/remedy'].includes(req.url)){
       const max=req.url==='/account-import'?262144:req.url==='/remedy'?512:256
       if(req.headers.origin!=='http://'+host||req.headers['x-pirten-view']!=='1'||
          req.headers['content-type']!=='application/json'||!(Number(req.headers['content-length'])<=max))return end(403)
       req.setEncoding('utf8')
       let body=''
       for await(const chunk of req){body+=chunk;if(body.length>max)return end(413)}
       let next
       try{
         const input=JSON.parse(body)
         if(req.url==='/operator-pause'){
           const p=policy()
           if(input.rev!==p.rev||input.account!==p.account||typeof input.paused!=='boolean')return end(409,'{}')
           next={ok:true,operatorUntil:setOperatorPause(root,p.account,input.until,input.paused)}
         }else if(req.url==='/remedy'){
           if(!/^[a-f0-9]{64}$/.test(input.batch)||!input.receipt||!input.validUntil||!input.intent)return end(400)
           const result=await externalRecovery(input.batch,input)
           next={ok:result.ok,code:result.error?.code,dispatched:!!result.dispatched,jobs:result.jobs}
         }else if(req.url==='/transport-release'){
           const p=policy()
           if(input.rev!==p.rev||seats().length)return end(409,'{}')
           next=acknowledge(root,p,input.revision)
         }else next=req.url==='/limit'?updateLimit(input):req.url==='/account-switch'?switchAccount(input):await importProfile(input)
       }catch{return end(400)}
       res.setHeader('Content-Type','application/json')
       if(!next)return end(409,'{}')
       void publish()
       return end(200,JSON.stringify(next))
     }
     if(req.method!=='GET')return end(403)
     if(req.url==='/events'){
       if(req.headers['sec-fetch-site']!=='same-origin'||clients.size>=12)return end(403)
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
 const tick=setInterval(publish,1000);tick.unref()
 web.once('close',()=>clearInterval(tick))
 web.listen(port,'127.0.0.1')
 return web
}
if(process.argv[1]&&import.meta.filename===process.argv[1])dashboard()
