import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {prepareToolchain,installToolchain} from './toolchain.mjs'
import {location,vault} from './isolation.mjs'
import {fault} from './safety.mjs'

const cid='a'.repeat(64),owner='b'.repeat(64),kit='c'.repeat(64),vaultId='d'.repeat(64)
const versions={cmake:'3.25.1',ninja:'1.11.1',gpp:'12.2.0'}
const name=location(owner,'task1').name
function fixture({fail,invalid,wrongOwner=false,cached=null}={}){
 const steps=[],scripts=[],copies=[]
 const io={
  async inspect(id,label,net){
   if(id===vault)return vaultId
   assert.deepEqual([id,label,net],[cid,owner,'bridge'])
   return id
  },
  async create(container,identity,net){
   assert.equal(container,location(identity,'toolchain').name)
   assert.equal(net,'bridge')
   steps.push('create')
   return cid
  },
  async docker(...args){
   if(args[0]==='stop'){
    assert.deepEqual(args,['stop','-t','3',cid])
    steps.push('stop')
    return
   }
   if(args[0]==='inspect'&&args[4]==='{{.Image}}')return 'sha256:'+vaultId
   if(args[0]==='inspect')return (wrongOwner?vaultId:owner)+'|/'+name
   const [operation,nonce,id]=args.slice(9,12)
   assert.deepEqual(args.slice(0,8),['exec','-w','/',['verify','publish','stage','latest','remember'].includes(operation)?vaultId:cid,'python3','-I','-B','-c'])
   assert.match(nonce,/^[0-9a-f]{64}$/)
   scripts.push(args[8])
   steps.push(operation)
   if(operation===fail)throw Object.assign(Error('private-data'),{code:1,stderr:'private-data\nKIT_TEST_ERROR_17\n'})
   if(['latest','remember'].includes(operation))assert.equal(nonce,vaultId)
   if(operation==='latest')return JSON.stringify(cached)
   if(operation==='remember')assert.deepEqual(JSON.parse(args[12]),versions)
   if(operation==='download')return invalid==='id'?'../':kit
   if(['install','publish','verify'].includes(operation))assert.equal(id,kit)
   if(operation==='install')return JSON.stringify(invalid==='version'?{}:versions)
  },
  async pipe(source,dest){
   steps.push('pipe')
   copies.push([source,dest])
   if(fail==='pipe')throw Object.assign(Error('private-data'),{code:'TRANSFER_DESTINATION'})
  },
  async removeVerified(id,label,slot){
   assert.equal(id,cid)
   assert.equal(slot,'toolchain')
   steps.push('release')
  }
 }
 return {io,steps,scripts,copies}
}
test('download and compile before publishing one kit, then release the builder',async()=>{
 const {io,steps,scripts,copies}=fixture()
 assert.deepEqual(await prepareToolchain(io),{kit,versions,missing:[]})
 assert.deepEqual(steps,['latest','create','update','download','install','stage','pipe','publish','remember','stop','release'])
 assert.equal(copies[0][0][1],cid)
 assert.equal(copies[0][1][2],vaultId)
 assert.match(copies[0][1][5],/^\/toolchains\/\.incoming-[0-9a-f]{64}$/)
 const driver=scripts[0]
 assert.match(driver,/signed-by=/)
 assert.match(driver,/AllowUnauthenticated=false/)
 assert.match(driver,/--download-only/)
 assert.doesNotMatch(driver,/--allow-unauthenticated|trusted=yes|http:\/\//)
 const checked=spawnSync(process.platform==='win32'?'python.exe':'python3',
   ['-I','-B','-c','import sys,ast;ast.parse(sys.stdin.read())'],{input:driver,encoding:'utf8'})
 assert.equal(checked.status,0,checked.stderr)
})
test('deploy using only verified vault artifacts to a single fresh execution slot',async()=>{
 const {io,steps,copies}=fixture()
 assert.deepEqual(await installToolchain(cid,kit,io),{kit,versions,missing:[]})
 assert.deepEqual(steps,['verify','slot','pipe','install','remember'])
 assert.deepEqual(copies[0][0],['exec',vaultId,'tar','-C','/toolchains/'+kit,'-cf','-','.'])
 assert.equal(copies[0][1][2],cid)
})
test('reuse the verified image receipt without network or replay of a failed check',async()=>{
 const cached={kit,versions}
 const ok=fixture({cached})
 assert.deepEqual(await prepareToolchain(ok.io),{kit,versions,missing:[]})
 assert.deepEqual(ok.steps,['latest','verify'])
 const corrupt=fixture({cached,fail:'verify'})
 await assert.rejects(prepareToolchain(corrupt.io),{stage:'cache'})
 assert.deepEqual(corrupt.steps,['latest','verify'])
 const bad=fixture({cached:{...cached,kit:'../untrusted'}})
 await assert.rejects(prepareToolchain(bad.io),{code:'TOOLCHAIN_BAD_ID'})
 assert.deepEqual(bad.steps,['latest'])
})
test('never use caller paths, unexpected container ownership, or unverified kits',async()=>{
 for(const [id,key] of [['not-an-id',kit],[cid,'../bad'],[cid,kit.toUpperCase()]]){
  const {io,steps}=fixture()
  await assert.rejects(installToolchain(id,key,io),{code:'TOOLCHAIN_BAD_ID'})
  assert.deepEqual(steps,[])
 }
 const {io,steps}=fixture({wrongOwner:true})
 await assert.rejects(installToolchain(cid,kit,io),{code:'TOOLCHAIN_BAD_OWNER'})
 assert.deepEqual(steps,[])
 for(const fail of ['verify','slot','pipe']){
  const f=fixture({fail})
  await assert.rejects(installToolchain(cid,kit,f.io))
  assert.ok(!f.steps.includes('install'))
 }
})
test('do not publish an incomplete kit or repeat a failed operation',async()=>{
 for(const fail of ['update','download','install','stage','pipe']){
  const {io,steps}=fixture({fail})
  await assert.rejects(prepareToolchain(io),e=>{
   const detail=fault(e,e.stage)
   assert.match(detail.code,/^TOOLCHAIN_(?:TEST_ERROR_17|TRANSFER_DESTINATION)$/)
   assert.doesNotMatch(JSON.stringify(detail),/private-data/)
   assert.equal(detail.retryable,false)
   return true
  })
  assert.equal(steps.filter(x=>x===fail).length,1)
  assert.ok(!steps.includes('publish'))
  assert.deepEqual(steps.slice(-2),['stop','release'])
 }
 for(const invalid of ['id','version']){
  const {io,steps}=fixture({invalid})
  await assert.rejects(prepareToolchain(io))
  assert.ok(!steps.includes('stage'))
 }
})
