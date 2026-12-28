import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {pathToFileURL} from 'node:url'

const here=import.meta.dirname
const worker=path.join(here,'worker.mjs')

function tempHome(t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pirten-worker-'))
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
 return dir
}
function runNode(args,home){
 const env={...process.env,HOME:home,USERPROFILE:home}
 return spawnSync(process.execPath,args,{cwd:here,encoding:'utf8',timeout:30000,env,windowsHide:true})
}

test('worker module has no exported helpers and importing without a batch id is inert',t=>{
 const home=tempHome(t)
 const code=`const m=await import(${JSON.stringify(pathToFileURL(worker).href)});console.log(JSON.stringify(Object.keys(m)))`
 const result=runNode(['--input-type=module','-e',code],home)
 assert.equal(result.status,0,result.stderr)
 assert.equal(result.stdout.trim(),'[]')
 assert.deepEqual(fs.readdirSync(home),[])
})

test('worker ignores missing, malformed or non-lowercase-hex batch arguments',t=>{
 const home=tempHome(t)
 const state=path.join(home,'.dsh','state','pirten')
 fs.mkdirSync(state,{recursive:true})
 fs.writeFileSync(path.join(state,'sentinel'),'keep')
 const ids=[
  [],
  ['not-a-batch'],
  ['g'.repeat(64)],
  ['A'.repeat(64)],
  ['a'.repeat(63)],
  ['a'.repeat(65)],
  ['../'+'a'.repeat(64)],
  ['a'.repeat(64)+'\n'],
  ['a'.repeat(32)+'-'+'b'.repeat(31)],
 ]
 for(const args of ids){
  const result=runNode([worker,...args],home)
  assert.equal(result.signal,null,JSON.stringify(args))
  assert.equal(result.status,0,JSON.stringify(args)+' stderr='+result.stderr)
  assert.equal(result.stdout,'',JSON.stringify(args))
  assert.deepEqual(fs.readdirSync(state),['sentinel'],JSON.stringify(args))
  assert.equal(fs.readFileSync(path.join(state,'sentinel'),'utf8'),'keep')
 }
 assert.deepEqual(fs.readdirSync(home),['.dsh'])
})
