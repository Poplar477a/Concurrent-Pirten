import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {digest,rememberSession} from './core.mjs'
import {location} from './isolation.mjs'
import {retentionMs,sweepSealed} from './retention.mjs'

const at=Date.now()-retentionMs*2
function setup(t,legacy=false){
 const state=fs.mkdtempSync(join(tmpdir(),'retention-'))
 const slot='task3',cid='1'.repeat(64)
 const w={project:'fixture',tasks:[{slot}]},head='2'.repeat(40)
 const scope=legacy?{native:true}:{native:true,channel:'pirten'}
 const id=digest(w,head,scope),dir=join(state,id)
 fs.mkdirSync(dir)
 const write=(filename,obj)=>fs.writeFileSync(join(dir,filename),JSON.stringify(obj))
 write('plan.json',{w,head,version:2,channel:scope.channel,key:location(id,slot).key})
 write('outcome.json',{status:'needs_review'})
 write(slot+'.prepared',{cid})
 const file=join(dir,slot+'.final')
 const seal=metrics=>write(slot+'.final',{result:{slot,exit:1},metrics:{sealed:true,sealedAt:at,...metrics}})
 seal()
 const archives=[],removed=[]
 const io={
  loadPlan:async()=>({w,head,scope}),
  inspect:async()=>({cid,name:location(id,slot).name,status:'exited'}),
  preserve:async(...args)=>{archives.push(args);return {work:'a'.repeat(64),git:'b'.repeat(64)}},
  remove:async(...args)=>removed.push(args)
 }
 const run=(now=at+retentionMs,preview=false)=>sweepSealed({state,io,now,preview})
 const repair=phase=>{
  const folder=join(state,'emergency')
  fs.mkdirSync(folder,{recursive:true})
  fs.writeFileSync(join(folder,'a'.repeat(32)+'.json'),JSON.stringify({batch:id,slot,phase,finishedAt:at+500}))
 }
 t.after(()=>{
  for(const folder of [dir,join(state,'emergency'),state]){
   if(!fs.existsSync(folder))continue
   for(const name of fs.readdirSync(folder))fs.unlinkSync(join(folder,name))
   fs.rmdirSync(folder)
  }
 })
 return {state,slot,cid,id,io,archives,removed,run,repair,write,seal,file,read:()=>JSON.parse(fs.readFileSync(file)).metrics}
}
test('six hours from sealing, including successful archived tasks; preview and rerun never delete twice',async t=>{
 const f=setup(t)
 assert.equal(retentionMs,21600000)
 f.seal({archived:true,gitAudit:'verified'})
 assert.equal((await f.run(at+retentionMs-1)).waiting,1)
 assert.equal((await f.run(undefined,true)).due,1)
 assert.equal(f.removed.length,0)
 assert.equal((await f.run()).released,1)
 assert.equal((await f.run()).released,0)
 assert.equal(f.archives.length,0)
 assert.deepEqual(f.removed,[[f.cid,f.id,f.slot]])
 assert.equal(f.read().releaseReason,'retention')
})
test('legacy native records use the final timestamp and preserve the worktree before exact deletion',async t=>{
 const f=setup(t,true)
 f.seal({sealedAt:undefined,uncommitted:true})
 const old=Math.ceil(fs.statSync(f.file).mtimeMs)
 assert.equal((await f.run(old+retentionMs-1)).waiting,1)
 assert.equal((await f.run(old+retentionMs)).released,1)
 assert.equal(f.read().workArchive.work,'a'.repeat(64))
 assert.equal(f.read().sealedAt,old)
 assert.equal(f.archives.length,1)
})
test('emergency reservations and late repairs postpone expiry, including during work copy',async t=>{
 const f=setup(t)
 for(const phase of ['reserved','launched']){
  f.repair(phase)
  assert.equal((await f.run()).due,0)
 }
 f.repair('done')
 assert.equal((await f.run()).waiting,1)
 const save=f.io.preserve
 f.io.preserve=async(...args)=>{f.repair('reserved');return save(...args)}
 assert.equal((await f.run(at+retentionMs+500)).released,0)
 assert.equal(f.removed.length,0)
 f.io.preserve=save
 f.repair('done')
 assert.equal((await f.run(at+retentionMs+500)).released,1)
})
test('active seats, unsealed records, wrong evidence, invalid stamps and failed archives never delete',async t=>{
 const f=setup(t)
 fs.writeFileSync(join(f.state,'seat-0'),f.id)
 await f.run()
 fs.unlinkSync(join(f.state,'seat-0'))
 for(const invalid of [{sealed:false},{released:true},{running:true},{sealedAt:0},{sealedAt:'bad'}]){
   f.seal(invalid)
   await f.run()
 }
 f.seal()
 const inspect=f.io.inspect
 f.io.inspect=async()=>({...await inspect(),status:'running'})
 await f.run()
 f.io.inspect=async()=>({...await inspect(),cid:'2'.repeat(64)})
 await f.run()
 f.io.inspect=inspect
 f.io.preserve=async()=>{throw Error()}
 assert.equal((await f.run()).failed,1)
 f.write('outcome.json',{status:'pending'})
 assert.equal((await f.run()).due,0)
 assert.equal(f.removed.length,0)
})
test('a crash after removal can be reconciled from the stored container receipt',async t=>{
 const f=setup(t)
 f.io.remove=async()=>{throw Error()}
 assert.equal((await f.run()).failed,1)
 assert.equal(f.read().retiring,f.cid)
 assert.ok(!f.read().released)
 f.io.absent=async cid=>cid===f.cid
 assert.equal((await f.run()).released,1)
 assert.equal(f.read().released,true)
 assert.equal(f.read().retiring,undefined)
})

test('private session index keeps 128 unique IDs across batches and preserves invalid evidence',async t=>{
 const root=fs.mkdtempSync(join(tmpdir(),'sessions-'))
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
 const path=join(root,'recent-sessions.json'),batch='a'.repeat(64)
 const sid=i=>'11111111-aaaa-bbbb-cccc-'+String(i).padStart(12,'0')
 const rows=()=>JSON.parse(fs.readFileSync(path,'utf8'))
 assert.equal(await rememberSession(root,batch,'task7','invalid'),false)
 assert.equal(fs.existsSync(path),false)
 for(let i=0;i<130;i++)assert.ok(await rememberSession(root,batch,'task7',sid(i)))
 await rememberSession(root,'b'.repeat(64),'task1',sid(20))
 assert.equal(rows().length,128)
 assert.equal(new Set(rows().map(r=>r.sessionId)).size,128)
 assert.equal(rows()[0].sessionId,sid(20))
 assert.equal(rows()[0].slot,'task1')
 assert.equal(rows().at(-1).sessionId,sid(2))
 await sweepSealed({state:root,now:Date.now()+retentionMs})
 assert.equal(rows().length,128)
 if(process.platform!=='win32')assert.equal(fs.statSync(path).mode&0o777,0o600)
 fs.writeFileSync(path,'[]!')
 await assert.rejects(rememberSession(root,batch,'task1',sid(130)))
 assert.equal(fs.readFileSync(path,'utf8'),'[]!')
})
