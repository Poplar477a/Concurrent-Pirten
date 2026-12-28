import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {readSidecar,writeSidecar} from './sidecar.mjs'
import {status} from './core.mjs'

const batch='a'.repeat(64),slot='task7'
const data={
 runId:'c'.repeat(32),finishedAt:2000,updatedAt:2001,exit:0,
 callsBefore:9,callsAfter:26,peakBefore:22000,peakAfter:30000,
 commitBefore:'a'.repeat(40),commitAfter:'b'.repeat(40),commitsAdded:1,
 outsideFiles:[],sessionPreserved:true,handoffUpdated:true,handoffSha256:'d'.repeat(64),budgetStage:'normal'
}
const payload={version:1,batch,slot,...data}
function fixture(t){
 const state=fs.mkdtempSync(join(tmpdir(),'pirten-sidecar-'))
 t.after(()=>fs.rmSync(state,{recursive:true,force:true}))
 const dir=join(state,batch)
 fs.mkdirSync(dir)
 return {state,dir,file:join(dir,slot+'.emergency.json'),final:join(dir,slot+'.final')}
}

test('atomic replacement keeps only summary fields and leaves the sibling final intact',t=>{
 const {state,dir,file,final}=fixture(t)
 const sealed=Buffer.from('{"metrics":{"calls":9}}\r\n')
 fs.writeFileSync(final,sealed)
 assert.deepEqual(writeSidecar(state,batch,slot,{...data,sessionId:'private',ownedFiles:['private']}),payload)
 assert.deepEqual(JSON.parse(fs.readFileSync(file)),payload)
 assert.deepEqual(readSidecar(state,batch,slot),payload)
 const next={...payload,runId:'e'.repeat(32),callsAfter:32}
 assert.deepEqual(writeSidecar(state,batch,slot,next),next)
 assert.deepEqual(readSidecar(state,batch,slot),next)
 assert.deepEqual(fs.readFileSync(final),sealed)
 assert.deepEqual(fs.readdirSync(dir).sort(),['task7.emergency.json','task7.final'])
})

test('failed file sync or rename preserves the previous repair and cleans up the temp file',t=>{
 const {state,dir}=fixture(t)
 writeSidecar(state,batch,slot,data)
 for(const method of ['fsyncSync','renameSync']){
  const failing=t.mock.method(fs,method,()=>{throw Error('write failure')})
  assert.equal(writeSidecar(state,batch,slot,{...data,callsAfter:30}),null)
  assert.equal(failing.mock.callCount(),1)
  failing.mock.restore()
  assert.deepEqual(readSidecar(state,batch,slot),payload)
  assert.deepEqual(fs.readdirSync(dir),['task7.emergency.json'])
 }
})

test('batch and slot must be exact strings and missing directories are never created',t=>{
 const {state,dir}=fixture(t)
 const reject=(id,name)=>{
  assert.equal(writeSidecar(state,id,name,data),null)
  assert.equal(readSidecar(state,id,name),null)
 }
 for(const id of [batch.toUpperCase(),batch.slice(1),batch+'0','../'+batch,batch+'/..',[batch],null])reject(id,slot)
 for(const name of ['','../task7','a/b','a\\b','Task7','7task','a'.repeat(33),'task7\n',[slot],null])reject(batch,name)
 reject('e'.repeat(64),slot)
 assert.deepEqual(fs.readdirSync(state),[batch])
 assert.deepEqual(fs.readdirSync(dir),[])
 assert.equal(readSidecar(state,batch,slot),null)
})

test('a linked batch directory and a linked sidecar are never followed or replaced',t=>{
 const {state,dir,file}=fixture(t)
 const target=join(state,'target')
 fs.renameSync(dir,target)
 fs.writeFileSync(join(target,slot+'.emergency.json'),JSON.stringify(payload))
 fs.symlinkSync(target,dir,'junction')
 assert.equal(readSidecar(state,batch,slot),null)
 assert.equal(writeSidecar(state,batch,slot,data),null)
 fs.unlinkSync(dir)
 fs.mkdirSync(dir)
 try{fs.symlinkSync(join(target,slot+'.emergency.json'),file,'file')}
 catch(error){if(error.code==='EPERM')return t.skip('file symlink privilege unavailable');throw error}
 assert.equal(readSidecar(state,batch,slot),null)
 assert.equal(writeSidecar(state,batch,slot,data),null)
 assert(fs.lstatSync(file).isSymbolicLink())
})

test('non-regular, corrupt and oversized files fail closed, including valid JSON over 64 KiB',t=>{
 const {state,file}=fixture(t)
 fs.mkdirSync(file)
 assert.equal(readSidecar(state,batch,slot),null)
 assert.equal(writeSidecar(state,batch,slot,data),null)
 fs.rmdirSync(file)
 const text=JSON.stringify(payload)
 for(const raw of ['','{','null','[]',text.padEnd(65537)]){
  fs.writeFileSync(file,raw)
  assert.equal(readSidecar(state,batch,slot),null)
 }
 fs.writeFileSync(file,text.padEnd(65536))
 assert.deepEqual(readSidecar(state,batch,slot),payload)
})

test('sidecar schema binds identity, session, ownership, hashes and counters on write and read',t=>{
 const {state,file}=fixture(t)
 for(const change of [
  {version:2},{batch:'b'.repeat(64)},{slot:'task8'},{runId:'bad'},{exit:1},
  {finishedAt:-1},{updatedAt:'now'},{callsBefore:-1},{callsAfter:8},{callsAfter:1.5},
  {peakBefore:-1},{peakAfter:Number.MAX_SAFE_INTEGER+1},{commitsAdded:'1'},
  {commitBefore:null},{commitAfter:'<script>'},{outsideFiles:['other']},{outsideFiles:null},
  {sessionPreserved:false},{handoffUpdated:1},{handoffSha256:'bad'},{budgetStage:{}}
 ]){
  const invalid={...payload,...change}
  fs.writeFileSync(file,JSON.stringify(invalid))
  assert.equal(readSidecar(state,batch,slot),null,JSON.stringify(change))
  assert.equal(writeSidecar(state,batch,slot,invalid),null,JSON.stringify(change))
 }
 const {updatedAt,peakBefore,handoffSha256,budgetStage,...minimal}=payload
 fs.writeFileSync(file,JSON.stringify({...minimal,extra:'private'}))
 assert.deepEqual(readSidecar(state,batch,slot),{...minimal,updatedAt:payload.finishedAt})
})

test('v2 status compares calls and commit independently without changing sealed metrics or audit',async t=>{
 const {state,dir,final,file}=fixture(t)
 fs.writeFileSync(join(dir,'plan.json'),JSON.stringify({version:2,w:{project:'demo',tasks:[{slot}]}}))
 const metrics={calls:9,commit:data.commitBefore,peakInput:22000,sealed:true,gitAudit:'review',flags:['below_18']}
 const sealed=Buffer.from(JSON.stringify({result:{slot,exit:1},metrics})+'\n')
 fs.writeFileSync(final,sealed)
 const read=async()=>(await status(batch,undefined,state)).slots[slot]
 const original=await read()
 assert(!Object.hasOwn(original,'emergency'))
 for(const [callsAfter,commitAfter,stale] of [[9,metrics.commit,false],[26,metrics.commit,true],[9,data.commitAfter,true]]){
  writeSidecar(state,batch,slot,{...data,callsAfter,commitAfter,commitsAdded:Number(commitAfter!==metrics.commit)})
  const {emergency,...snapshot}=await read()
  assert.deepEqual(snapshot,original)
  assert.equal(emergency.stale,stale)
  assert.equal(emergency.callsAfter,callsAfter)
  assert.equal(emergency.commitAfter,commitAfter)
  assert.equal(emergency.runId,data.runId)
 }
 fs.writeFileSync(file,'broken')
 assert.deepEqual(await read(),original)
 assert.deepEqual(fs.readFileSync(final),sealed)
})
