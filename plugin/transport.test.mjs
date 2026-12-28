import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {transportState,recordFailure,requireTransport,acknowledge} from './transport.mjs'

const scope={account:'original',provider:'free'}
const temp=()=>mkdtempSync(join(tmpdir(),'pirten-transport-'))
const id=n=>String(n).repeat(64).slice(0,64)

test('corrupt policy is reported with an explicit reason and fails closed',()=>{
 const root=temp()
 fs.writeFileSync(join(root,'transport-policy.json'),'{broken')
 assert.deepEqual(transportState(root,scope),{paused:true,unavailable:true,reason:'TRANSPORT_POLICY_INVALID'})
 assert.throws(()=>recordFailure(root,scope,id(1),'task1','DECODE',1),{code:'TRANSPORT_POLICY_INVALID'})
 assert.throws(()=>requireTransport(root,scope),e=>e.code==='TRANSPORT_HOLD'&&/TRANSPORT_POLICY_INVALID/.test(e.next))
 fs.writeFileSync(join(root,'transport-policy.json'),JSON.stringify({threshold:1,windowSeconds:60}))
 assert.equal(transportState(root,scope).reason,'TRANSPORT_POLICY_INVALID')
 rmSync(root,{recursive:true,force:true})
})

test('read path never creates a database or schema',async()=>{
 const root=temp()
 assert.deepEqual(transportState(root,scope),{paused:false})
 assert.equal(fs.existsSync(join(root,'transport.sqlite')),false)
 const {DatabaseSync}=await import('node:sqlite')
 const file=join(root,'transport.sqlite')
 const db=new DatabaseSync(file)
 db.exec('CREATE TABLE unrelated(x)')
 db.close()
 assert.deepEqual(transportState(root,scope),{paused:false})
 const check=new DatabaseSync(file)
 const holds=check.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='holds'").get()
 check.close()
 assert.equal(holds,undefined)
 rmSync(root,{recursive:true,force:true})
})

test('write path enables WAL, dedupes events and keeps acknowledgement revision-bound',async()=>{
 const root=temp()
 recordFailure(root,scope,id(1),'task1','DECODE',10)
 recordFailure(root,scope,id(2),'task2','DECODE',20)
 const latched=recordFailure(root,scope,id(3),'task3','DECODE',30)
 assert.equal(latched.paused,true)
 assert.equal(latched.count,3)
 assert.equal(recordFailure(root,scope,id(3),'task3','DECODE',31).count,3)
 assert.throws(()=>acknowledge(root,scope,'stale'),{code:'STALE_HOLD'})
 const {DatabaseSync}=await import('node:sqlite')
 const db=new DatabaseSync(join(root,'transport.sqlite'))
 assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'wal')
 db.close()
 assert.equal(acknowledge(root,scope,latched.revision).paused,false)
 assert.equal(transportState(root,scope).paused,false)
 rmSync(root,{recursive:true,force:true})
})
