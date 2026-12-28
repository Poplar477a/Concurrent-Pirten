import fs from 'node:fs'
import {performance} from 'node:perf_hooks'
import {execFileSync} from 'node:child_process'
import {setTimeout as sleep} from 'node:timers/promises'
import {loadPlan} from './isolation.mjs'
import {digest} from './core.mjs'
import {stress} from './stress.mjs'

// The original white-egret scripts require a single shared base. Per-slot
// continuations and their supplemental waves are audited by verify-lineage.
export async function originalStressBatch(batches,readPlan=loadPlan){
 for(const batch of batches){
  if(batch.account!=='commandcode'||batch.slots.length!==32||batch.legacy)continue
  const plan=await readPlan(batch.id)
  const {w,scope,head}=plan
  if(digest(w,head,scope)!==batch.id)throw Error('stress plan digest mismatch')
  if(!scope?.native||!scope.test||scope.parents||scope.previous||scope.recoveryOf)continue
  if(w.tasks.length!==32||!w.tasks.every((t,i)=>t.slot==='task'+(i+1)&&t.slot===batch.slots[i]&&
   t.owned_files?.length===1&&t.owned_files[0]===stress[i].files[0]))continue
  return {batch,plan}
 }
 throw Error('no original 32-slot plugin stress batch')
}

if(process.argv[1]===import.meta.filename)await main()
async function main(){
const base='http://127.0.0.1:18732'
const get=async path=>{
 const r=await fetch(base+path,{headers:{'X-Pirten-View':'1'},signal:AbortSignal.timeout(30000)})
 if(!r.ok)throw Error(String(r.status))
 return r.json()
}
const index=await get('/batches')
const {batch:target}=await originalStressBatch(index.batches)
const path='/batch/'+target.id
const out={start:new Date(),samples:[]}
const file='white-egret-panel.json'
const write=()=>{fs.writeFileSync(file+'.next',JSON.stringify(out,null,2));fs.renameSync(file+'.next',file)}
async function sample(){
 const started=performance.now()
 const {rows,telemetry}=await get(path)
 const ms=Math.round(performance.now()-started)
 const mem=execFileSync('docker.exe',['exec','pirten-vault-v2','grep','MemAvailable','/proc/meminfo'],{windowsHide:true,encoding:'utf8'})
 const count=predicate=>rows.filter(predicate).length
 const row={at:new Date(),ms,rows:rows.length,running:count(r=>r.running),modelHigh:count(r=>r.highEffort&&r.testModelMatched&&r.sessions===1),received:count(r=>r.calls>0),calls:rows.reduce((n,r)=>n+(r.calls||0),0),denied:count(r=>r.providerDenied),error:count(r=>r.error),archived:count(r=>r.archived),released:count(r=>r.released),availableMiB:Math.floor(Number(mem.split(/\s+/)[1])/1024),telemetry}
 out.samples.push(row);write()
 return row
}
const stats=(list)=>{
 const ok=list.filter(x=>x.ok).map(x=>x.ms).sort((a,b)=>a-b)
 const p=n=>ok[Math.ceil(n*ok.length)-1]
 return {requests:list.length,success:ok.length,failures:list.length-ok.length,p50ms:p(.5),p95ms:p(.95),maxMs:p(1)}
}
async function runWave(url,check){
 return Promise.all(Array.from({length:32},async(_,i)=>{
  const t=performance.now()
  try{
   const item=await get(url(i))
   return {ok:check(item),ms:Math.round(performance.now()-t)}
  }catch{return {ok:false}}
 }))
}
console.log(JSON.stringify(await sample()))
const reads=[]
for(let round=0;round<5;round++){
 await sleep(1000)
 reads.push(...await runWave(()=>path,x=>x.rows?.length===32&&new Set(x.rows.map(r=>r.slot)).size===32))
}
out.panel=stats(reads)
out.list=stats(await runWave(()=>'/batches',x=>x.batches?.some(b=>b.id===target.id)))
out.instructions=stats(await runWave(i=>'/instruction/'+target.id+'/'+target.slots[i],x=>x.text?.includes('独占')&&x.text?.includes('测试')))
write()
console.log(JSON.stringify({...out,samples:undefined}))
for(let i=0;i<80;i++){
 const s=await sample()
 if(s.error||s.denied||s.availableMiB<1900)console.log(JSON.stringify(s))
 if((await get('/batches')).batches.find(b=>b.id===target.id)?.state!=='pending')break
 await sleep(9000)
}
}
