import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {activeEmergencyCount,switchAccount,updateLimit} from './limits.mjs'

function state(t){
 const dir=fs.mkdtempSync(join(tmpdir(),'pirten-limits-'))
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
 return dir
}
function repair(dir,name,phase,createdAt=Date.now()){
 fs.mkdirSync(join(dir,'emergency'),{recursive:true})
 fs.writeFileSync(join(dir,'emergency',name+'.json'),JSON.stringify({phase,createdAt}))
}

for(const phase of ['reserved','launched']){
 test(phase+' repair alone blocks account switching',t=>{
  const dir=state(t)
  repair(dir,'run',phase)
  assert.equal(activeEmergencyCount(dir),1)
  assert.equal(switchAccount({id:'developer',rev:0},dir),null)
  assert.equal(fs.existsSync(join(dir,'limits.json')),false)
 })
}

test('repairs expire at exactly 45 minutes',t=>{
 const dir=state(t),createdAt=1000
 repair(dir,'run','launched',createdAt)
 assert.equal(activeEmergencyCount(dir,createdAt+45*60*1000-1),1)
 assert.equal(activeEmergencyCount(dir,createdAt+45*60*1000),0)
})

test('stale, finished and invalid records do not block account switching',t=>{
 const dir=state(t),path=join(dir,'emergency'),now=Date.now()
 repair(dir,'stale','reserved',now-46*60*1000)
 repair(dir,'finished','done',now)
 repair(dir,'string-time','launched',String(now))
 const valid={phase:'reserved',createdAt:now}
 fs.writeFileSync(join(path,'partial.json.tmp'),JSON.stringify(valid))
 fs.writeFileSync(join(path,'corrupt.json'),'{')
 fs.writeFileSync(join(path,'array.json'),JSON.stringify([valid]))
 fs.writeFileSync(join(path,'null.json'),'null')
 fs.writeFileSync(join(path,'number.json'),'42')
 fs.mkdirSync(join(path,'directory.json'))
 assert.equal(activeEmergencyCount(dir,now),0)
 assert.equal(switchAccount({id:'developer',rev:0},dir).account,'developer')
})

test('a missing emergency directory allows normal policy changes',t=>{
 const dir=state(t)
 assert.equal(activeEmergencyCount(dir),0)
 assert.equal(updateLimit({limit:1,rev:0},dir).limit,1)
 assert.equal(switchAccount({id:'developer',rev:1},dir).account,'developer')
 assert.equal(fs.existsSync(join(dir,'emergency')),false)
})

test('the limit can equal or exceed the number of active repairs',t=>{
 const dir=state(t),path=join(dir,'limits.json')
 const initial=JSON.stringify({account:'original',limit:2,confirmed:32,rev:1})
 fs.writeFileSync(path,initial)
 repair(dir,'first','reserved')
 repair(dir,'second','launched')
 assert.equal(activeEmergencyCount(dir),2)
 assert.equal(updateLimit({limit:1,rev:1},dir),null)
 assert.equal(fs.readFileSync(path,'utf8'),initial)
 assert.equal(updateLimit({limit:2,rev:1},dir).limit,2)
 assert.equal(updateLimit({limit:4,rev:2},dir).limit,4)
 assert.equal(updateLimit({limit:2,rev:3},dir).limit,2)
})

test('active repairs preserve limit, revision, quota and developer checks',t=>{
 const dir=state(t)
 repair(dir,'run','reserved')
 assert.equal(updateLimit({limit:3,rev:0,confirmQuota:3},dir),null)
 assert.equal(updateLimit({limit:2,rev:1},dir),null)
 assert.equal(updateLimit({limit:4,rev:0},dir),null)
 assert.equal(updateLimit({limit:4,rev:0,confirmQuota:4},dir).limit,4)
 repair(dir,'run','done')
 assert.equal(switchAccount({id:'developer',rev:1},dir).account,'developer')
 repair(dir,'next','launched')
 assert.equal(updateLimit({limit:8,rev:2},dir),null)
 assert.equal(updateLimit({limit:8,account:'original',rev:2,confirmQuota:8},dir),null)
 assert.equal(updateLimit({limit:8,account:'developer',rev:2,confirmQuota:8},dir).limit,8)
 assert.equal(updateLimit({limit:4,rev:2},dir),null)
 assert.equal(updateLimit({limit:64,rev:3,confirmQuota:64},dir),null)
 assert.equal(updateLimit({limit:16,rev:3,confirmQuota:16},dir).limit,16)
 assert.equal(updateLimit({limit:32,rev:4,confirmQuota:32},dir).limit,32)
 assert.equal(updateLimit({limit:2,rev:5},dir).limit,2)
})

test('account switching still checks revision, account, seats, active file and unsettled batches',t=>{
 const dir=state(t),change={id:'developer',rev:0}
 assert.equal(switchAccount({id:'developer',rev:1},dir),null)
 assert.equal(switchAccount({id:'unknown',rev:0},dir),null)
 for(const name of ['seat-0','active']){
  fs.writeFileSync(join(dir,name),'')
  assert.equal(switchAccount(change,dir),null)
  fs.unlinkSync(join(dir,name))
 }
 const batch=join(dir,'a'.repeat(64))
 fs.mkdirSync(batch)
 fs.writeFileSync(join(batch,'plan.json'),'{}')
 assert.equal(switchAccount(change,dir),null)
 fs.writeFileSync(join(batch,'outcome.json'),'{}')
 assert.equal(switchAccount(change,dir).account,'developer')
})

test('32 active repairs occupy the entire confirmed developer quota',t=>{
 const dir=state(t)
 assert.equal(switchAccount({id:'developer',rev:0},dir).account,'developer')
 assert.equal(updateLimit({limit:32,rev:1,confirmQuota:32},dir).limit,32)
 for(let i=0;i<32;i++)repair(dir,'run-'+i,'launched')
 assert.equal(activeEmergencyCount(dir),32)
 assert.equal(updateLimit({limit:16,rev:2},dir),null)
 assert.equal(updateLimit({limit:32,rev:2},dir).limit,32)
 assert.equal(switchAccount({id:'original',rev:3},dir),null)
})
