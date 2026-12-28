import fs from 'node:fs'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {fail} from './safety.mjs'
import {validId} from './limits.mjs'

let DatabaseSync
try{({DatabaseSync}=await import('node:sqlite'))}catch{DatabaseSync=null}
const types=['DECODE','SEND','DISCONNECTED']
const coded=(code,message)=>Object.assign(new Error(message),{code})
const SCHEMA='CREATE TABLE IF NOT EXISTS events(scope TEXT, batch TEXT, slot TEXT, kind TEXT, stamp INTEGER, UNIQUE(scope,batch,slot)); CREATE TABLE IF NOT EXISTS holds(scope TEXT PRIMARY KEY, stamp INTEGER, revision TEXT, count INTEGER, threshold INTEGER, windowSeconds INTEGER, through INTEGER DEFAULT 0)'
const SELECT='SELECT stamp,revision,count,threshold,windowSeconds,through FROM holds WHERE scope=?'
function settings(root){
 const file=join(root,'transport-policy.json')
 let data={}
 if(fs.existsSync(file)){
  try{
   const parsed=JSON.parse(fs.readFileSync(file,'utf8'))
   if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw Error()
   data=parsed
  }catch{throw coded('TRANSPORT_POLICY_INVALID','transport-policy.json 不是有效的 JSON 对象')}
 }
 const {threshold=3,windowSeconds=60}=data
 if(!Number.isInteger(threshold)||threshold<2||threshold>32||
   !Number.isInteger(windowSeconds)||windowSeconds<5||windowSeconds>3600)
  throw coded('TRANSPORT_POLICY_INVALID','transport-policy.json 阈值或窗口超出允许范围')
 return {threshold,windowSeconds}
}
function driver(){
 if(!DatabaseSync)throw coded('NODE_SQLITE_UNAVAILABLE','断流保护需要 Node.js >= 22.5 内置的 node:sqlite')
 return DatabaseSync
}
function hasHolds(db){
 return !!db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='holds'").get()
}
// Separate processes own different batches. Deduplication, counting and latching
// must be one transaction. Reads never create schema or take the write lock.
function ledger(root,scope,change){
 const account=scope?.account,provider=scope?.provider
 if(!validId(account)||!['ws','free'].includes(provider))throw coded('TRANSPORT_SCOPE_INVALID','断流保护账户或接口无效')
 const key=account+'@'+provider
 const file=join(root,'transport.sqlite')
 if(!change&&!fs.existsSync(file))return {paused:false}
 const Database=driver()
 let db
 try{db=new Database(file)}catch(error){throw coded('TRANSPORT_DB_UNAVAILABLE','无法打开断流保护存储：'+(error.code||'open_failed'))}
 try{
  db.exec('PRAGMA busy_timeout=5000')
  if(change){
   try{db.exec('PRAGMA journal_mode=WAL');db.exec('PRAGMA synchronous=NORMAL')}catch{}
   db.exec('BEGIN IMMEDIATE')
   let row
   try{
    db.exec(SCHEMA)
    const current=()=>db.prepare(SELECT).get(key)
    change(db,key,current())
    row=db.prepare(SELECT).get(key)
    db.exec('COMMIT')
   }catch(error){try{db.exec('ROLLBACK')}catch{};throw error}
   if(!row?.revision)return {paused:false}
   const {through,...detail}=row
   return {paused:true,...detail}
  }
  db.exec('PRAGMA query_only=ON')
  if(!hasHolds(db))return {paused:false}
  const row=db.prepare(SELECT).get(key)
  if(!row?.revision)return {paused:false}
  const {through,...detail}=row
  return {paused:true,...detail}
 }finally{db.close()}
}
export function recordFailure(root,scope,id,slot,kind,now){
 if(!types.includes(kind)||!/^[a-f0-9]{64}$/.test(id)||!/^[a-z][a-z0-9_-]{0,31}$/.test(slot))throw coded('TRANSPORT_EVENT_INVALID','断流事件字段无效')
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
 try{settings(root);return ledger(root,scope)}catch(error){
  const reason=String(error?.code||'TRANSPORT_STORE_UNAVAILABLE').slice(0,64)
  return {paused:true,unavailable:true,reason}
 }
}
export function requireTransport(root,scope){
 const state=transportState(root,scope)
 if(state.paused)fail('TRANSPORT_HOLD',state.unavailable
   ?(state.reason==='TRANSPORT_POLICY_INVALID'?'断流保护策略文件无效':'无法核实断流保护状态')
   :'同一账号与接口出现集中断流，暂停新派发','保留在途和已验收成果，核对交接、网络和服务状态。解除暂停不重投旧请求'+(state.reason?' ['+state.reason+']':''))
}
export function acknowledge(root,scope,revision){
 return ledger(root,scope,(db,key,old)=>{
   if(!old?.revision||typeof revision!=='string'||revision!==old.revision)throw coded('STALE_HOLD','断流保护版本已变化，请先刷新状态')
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
