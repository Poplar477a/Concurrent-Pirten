import fs from 'node:fs'
import {join} from 'node:path'
import {homedir} from 'node:os'
import {leases,writeAtomic} from './core.mjs'
import {readJsonState,readOutcome,readFinal} from './state.mjs'
import {validBatch,validSlot} from './sidecar.mjs'
import {sealedContainer,verifiedPlan,withLock,listRecords} from './emergency.mjs'
import {loadPlan,location,preserveWork,docker} from './isolation.mjs'
import {removeVerified} from './lifecycle.mjs'

export const retentionMs=6*60*60*1000
const root=join(homedir(),'.dsh/state/pirten')
function check(condition){if(!condition)throw Error('RETENTION_EVIDENCE')}
const stamp=v=>Number.isSafeInteger(v)&&v>0
function seal(file,slot,records){
 const record=readFinal(file,slot),m=record.metrics
 if(!m.sealed||m.released||m.running)return null
 // Pre-2.9.7 slots were finalized after docker stop. A newer repair starts a fresh window.
 let at=m.sealedAt??Math.ceil(fs.lstatSync(file).mtimeMs)
 check(stamp(at))
 for(const r of records){
   if(!['failed','done','interrupted'].includes(r.phase)||!stamp(r.finishedAt))return null
   at=Math.max(at,r.finishedAt)
 }
 return {record,at}
}
function closed(dir){
 return ['finished','needs_review','blocked_auth','preflight_failed'].includes(readOutcome(join(dir,'outcome.json')).status)
}
async function absent(cid){
 return (await docker('ps','-a','--no-trunc','--filter','id='+cid,'--format','{{.ID}}'))===''
}
function markReleased(file,record,now){
 const m=record.metrics
 delete m.retiring
 m.released=true
 m.releasedAt=now
 m.releaseReason='retention'
 writeAtomic(file,record)
}

export async function sweepSealed({state=root,now=Date.now(),preview=false,io={}}={}){
 const stats={scannedAt:now,retentionMs,due:0,released:0,waiting:0,failed:0}
 if(!fs.existsSync(state))return stats
 const failures={}
 function report(e){
   const code=/^[A-Z_]{2,50}$/.test(e?.code)?e.code:e?.message==='RETENTION_EVIDENCE'?'RETENTION_EVIDENCE':'UNAVAILABLE'
   failures[code]=(failures[code]||0)+1
   stats.failed++
   stats.errors=failures
 }
 const active=new Set(leases(state)),runs=listRecords(state)
 for(const entry of fs.readdirSync(state,{withFileTypes:true})){
   await new Promise(resolve=>setImmediate(resolve))
   const id=entry.name,dir=join(state,id)
   if(!validBatch(id)||!entry.isDirectory()||entry.isSymbolicLink()||active.has(id))continue
   if(!fs.existsSync(join(dir,'outcome.json'))||!fs.existsSync(join(dir,'plan.json')))continue
   let plan,original
   try{
     plan=readJsonState(join(dir,'plan.json'))
     if(plan.version!==2||!closed(dir))continue
     check(Array.isArray(plan.w?.tasks)&&plan.key==='p'+id.slice(0,15))
   }catch(e){report(e);continue}
   for(const t of plan.w.tasks){
     try{
       const slot=t?.slot
       check(validSlot(slot))
       const file=join(dir,slot+'.final')
       if(!fs.existsSync(file))continue
       const matches=r=>r.batch===id&&r.slot===slot
       const repairs=runs.filter(matches)
       const first=seal(file,slot,repairs)
       if(!first)continue
       if(first.at+retentionMs>now){stats.waiting++;continue}
       original??=await verifiedPlan(id,io.loadPlan||loadPlan)
       check(original.head===plan.head&&original.w.project===plan.w.project&&original.scope.native===true&&
         original.scope.channel===plan.channel&&(plan.channel===undefined||plan.channel==='pirten')&&
         original.w.tasks.filter(t=>t.slot===slot).length===1)
       const cid=readJsonState(join(dir,slot+'.prepared')).cid
       check(validBatch(cid))
       const m=first.record.metrics
       if(m.retiring===cid&&await (io.absent||absent)(cid)){
         if(!preview){markReleased(file,first.record,now);stats.released++}
         continue
       }
       const container=await (io.inspect||sealedContainer)(id,slot,{state})
       check(container.cid===cid&&container.status==='exited'&&container.name===location(id,slot).name)
       stats.due++
       if(preview)continue
       // Copy work only. No CODEX_HOME, runtime tmp directory or transcript is archived.
       let archive
       if(!m.archived||m.gitAudit!=='verified'||m.uncommitted||repairs.length){
         archive=await (io.preserve||preserveWork)(cid,id,slot,plan.w.project)
         check(validBatch(archive?.work)&&validBatch(archive?.git))
       }
       // The same lock protects emergency reservations. A repair during backup invalidates it.
       await withLock(state,async()=>{
         const latest=seal(file,slot,listRecords(state).filter(matches))
         if(!latest||latest.at!==first.at||leases(state).includes(id)||!closed(dir))return
         check(readJsonState(join(dir,slot+'.prepared')).cid===cid)
         const {record}=latest
         Object.assign(record.metrics,{sealedAt:latest.at,retiring:cid,...(archive?{workArchive:archive}:{})})
         writeAtomic(file,record)
         await (io.remove||removeVerified)(cid,id,slot)
         markReleased(file,record,Date.now())
         stats.released++
       })
     }catch(e){report(e)}
   }
 }
 return stats
}

export function scheduleRetention(state=root){
 let busy=false
 async function collect(){
   if(busy)return
   busy=true
   try{
     const report=await sweepSealed({state})
     if(fs.existsSync(state))writeAtomic(join(state,'retention.json'),report)
   }catch{console.error('Pirten sealed session cleanup unavailable')}
   finally{busy=false}
 }
 const timer=setInterval(collect,60000)
 timer.unref()
 void collect()
 return ()=>clearInterval(timer)
}
