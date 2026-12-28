import fs from 'node:fs'
import {fail} from './safety.mjs'

// Strict validation for plugin state files. Validation is read-only: records are
// never repaired, rewritten or mutated here. Errors expose only the state kind
// and a concise reason (never file contents, paths or secrets).
//
// Validated zone field set:
//   identity : workspace (64 hex), session (64 hex),
//              project === 'zone-' + session.slice(0,28),
//              head (40 hex, required unless legacyHeadless and no baseline was
//              ever opened), id (64 hex, optional)
//   booleans : blank, maa, test, review, published, diverged, sourceOnly
//   recycled : boolean OR quarantine object {quarantined?: boolean, receipt?: string}
//              (legacy zone.py recycle results are objects, not booleans)
//   known    : urls (string[]), kit (string), testSession (64 hex),
//              dispatchedTurn (non-negative integer), lastCheckTurn (integer),
//              requestHash (64 hex), previousJob (64 hex), originHead (40 hex),
//              count (integer), report (string)
//   other    : any additional own field is preserved as long as it is JSON-safe
//              plain data; prototype-pollution keys and accessors are rejected.
// schemaVersion, when present, must be the integer 1 on every record kind.

const HEX64=/^[a-f0-9]{64}$/
const HEX40=/^[a-f0-9]{40}$/
const SLOT=/^[a-z][a-z0-9_-]{0,31}$/
const SAFE_REL=/^[\w-][\w.-]*(?:\/[\w-][\w.-]*)*$/
const FORBIDDEN=new Set(['__proto__','constructor','prototype'])
const MAX_BYTES=8*1024*1024
const MAX_DEPTH=64
const MAX_NODES=200000

function invalid(kind,reason){
 fail('STATE_INVALID',kind+' 状态记录无效：'+reason,'保留原文件，核对后再处理，禁止自动覆盖或修复')
}

export function isPlainObject(value){
 if(value===null||typeof value!=='object'||Array.isArray(value))return false
 const proto=Object.getPrototypeOf(value)
 return proto===Object.prototype||proto===null
}

function scan(value,kind,stack,depth,state){
 if(depth>MAX_DEPTH)invalid(kind,'嵌套层级过深')
 state.nodes++
 if(state.nodes>MAX_NODES)invalid(kind,'结构过大')
 if(value===null||value===undefined||typeof value==='string'||typeof value==='boolean')return
 if(typeof value==='number'){
  if(!Number.isFinite(value))invalid(kind,'包含非有限数值')
  return
 }
 if(typeof value!=='object')invalid(kind,'包含非 JSON 值')
 if(stack.has(value))invalid(kind,'包含循环引用')
 if(Array.isArray(value)){
  if(value.length>100000)invalid(kind,'数组过大')
  for(const key of Object.getOwnPropertyNames(value)){
   if(key==='length')continue
   if(!/^(?:0|[1-9]\d*)$/.test(key)||Number(key)>=value.length)invalid(kind,'数组包含异常属性')
  }
  stack.add(value)
  for(let i=0;i<value.length;i++){
   if(!Object.prototype.hasOwnProperty.call(value,i))invalid(kind,'数组不能为稀疏数组')
   scan(value[i],kind,stack,depth+1,state)
  }
  stack.delete(value)
  return
 }
 if(!isPlainObject(value))invalid(kind,'包含非普通对象')
 if(Object.getOwnPropertySymbols(value).length)invalid(kind,'包含符号键')
 stack.add(value)
 for(const key of Object.getOwnPropertyNames(value)){
  if(FORBIDDEN.has(key))invalid(kind,'包含禁止的属性名 '+key)
  const desc=Object.getOwnPropertyDescriptor(value,key)
  if(!desc||desc.get||desc.set||!('value' in desc))invalid(kind,'包含访问器属性')
  scan(desc.value,kind,stack,depth+1,state)
 }
 stack.delete(value)
}

function assertJsonSafe(value,kind){
 scan(value,kind,new Set(),0,{nodes:0})
}

function checkSchemaVersion(record,kind){
 if(record.schemaVersion!==undefined&&record.schemaVersion!==1)invalid(kind,'schemaVersion 必须为整数 1')
}

function optionalBoolean(record,key,kind){
 if(record[key]!==undefined&&typeof record[key]!=='boolean')invalid(kind,key+' 必须为布尔值')
}

function hexField(value,pattern,kind,label){
 if(typeof value!=='string'||!pattern.test(value))invalid(kind,label+' 格式无效')
}

function safeRelativeFile(value){
 return typeof value==='string'&&value.length>0&&value.length<=180&&SAFE_REL.test(value)&&
  !value.split('/').some(part=>part==='.'||part==='..')
}

function checkRecycled(value,kind){
 if(value===undefined||typeof value==='boolean')return
 if(!isPlainObject(value))invalid(kind,'recycled 必须为布尔值或隔离记录对象')
 if(value.quarantined!==undefined&&typeof value.quarantined!=='boolean')invalid(kind,'recycled.quarantined 必须为布尔值')
 if(value.receipt!==undefined&&typeof value.receipt!=='string')invalid(kind,'recycled.receipt 必须为字符串')
}

function stateFileStat(path,kind){
 let stat
 try{stat=fs.lstatSync(path)}catch(error){
  const code=typeof error?.code==='string'&&/^[A-Z0-9_]+$/.test(error.code)?'（'+error.code+'）':''
  invalid(kind,'文件不可读'+code)
 }
 if(stat.isSymbolicLink())invalid(kind,'拒绝读取符号链接')
 if(!stat.isFile())invalid(kind,'不是普通文件')
 if(stat.size>MAX_BYTES)invalid(kind,'文件过大')
}

export function readJsonState(path,kind='state'){
 if(typeof kind!=='string'||!kind)kind='state'
 if(typeof path!=='string'||!path)invalid(kind,'路径无效')
 stateFileStat(path,kind)
 let text
 try{text=fs.readFileSync(path,'utf8')}catch(error){
  const code=typeof error?.code==='string'&&/^[A-Z0-9_]+$/.test(error.code)?'（'+error.code+'）':''
  invalid(kind,'文件不可读'+code)
 }
 let data
 try{data=JSON.parse(text)}catch{invalid(kind,'JSON 解析失败')}
 assertJsonSafe(data,kind)
 return data
}

export function validateZone(record,expected,options={}){
 const kind='zone'
 if(!isPlainObject(record))invalid(kind,'必须是普通对象')
 assertJsonSafe(record,kind)
 checkSchemaVersion(record,kind)
 hexField(record.workspace,HEX64,kind,'workspace')
 hexField(record.session,HEX64,kind,'session')
 if(typeof record.project!=='string'||record.project!=='zone-'+record.session.slice(0,28))invalid(kind,'project 与 session 不匹配')
 if(record.head===undefined){
  const legacyAllowed=options.legacyHeadless===true&&record.blank!==false&&record.published!==true
  if(!legacyAllowed)invalid(kind,'head 格式无效')
 }else hexField(record.head,HEX40,kind,'head')
 if(record.id!==undefined)hexField(record.id,HEX64,kind,'id')
 for(const key of ['blank','maa','test','review','published','diverged','sourceOnly'])optionalBoolean(record,key,kind)
 checkRecycled(record.recycled,kind)
 if(record.urls!==undefined&&(!Array.isArray(record.urls)||record.urls.some(url=>typeof url!=='string')))invalid(kind,'urls 必须为字符串数组')
 if(record.kit!==undefined&&typeof record.kit!=='string')invalid(kind,'kit 必须为字符串')
 if(record.testSession!==undefined)hexField(record.testSession,HEX64,kind,'testSession')
 for(const key of ['dispatchedTurn'])if(record[key]!==undefined&&(!Number.isSafeInteger(record[key])||record[key]<0))invalid(kind,key+' 必须为非负整数')
 if(record.lastCheckTurn!==undefined&&!Number.isSafeInteger(record.lastCheckTurn))invalid(kind,'lastCheckTurn 必须为整数')
 if(record.count!==undefined&&!Number.isSafeInteger(record.count))invalid(kind,'count 必须为整数')
 if(record.requestHash!==undefined)hexField(record.requestHash,HEX64,kind,'requestHash')
 if(record.previousJob!==undefined)hexField(record.previousJob,HEX64,kind,'previousJob')
 if(record.originHead!==undefined)hexField(record.originHead,HEX40,kind,'originHead')
 if(record.report!==undefined&&typeof record.report!=='string')invalid(kind,'report 必须为字符串')
 if(expected){
  for(const key of ['workspace','session','project','head','id']){
   if(expected[key]!==undefined&&record[key]!==expected[key])invalid(kind,key+' 与预期不一致')
  }
 }
 return record
}

// Sibling session records inspected by checkWriters predate the full schema in
// legacy fixtures: only the reference fields actually used for ownership are
// required. Real zone records satisfy this too.
export function validateZoneReference(record,expected){
 const kind='zone'
 if(!isPlainObject(record))invalid(kind,'必须是普通对象')
 assertJsonSafe(record,kind)
 checkSchemaVersion(record,kind)
 if(typeof record.workspace!=='string'||!record.workspace||record.workspace.length>128||/[\u0000-\u001f]/.test(record.workspace))invalid(kind,'workspace 格式无效')
 hexField(record.session,HEX64,kind,'session')
 if(record.project!==undefined&&record.project!=='zone-'+record.session.slice(0,28))invalid(kind,'project 与 session 不匹配')
 if(record.head!==undefined)hexField(record.head,HEX40,kind,'head')
 if(record.id!==undefined)hexField(record.id,HEX64,kind,'id')
 for(const key of ['blank','maa','test','review','published','diverged','sourceOnly'])optionalBoolean(record,key,kind)
 checkRecycled(record.recycled,kind)
 if(expected){
  for(const key of ['workspace','session','project','head','id']){
   if(expected[key]!==undefined&&record[key]!==expected[key])invalid(kind,key+' 与预期不一致')
  }
 }
 return record
}

function validateTask(task,kind){
 if(!isPlainObject(task))invalid(kind,'任务必须是普通对象')
 if(typeof task.slot!=='string'||!SLOT.test(task.slot))invalid(kind,'任务 slot 格式无效')
 if(!Array.isArray(task.owned_files)||!task.owned_files.length||task.owned_files.length>1024)invalid(kind,'任务 owned_files 必须为非空数组')
 for(const file of task.owned_files)if(!safeRelativeFile(file))invalid(kind,'任务 owned_files 必须是安全的相对路径')
 if(typeof task.task!=='string'||!task.task.trim())invalid(kind,'任务 task 必须为非空字符串')
 if(typeof task.acceptance!=='string'||!task.acceptance.trim())invalid(kind,'任务 acceptance 必须为非空字符串')
 return task
}

export function validatePlan(plan){
 const kind='plan'
 if(!isPlainObject(plan))invalid(kind,'必须是普通对象')
 assertJsonSafe(plan,kind)
 checkSchemaVersion(plan,kind)
 if(typeof plan.account!=='string'||!plan.account.trim())invalid(kind,'account 必须为非空字符串')
 if(plan.channel!=='pirten')invalid(kind,'channel 必须为 pirten')
 hexField(plan.head,HEX40,kind,'head')
 if(typeof plan.key!=='string'||!plan.key.trim())invalid(kind,'key 必须为非空字符串')
 if(!Number.isInteger(plan.version))invalid(kind,'version 必须为整数')
 if(!isPlainObject(plan.w))invalid(kind,'w 必须为普通对象')
 if(!Array.isArray(plan.w.tasks)||!plan.w.tasks.length||plan.w.tasks.length>1024)invalid(kind,'w.tasks 必须为非空数组')
 for(const task of plan.w.tasks)validateTask(task,kind)
 return plan
}

// Runner plans stored through isolation.savePlan have the shape
// {w, head, scope, until} and carry the full task list in w.
export function validateStoredPlan(plan){
 const kind='plan'
 if(!isPlainObject(plan))invalid(kind,'必须是普通对象')
 assertJsonSafe(plan,kind)
 checkSchemaVersion(plan,kind)
 hexField(plan.head,HEX40,kind,'head')
 if(!isPlainObject(plan.scope))invalid(kind,'scope 必须为普通对象')
 if(!isPlainObject(plan.w))invalid(kind,'w 必须为普通对象')
 if(!Array.isArray(plan.w.tasks)||!plan.w.tasks.length||plan.w.tasks.length>4096)invalid(kind,'w.tasks 必须为非空数组')
 for(const task of plan.w.tasks)validateTask(task,kind)
 return plan
}

function validateCounts(value,kind,label){
 if(!isPlainObject(value))invalid(kind,label+' 必须为普通对象')
 for(const key of ['prepared','executing']){
  if(value[key]!==undefined&&(!Number.isSafeInteger(value[key])||value[key]<0))invalid(kind,label+'.'+key+' 必须为非负整数')
 }
 return value
}

export function validateOutcome(outcome){
 const kind='outcome'
 if(!isPlainObject(outcome))invalid(kind,'必须是普通对象')
 assertJsonSafe(outcome,kind)
 checkSchemaVersion(outcome,kind)
 if(typeof outcome.status!=='string'||!outcome.status||outcome.status.length>64||/[\u0000-\u001f]/.test(outcome.status))invalid(kind,'status 必须为有效字符串')
 if(outcome.results!==undefined){
  if(!Array.isArray(outcome.results))invalid(kind,'results 必须为数组')
  for(const item of outcome.results){
   if(!isPlainObject(item))invalid(kind,'results 项必须为普通对象')
   if(typeof item.slot!=='string'||!SLOT.test(item.slot))invalid(kind,'results 项 slot 格式无效')
   if(item.exit!==undefined&&item.exit!==null&&!Number.isInteger(item.exit))invalid(kind,'results 项 exit 必须为整数或 null')
   if(item.seconds!==undefined&&(typeof item.seconds!=='number'||!Number.isFinite(item.seconds)))invalid(kind,'results 项 seconds 必须为有限数值')
  }
 }
 if(outcome.started!==undefined)validateCounts(outcome.started,kind,'started')
 if(outcome.peaks!==undefined)validateCounts(outcome.peaks,kind,'peaks')
 if(outcome.pause!==undefined&&outcome.pause!==null){
  if(!isPlainObject(outcome.pause))invalid(kind,'pause 必须为普通对象或 null')
  if(outcome.pause.reason!==undefined&&typeof outcome.pause.reason!=='string')invalid(kind,'pause.reason 必须为字符串')
  if(outcome.pause.slot!==undefined&&outcome.pause.slot!==null&&(typeof outcome.pause.slot!=='string'||!SLOT.test(outcome.pause.slot)))invalid(kind,'pause.slot 格式无效')
 }
 if(outcome.error!==undefined&&outcome.error!==null&&!isPlainObject(outcome.error))invalid(kind,'error 必须为普通对象或 null')
 return outcome
}

export function validateFinal(final,slot){
 const kind='final'
 if(!isPlainObject(final))invalid(kind,'必须是普通对象')
 assertJsonSafe(final,kind)
 checkSchemaVersion(final,kind)
 if(!isPlainObject(final.result))invalid(kind,'result 必须为普通对象')
 if(typeof final.result.slot!=='string'||!SLOT.test(final.result.slot))invalid(kind,'result.slot 格式无效')
 if(!Object.prototype.hasOwnProperty.call(final.result,'exit')||!(final.result.exit===null||Number.isInteger(final.result.exit)))invalid(kind,'result.exit 必须为整数或 null')
 if(final.result.seconds!==undefined&&(typeof final.result.seconds!=='number'||!Number.isFinite(final.result.seconds)))invalid(kind,'result.seconds 必须为有限数值')
 if(!isPlainObject(final.metrics))invalid(kind,'metrics 必须为普通对象')
 const m=final.metrics
 if(m.calls!==undefined&&(typeof m.calls!=='number'||!Number.isFinite(m.calls)))invalid(kind,'metrics.calls 必须为数值')
 if(m.phase!==undefined&&(typeof m.phase!=='string'||m.phase.length>64||/[\u0000-\u001f]/.test(m.phase)))invalid(kind,'metrics.phase 必须为字符串')
 if(m.flags!==undefined){
  if(!Array.isArray(m.flags)||m.flags.some(flag=>typeof flag!=='string'||flag.length>128))invalid(kind,'metrics.flags 必须为字符串数组')
 }
 if(m.gitAudit!==undefined&&typeof m.gitAudit!=='string')invalid(kind,'metrics.gitAudit 必须为字符串')
 for(const key of ['sealed','archived','released','notStarted','uncommitted'])optionalBoolean(m,key,kind)
 if(m.error!==undefined&&m.error!==null&&!isPlainObject(m.error))invalid(kind,'metrics.error 必须为普通对象或 null')
 if(slot!==undefined&&final.result.slot!==slot)invalid(kind,'slot 与预期不一致')
 return final
}

export function readZone(path,expected,options){
 return validateZone(readJsonState(path,'zone'),expected,options)
}

export function readZoneReference(path,expected){
 return validateZoneReference(readJsonState(path,'zone'),expected)
}

export function readPlan(path){
 return validatePlan(readJsonState(path,'plan'))
}

export function readStoredPlan(path){
 return validateStoredPlan(readJsonState(path,'plan'))
}

export function readOutcome(path){
 return validateOutcome(readJsonState(path,'outcome'))
}

export function readFinal(path,slot){
 return validateFinal(readJsonState(path,'final'),slot)
}
