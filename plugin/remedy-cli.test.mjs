import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {resumeLabel} from './coordinator.mjs'

const here=import.meta.dirname
const script=path.join(here,'remedy.mjs')

function tempHome(t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pirten-remedy-'))
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
 return dir
}
function remedy(args,home){
 const env={...process.env,HOME:home,USERPROFILE:home}
 const result=spawnSync(process.execPath,[script,...args],{cwd:here,encoding:'utf8',timeout:30000,env,windowsHide:true})
 return {status:result.status,signal:result.signal,stdout:result.stdout,stderr:result.stderr}
}
function expectFailure(result,code,{forbid=[]}={}){
 assert.equal(result.signal,null)
 assert.equal(result.status,1)
 assert.equal(result.stdout.trim().split('\n').length,1,'expected a single JSON line, got: '+JSON.stringify(result.stdout))
 assert.equal(result.stdout.endsWith('\n'),true)
 const view=JSON.parse(result.stdout)
 assert.deepEqual(view,{ok:false,code})
 assert.ok(!result.stdout.includes('\n    at '),'stack trace leaked')
 for(const text of forbid)assert.ok(!result.stdout.includes(text),'leaked '+text)
}

test('remedy rejects malformed argument shapes with a JSON error and exit code 1',t=>{
 const home=tempHome(t)
 const cases=[
  [],
  ['bogus'],
  ['bogus','abcdef'],
  ['INSPECT','abcdef'],
  [' inspect','abcdef'],
  ['inspect','abcdef','receipt'],
  ['inspect','abcdef','','until'],
  ['inspect','abcdef','','','intent'],
  ['inspect','abcdef','','','','extra'],
  ['resume'],
  ['resume','abcdef'],
  ['resume','abcdef','receipt'],
  ['resume','abcdef','receipt','999'],
  ['resume','abcdef','receipt','999','wrong-intent'],
  ['resume','abcdef','receipt','999',resumeLabel+' '],
  ['resume','abcdef','receipt','',resumeLabel],
  ['resume','abcdef','','999',resumeLabel],
  ['resume','abcdef','receipt','999',resumeLabel,'extra'],
 ]
 for(const args of cases){
  expectFailure(remedy(args,home),'INVALID_RECOVERY_REQUEST',{forbid:['abcdef','stack']})
 }
 assert.deepEqual(fs.readdirSync(home),[],'invalid arguments must not create state')
})

test('remedy rejects invalid batch prefixes before reading or creating state',t=>{
 const home=tempHome(t)
 const prefixes=['abc','ABCDEF','abcdeg','a'.repeat(65),'../abcdef','abcdef ',' abcdef','abcdef\n','0xabcdef','-abcdef','ab_cdef']
 for(const prefix of prefixes){
  expectFailure(remedy(['inspect',prefix],home),'INVALID_BATCH',{forbid:['../']})
 }
 assert.deepEqual(fs.readdirSync(home),[],'invalid prefixes must not create state')
})

test('remedy accepts the exact resume label and then rejects an invalid batch prefix',t=>{
 const home=tempHome(t)
 expectFailure(remedy(['resume','zz','receipt','999',resumeLabel],home),'INVALID_BATCH')
 // The CLI validates shape only; numeric conversion of "until" happens later in coordinator.
 expectFailure(remedy(['resume','zz','receipt','not-a-number',resumeLabel],home),'INVALID_BATCH')
 assert.deepEqual(fs.readdirSync(home),[])
})

test('remedy refuses a well-formed prefix when the isolated state directory is missing',t=>{
 const home=tempHome(t)
 // Documented current behavior: the raw fs error code is surfaced as the JSON code.
 expectFailure(remedy(['inspect','abcdef'],home),'ENOENT',{forbid:[home]})
 assert.deepEqual(fs.readdirSync(home),[])
})

test('remedy reports AMBIGUOUS_BATCH for an empty isolated state directory',t=>{
 const home=tempHome(t)
 const state=path.join(home,'.dsh','state','pirten')
 fs.mkdirSync(state,{recursive:true})
 expectFailure(remedy(['inspect','abcdef'],home),'AMBIGUOUS_BATCH',{forbid:[home]})
 assert.deepEqual(fs.readdirSync(state),[])
 assert.deepEqual(fs.readdirSync(home),['.dsh'])
})

test('remedy treats zero or multiple prefix matches as ambiguous without modifying state',t=>{
 const home=tempHome(t)
 const state=path.join(home,'.dsh','state','pirten')
 fs.mkdirSync(state,{recursive:true})
 const unrelated=path.join(state,'a'.repeat(64))
 fs.writeFileSync(unrelated,'keep-a')
 expectFailure(remedy(['inspect','bcdefa'],home),'AMBIGUOUS_BATCH',{forbid:[home]})
 assert.equal(fs.readFileSync(unrelated,'utf8'),'keep-a')
 const first=path.join(state,'abcdef'+'0'.repeat(58))
 const second=path.join(state,'abcdef'+'1'.repeat(58))
 fs.writeFileSync(first,'one')
 fs.writeFileSync(second,'two')
 expectFailure(remedy(['inspect','abcdef'],home),'AMBIGUOUS_BATCH',{forbid:[home]})
 assert.deepEqual(fs.readdirSync(state).sort(),[path.basename(first),path.basename(second),path.basename(unrelated)].sort())
 assert.equal(fs.readFileSync(first,'utf8'),'one')
 assert.equal(fs.readFileSync(second,'utf8'),'two')
})
