// Read Codex's atomic snapshots, without calling the CLI or creating a review receipt.
import fs from 'node:fs'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {safeText} from './safe-text.mjs'
import {retentionMs} from './session-policy.mjs'
import {projectErrorCode,projectProviderFailure,projectRetry} from './error-view.mjs'

const repoId=/^[a-f0-9]{64}$/,runId=/^run-[a-f0-9]{32}$/,accountId=/^p[a-f0-9]{32}$/
const historyLimit=128,statusLimit=2*1024*1024
const readFlags=process.platform==='win32'?'r':fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0)|(fs.constants.O_NONBLOCK??0)
const stages=['normal','warn','finish','handoff','commit','stop','invalid','offline']
const states=['queued','running','held','blocked','review']
const number=v=>Number.isSafeInteger(v)&&v>=0?v:null
const capacity=v=>number(v)&&v<=32?v:null
const digest=v=>typeof v==='string'&&repoId.test(v)
function fileStat(path,max){
 const st=fs.lstatSync(path,{bigint:true})
 if(!st.isFile()||st.nlink!==1n||st.size>max)throw Error('INVALID_RECORD')
 return st
}
function readFile(path,max,before=fileStat(path,max)){
 // Windows lacks O_NOFOLLOW. Check the name before opening and verify the opened file on both platforms.
 const fd=fs.openSync(path,readFlags)
 try{
   const st=fs.fstatSync(fd,{bigint:true})
   if(!st.isFile()||st.nlink!==1n||st.dev!==before.dev||st.ino!==before.ino||st.size!==before.size)throw Error('INVALID_RECORD')
   const bytes=Buffer.alloc(Number(st.size))
   if(fs.readSync(fd,bytes)!==bytes.length)throw Error('SHORT_READ')
   return bytes
 }finally{fs.closeSync(fd)}
}
const json=(path,size=statusLimit,before)=>JSON.parse(readFile(path,size,before).toString('utf8').replace(/^\uFEFF/,''))
function guards(root){
 let quotaPaused=true
 try{quotaPaused=!!fs.lstatSync(join(root,'rate-limit.json'),{throwIfNoEntry:false})}catch{}
 let transport={paused:false}
 try{
   const t=json(join(root,'transport.json'),262144)
   if(typeof t.paused!=='boolean'||!Array.isArray(t.events))throw Error()
   transport={paused:t.paused,count:t.events.length,threshold:number(t.threshold),windowSeconds:number(t.windowSeconds)}
 }catch(e){if(e.code!=='ENOENT')transport={paused:true,unavailable:true}}
 return {transport,quotaPaused}
}
function live(pid){
 if(!Number.isSafeInteger(pid)||pid<=0)return false
 try{process.kill(pid,0);return true}catch{return false}
}
function row(t,i,report,stale){
 const meter=t.budget||{},calls=number(t.calls),peakInput=number(t.peak)
 // Older workers could emit a normal final sample after their live monitor stopped the slot.
 const invalid=['TELEMETRY_UNAVAILABLE','PROGRESS_TIMEOUT','USAGE_TIMEOUT'].includes(t.error)
 const usageHealthy=!invalid&&meter.usageHealthy===true&&calls!==null&&calls===meter.calls&&peakInput!==null&&peakInput===meter.peak
 const sealed=number(t.sealedAt)
 const state=stale&&['running','queued'].includes(t.state)?'unknown':t.state
 return {slot:'task'+(i+1),item:capacity(report.currentItems?.[i])??i+1,state,
   running:state==='running',queued:state==='queued',calls,peakInput,usageHealthy,
   stage:invalid?'invalid':stages.includes(meter.stage)?meter.stage:null,lastInput:number(meter.lastInput),
   pendingTools:number(meter.pendingTools),unmatchedTools:number(meter.unmatchedTools),earlyWarning:meter.earlyWarning===true,
   sessionRecorded:typeof t.sessionRecorded==='boolean'?t.sessionRecorded:null,
   expiresAt:sealed&&sealed<=8640000000000000-retentionMs?sealed+retentionMs:null,
   short:t.short===true,changed:Array.isArray(t.changed)?t.changed.length:null,
   patch:digest(t.patch),handoffExists:t.handoffExists===true&&digest(t.note),
   error:projectErrorCode(t.error),retry:projectRetry(t.retry),providerFailure:projectProviderFailure(t.providerFailure)}
}
function project(report,source){
 const {repo,id,latest,mtime,start}=source
 const {tasks,base,parallel}=report
 if(report.batch!==id||report.mode!=='docker'||report.smoke!==false||!accountId.test(report.webAccount)||
   !Array.isArray(tasks)||!capacity(tasks.length)||tasks.some(t=>!states.includes(t?.state))||
   !capacity(parallel)||parallel>tasks.length||typeof base!=='string'||!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(base))return null
 const unsettled=tasks.some(t=>t.state==='running'||t.state==='queued')
 // Older reports have no PID. Never keep counting an abandoned file indefinitely.
 const active=unsettled&&latest&&(report.webPid===undefined?Date.now()-mtime<120000:live(report.webPid))
 const rows=tasks.map((t,i)=>row(t,i,report,unsettled&&!active))
 const state=active?'pending':unsettled?'interrupted':report.applied===true?'applied':
   report.pendingReview===true&&rows.every(r=>r.state==='review')?'review':'blocked'
 const batch={id,project:'仓库 '+repo.slice(0,8),revision:base.slice(0,12),state,active,
   start:number(report.startedAt)||start,updated:mtime,parallel,slots:rows.map(r=>r.slot),
   running:rows.filter(r=>r.running).length,queued:rows.filter(r=>r.queued).length,
   remaining:number(report.remaining),peakRunning:capacity(report.peakRunning),repoLimit:capacity(report.repoLimit),
   accountLimit:capacity(report.accountLimit),requestedParallel:capacity(report.requestedParallel),
   model:report.model==='gpt-6.3-astra'?report.model:null,effort:['high','ultra'].includes(report.effort)?report.effort:null}
 return {batch,rows}
}
function readProjection(account,source){
 const {file,key,st}=source
 let raw
 try{raw=json(file,statusLimit,st)}catch(e){
   // Remember malformed snapshots until replaced, but retry transient I/O failures.
   if(e instanceof SyntaxError)return {key,invalid:true}
   throw e
 }
 if(!raw||typeof raw!=='object'||Array.isArray(raw))return {key,invalid:true}
 if(raw.webAccount!==account)return {key}
 const value=project(raw,source)
 return value?{key,value}:{key,invalid:true}
}
function text(source,account,slot,kind){
 const report=json(source.file)
 if(report.webAccount!==account||!project(report,source))return null
 const task=report.tasks[Number(slot.slice(4))-1]
 if(!task)return null
 if(kind==='instruction'){
   if(typeof task.task!=='string'||typeof task.acceptance!=='string'||!Array.isArray(task.files)||task.files.some(x=>typeof x!=='string'))return null
   return {kind:'Codex CLI 计划任务书',text:safeText([task.task,'独占范围　'+task.files.join(', '),'验收　'+task.acceptance].join('\n\n'))}
 }
 if(task.handoffExists!==true||!digest(task.note))return null
 const bytes=readFile(join(source.dir,slot+'.md'),262144)
 // Windows newlines may have been normalized by a text writer.
 const body=bytes.toString('utf8').replaceAll('\r\n','\n')
 if(!body.trim()||![bytes,body].some(value=>createHash('sha256').update(value).digest('hex')===task.note))return null
 return {kind:'交接正文 · 已核对摘要 · 浏览不会生成 CLI 回执',text:safeText(body)+(body.length>50000?'\n… 已截断，请在 CLI 核对全文':'')}
}

export function codexDashboard(root){
 let cache=new Map()
 function scan(account){
   const sources=[],items=new Map()
   let incomplete=false
   if(typeof account!=='string'||!accountId.test(account))return {items,incomplete}
   function directories(path,pattern){
     try{
       return fs.readdirSync(path,{withFileTypes:true}).filter(e=>e.isDirectory()&&pattern.test(e.name)).map(e=>e.name)
     }catch{incomplete=true;return []}
   }
   for(const repo of directories(root,repoId)){
     const workspace=join(root,repo)
     let latest
     try{latest=json(join(workspace,'latest.json'),128)}catch(e){if(e.code!=='ENOENT')incomplete=true}
     const runs=directories(workspace,runId)
     if(latest!==undefined&&!runs.includes(latest))incomplete=true
     for(const id of runs){
       const dir=join(workspace,id),file=join(dir,'status.json')
       try{
         const st=fileStat(file,statusLimit),mtime=Number(st.mtimeNs)/1e6
         sources.push({repo,id,dir,file,st,latest:id===latest,mtime,start:Number(st.birthtimeNs)/1e6||mtime,
           key:[account,st.dev,st.ino,st.ctimeNs,st.mtimeNs,st.size,id===latest].join(':')})
       }catch{incomplete=true}
     }
   }
   // Only a workspace's latest report can be live. Always check those, even past the history limit.
   sources.sort((a,b)=>b.mtime-a.mtime)
   const active=[],history=[],next=new Map()
   let readsLeft=historyLimit*4,bytesLeft=32*1024*1024
   for(const source of sources){
     const {file,key,latest,st}=source
     const full=active.length+history.length>=historyLimit
     if(full&&!latest){incomplete=true;continue}
     try{
       let entry=cache.get(file)
       if(entry?.key!==key||entry.value?.batch.active||(entry.omitted&&!full)){
         // Bound cold history reads. Cached misses let subsequent polls continue past other accounts.
         if(!latest){
           if(!readsLeft||bytesLeft<Number(st.size)){incomplete=true;continue}
           readsLeft--
           bytesLeft-=Number(st.size)
         }
         entry=readProjection(account,source)
       }
       // Retain only projections and small skip markers, never task text, handoffs or patches.
       if(full&&entry.value&&!entry.value.batch.active)entry={key,omitted:true}
       next.set(file,entry)
       if(entry.invalid||entry.omitted)incomplete=true
       if(entry.value)(entry.value.batch.active?active:history).push({...entry.value,source})
     }catch{incomplete=true}
   }
   cache=next
   for(const item of [...active,...history]){
     if(items.size===historyLimit){incomplete=true;break}
     if(items.has(item.batch.id)){incomplete=true;continue}
     items.set(item.batch.id,item)
   }
   return {items,incomplete}
 }
 return (path,account)=>{
   if(typeof path!=='string')return null
   const match=path.match(/^\/(batch|instruction|handoff)\/(run-[a-f0-9]{32})(?:\/(task(?:[1-9]|[12][0-9]|3[0-2])))?$/)
   if(!match&&!['/batches','/recent','/workspaces'].includes(path))return null
   const {items,incomplete}=scan(account)
   if(match){
     const [,kind,id,slot]=match,item=items.get(id)
     if(!item)return null
     if(kind==='batch')return slot?null:{rows:item.rows,measured:item.batch.updated}
     if(!slot)return null
     try{return text(item.source,account,slot,kind)}catch{return null}
   }
   const sorted=[...items.values()].sort((a,b)=>Number(b.batch.active)-Number(a.batch.active)||b.batch.start-a.batch.start)
   if(path==='/workspaces'){
     const projects=new Map()
     for(const {batch,source:{repo}} of sorted){
       if(projects.has(repo)){projects.get(repo).count++;continue}
       let repoLimit=null
       try{
         const profile=json(join(root,repo,'profile.json'),16384)
         if(profile.mode==='docker')repoLimit=capacity(profile.limit)
       }catch{}
       projects.set(repo,{project:batch.project,id:batch.id,revision:batch.revision,count:1,repoLimit})
     }
     return {projects:[...projects.values()],measured:Date.now()}
   }
   if(path==='/recent'){
     const recent=sorted.flatMap(({batch,rows})=>rows.filter(r=>['blocked','review'].includes(r.state)&&r.calls!==null)
       .map(({slot,calls,peakInput})=>({ref:batch.id+'/'+slot,at:batch.updated,calls,peakInput}))).slice(0,20)
     return {recent,measured:Date.now()}
   }
   const batches=sorted.map(item=>item.batch)
   const running=batches.reduce((n,b)=>n+b.running,0),queued=batches.reduce((n,b)=>n+b.queued,0)
   return {batches,running,queued,occupied:running,incomplete,...guards(root)}
 }
}
