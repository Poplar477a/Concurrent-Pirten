import fs from 'node:fs'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {fail} from './safety.mjs'
import {validId} from './limits.mjs'

const types=['DECODE','SEND','DISCONNECTED']
function settings(root){
 const file=join(root,'transport-policy.json')
 const {threshold=3,windowSeconds=60}=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{}
 if(!Number.isInteger(threshold)||threshold<2||threshold>32||
   !Number.isInteger(windowSeconds)||windowSeconds<5||windowSeconds>3600)throw Error('TRANSPORT_POLICY_INVALID')
 return {threshold,windowSeconds}
}
// Separate processes own different batches. Deduplication, counting and latching
// must be one transaction. Acknowledgement never resubmits a request.
function ledger(root,{account,provider},change){
 if(!validId(account)||!['ws','free'].includes(provider))throw Error('TRANSPORT_SCOPE_INVALID')
 const key=account+'@'+provider
 const file=join(root,'transport.sqlite')
 if(!change&&!fs.existsSync(file))return {paused:false}
 const db=new DatabaseSync(file)
 try{
   db.exec('PRAGMA busy_timeout=5000')
   if(change)db.exec('BEGIN IMMEDIATE')
   db.exec('CREATE TABLE IF NOT EXISTS events(scope TEXT, batch TEXT, slot TEXT, kind TEXT, stamp INTEGER, UNIQUE(scope,batch,slot)); CREATE TABLE IF NOT EXISTS holds(scope TEXT PRIMARY KEY, stamp INTEGER, revision TEXT, count INTEGER, threshold INTEGER, windowSeconds INTEGER, through INTEGER DEFAULT 0)')
   const current=()=>db.prepare('SELECT stamp,revision,count,threshold,windowSeconds,through FROM holds WHERE scope=?').get(key)
   if(change)change(db,key,current())
   const row=current()
   if(change)db.exec('COMMIT')
   if(!row?.revision)return {paused:false}
   const {through,...detail}=row
   return {paused:true,...detail}
 }finally{db.close()}
}
export function recordFailure(root,scope,id,slot,kind,now){
 if(!types.includes(kind)||!/^[a-f0-9]{64}$/.test(id)||!/^[a-z][a-z0-9_-]{0,31}$/.test(slot))throw Error('TRANSPORT_EVENT_INVALID')
 const {threshold,windowSeconds}=settings(root)
 return ledger(root,scope,(db,key,old)=>{
   now??=Date.now()
   const {changes}=db.prepare('INSERT OR IGNORE INTO events VALUES(?,?,?,?,?)').run(key,id,slot,kind,now)
   if(!changes)return
   const {n}=db.prepare('SELECT count(*) AS n FROM events WHERE scope=? AND rowid>? AND stamp BETWEEN ? AND ?').get(key,old?.through||0,now-windowSeconds*1000,now)
   if(n>=threshold||old?.revision)
     db.prepare('INSERT OR REPLACE INTO holds VALUES(?,?,?,?,?,?,?)').run(key,old?.stamp||now,randomUUID(),n,threshold,windowSeconds,old?.through||0)
 })
}
export function transportState(root,scope){
 try{settings(root);return ledger(root,scope)}catch{return {paused:true,unavailable:true}}
}
export function requireTransport(root,scope){
 const state=transportState(root,scope)
 if(state.paused)fail('TRANSPORT_HOLD',state.unavailable?'无法核实断流保护状态':'同一账号与接口出现集中断流，暂停新派发','保留在途和已验收成果，核对交接、网络和服务状态。解除暂停不重投旧请求。')
}
export function acknowledge(root,scope,revision){
 return ledger(root,scope,(db,key,old)=>{
   if(!old?.revision||revision!==old.revision)throw Error('STALE_HOLD')
   db.prepare('UPDATE holds SET revision=NULL,through=(SELECT max(rowid) FROM events WHERE scope=?) WHERE scope=?').run(key,key)
 })
}
export function classifySlots(rows){
 const counts={running:0,stream:0,review:0,verified:0,other:0,DECODE:0,SEND:0,DISCONNECTED:0}
 for(const r of rows){
   if(!r.sealed&&r.exit==null&&(r.executorRunning||r.running))counts.running++
   else if(r.notStarted||r.queued)counts.other++
   else if(r.error?.code==='STREAM_INTERRUPTED'){
     counts.stream++
     if(types.includes(r.streamFailure))counts[r.streamFailure]++
   }else if(r.gitAudit==='review'||r.error||r.exit>0||r.providerDenied)counts.review++
   else if(r.exit===0&&r.gitAudit==='verified'&&r.archived&&r.sealed)counts.verified++
   else counts.other++
 }
 return counts
}
