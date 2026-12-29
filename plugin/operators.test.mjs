import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {operatorPause,setOperatorPause,updateOperatorPause} from './operators.mjs'

const marker='pirten:operator:no-new-sessions:v1'
const day=24*60*60*1000
const account='p0123456789abcdef0123456789abcdef'
const otherAccount='pabcdef0123456789abcdef0123456789'

function state(t){
 const dir=fs.mkdtempSync(join(tmpdir(),'pirten-operators-'))
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
 return dir
}

function hold(dir,id,until,contents=''){
 const path=join(dir,'hold-'+id+'-'+until)
 fs.writeFileSync(path,contents)
 return path
}

test('fresh installations have no manual pause and reads do not create state',t=>{
 const dir=join(state(t),'not-created','pirten')
 assert.equal(operatorPause(dir,account),0)
 assert.equal(fs.existsSync(dir),false)
})

test('returns only a live ordinary manual marker and expires at the boundary',t=>{
 const dir=state(t),now=Date.now()
 hold(dir,account,now-1,marker)
 hold(dir,account,now,marker)
 assert.equal(operatorPause(dir,account),0)
 hold(dir,account,now+day,marker)
 hold(dir,account,now+day+1)
 assert.equal(operatorPause(dir,account),now+day)
})

test('new pauses last 24 hours and use the returned version',t=>{
 const dir=state(t),before=Date.now()
 const until=setOperatorPause(dir,account,0,true)
 const after=Date.now()
 assert.ok(until>=before+day)
 assert.ok(until<=after+day)
 assert.equal(operatorPause(dir,account),until)
 assert.equal(setOperatorPause(dir,account,until,false),0)
 assert.equal(operatorPause(dir,account),0)
})

test('same-account concurrent versions reject the stale writer',t=>{
 const dir=state(t)
 const until=setOperatorPause(dir,account,0,true)
 assert.throws(()=>setOperatorPause(dir,account,0,true),/stale pause/)
 assert.throws(()=>setOperatorPause(dir,account,until-1,false),/stale pause/)
 assert.equal(setOperatorPause(dir,account,until,false),0)
})

test('an account cannot remove another account pause',t=>{
 const dir=state(t)
 const until=setOperatorPause(dir,account,0,true)
 assert.throws(()=>setOperatorPause(dir,otherAccount,until,false),/stale pause/)
 assert.equal(operatorPause(dir,account),until)
 assert.equal(operatorPause(dir,otherAccount),0)
})

test('links and non-regular files are ignored',t=>{
 const dir=state(t),now=Date.now()
 const source=join(dir,'marker-source')
 fs.writeFileSync(source,marker)
 fs.linkSync(source,join(dir,'hold-'+account+'-'+(now+100)))
 fs.mkdirSync(join(dir,'hold-'+account+'-'+(now+200)))
 assert.equal(operatorPause(dir,account),0)
})

test('symbolic links are ignored when the platform permits them',t=>{
 const dir=state(t),now=Date.now()
 const source=join(dir,'marker-source')
 const link=join(dir,'hold-'+account+'-'+(now+100))
 fs.writeFileSync(source,marker)
 try{fs.symlinkSync(source,link)}catch(e){
  if(e.code==='EPERM'||e.code==='EACCES'||e.code==='ENOTSUP'){t.skip('symbolic links unavailable');return}
  throw e
 }
 assert.equal(operatorPause(dir,account),0)
})

test('clearing a pause preserves other cooldown files',t=>{
 const dir=state(t)
 const until=setOperatorPause(dir,account,0,true)
 const cooldown=hold(dir,account,until+1)
 const other=hold(dir,otherAccount,until+2)
 assert.equal(operatorPause(dir,account),until)
 assert.equal(setOperatorPause(dir,account,until,false),0)
 assert.equal(fs.readFileSync(cooldown,'utf8'),'')
 assert.equal(fs.readFileSync(other,'utf8'),'')
 assert.equal(fs.existsSync(join(dir,'hold-'+account+'-'+until)),false)
})

test('a missing or replaced version is rejected without deleting it',t=>{
 const dir=state(t),until=Date.now()+day
 const path=hold(dir,account,until,marker)
 assert.throws(()=>setOperatorPause(dir,account,until-1,false),/stale pause/)
 assert.equal(fs.existsSync(path),true)
 fs.unlinkSync(path)
 hold(dir,account,until,'')
 assert.equal(operatorPause(dir,account),0)
 assert.throws(()=>setOperatorPause(dir,account,until,false),/stale pause/)
 assert.equal(fs.readFileSync(join(dir,'hold-'+account+'-'+until),'utf8'),'')
})

test('both adapters bind pause changes to the policy lock, account and revision',t=>{
 const dir=state(t),input={account:'original',rev:0,paused:true}
 for(const wrong of [{...input,account:'developer'},{...input,rev:1},{...input,paused:1}])
   assert.equal(updateOperatorPause(wrong,dir),null)
 assert.deepEqual(fs.readdirSync(dir),[])
 fs.writeFileSync(join(dir,'limits.lock'),'held by account switch')
 assert.equal(updateOperatorPause(input,dir),null)
 assert.equal(operatorPause(dir,'original'),0)
 fs.unlinkSync(join(dir,'limits.lock'))
 const paused=updateOperatorPause(input,dir)
 assert.ok(paused.operatorUntil>Date.now())
 assert.equal(updateOperatorPause({...input,until:paused.operatorUntil,paused:false},dir).operatorUntil,0)
 assert.equal(fs.existsSync(join(dir,'limits.lock')),false)
})
