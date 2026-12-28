import test from 'node:test'
import assert from 'node:assert/strict'
import {stageWork,rampView} from './ramp.mjs'
import {planTasks} from './coordinator.mjs'
import {compile} from './core.mjs'
import {checks} from './selfcheck.mjs'
import {stress} from './stress.mjs'

const pilot={stage:'pilot',target:16},checkPilot=pilot
const approve={stage:'approve'},expand={stage:'expand',target:32}
const slots=(start,n)=>Array.from({length:n},(_,i)=>'task'+(start+i))

// Only the scheduler's IO is simulated. Plans and all combined ownership checks are real.
function fixture(isTest=true){
 const root={workspace:'a'.repeat(64),session:'b'.repeat(64),project:'zone-'+'b'.repeat(28),
   head:'c'.repeat(40),blank:false,test:isTest}
 const records=new Map([[root.session,root]]),plans=new Map(),batches=[],opened=[],merged=[],compiled=[]
 const io={
   limit:32,account:'example',provider:'example',plan:planTasks,
   compile(w){compiled.push(w.tasks.map(t=>t.slot));return compile(w)},
   jobs(stage,offset,n){return stage==='pilot'?checks.slice(0,n):stress.slice(offset,offset+n)},
   summary(r){return {status:'finished',jobs:plans.get(r.id).w.tasks.map(t=>({
     slot:t.slot,exit:0,gitAudit:'verified',archived:true,sealed:true,outside:0,uncommitted:0
   }))}},
   load(r,id=r.id){return structuredClone(plans.get(id))},
   merge(r){merged.push(r.id);return {source:'synthetic',head:'d'.repeat(40)}},
   open(r,base){opened.push({project:r.project,session:r.session,head:base.head})},
   submit(w,r,meta){
     const id='plan'+(batches.length+1)
     plans.set(id,{w:structuredClone(w),scope:{account:io.account,provider:io.provider}})
     batches.push({id,w,session:r.session,meta})
     return {id}
   },
   save(r){records.set(r.session,structuredClone(r))}
 }
 function current(){
   let r=records.get(root.session)
   if(r.successor)r=records.get(r.successor.session)
   return structuredClone(r)
 }
 const run=(request,turn,action=isTest?'check':'develop')=>stageWork({request:'task',args:request,turn,action},current(),io)
 return {root,io,run,current,initial:()=>structuredClone(records.get(root.session)),batches,opened,merged,compiled}
}

for(const isTest of [true,false])test((isTest?'plugin':'business')+' runs pilot, approved batch and incremental expansion',async()=>{
 const f=fixture(isTest)
 const first=await f.run(isTest?checkPilot:pilot,1)
 assert.equal(first.stage,'pilot')
 assert.equal(first.target,16)
 assert.equal(first.jobs,2)
 assert.equal(first.background,false)
 assert.equal(rampView(f.current(),f.io.summary(f.current())).readyForApproval,true)
 const second=await f.run(approve,2)
 assert.equal(second.stage,'main')
 assert.equal(second.jobs,16)
 assert.equal(second.background,true)
 assert.deepEqual(f.merged,[f.batches[0].id])
 assert.notEqual(f.current().session,f.root.session)
 assert.deepEqual(f.opened,[{project:f.current().project,session:f.current().session,head:'d'.repeat(40)}])
 assert.equal(f.current().previousJob,f.batches[0].id)
 const main=f.current()
 f.io.summary=()=>({status:'pending',jobs:slots(1,16).map(slot=>({slot,running:true}))})
 const third=await f.run(expand,3)
 assert.equal(third.previous,16)
 assert.equal(third.jobs,16)
 assert.equal(third.planned,32)
 assert.equal(third.target,32)
 assert.equal(f.current().id,main.id)
 assert.equal(f.current().session,main.session)
 assert.equal(f.current().supplement.id,f.batches[2].id)
 assert.deepEqual(f.current().supplement.slots,slots(17,16))
 assert.deepEqual(f.batches.map(b=>b.w.tasks.map(t=>t.slot)),[slots(1,2),slots(1,16),slots(17,16)])
 assert.deepEqual(f.compiled,[slots(1,2),slots(1,16),slots(1,32)])
 assert.deepEqual(f.batches.flatMap(b=>b.w.tasks.map(t=>t.owned_files)),[...checks,...stress].map(t=>t.files))
 assert.equal(f.opened.length,1)
})

test('approval is gated on all pilot results and verified Git archives',async()=>{
 const f=fixture()
 await f.run(checkPilot,1)
 const summary=f.io.summary
 for(const changes of [{status:'pending'},{jobs:[]},{pause:true},{error:true},{telemetry:'unavailable'}]){
   f.io.summary=r=>({...summary(r),...changes})
   await assert.rejects(f.run(approve,2),{code:'PILOT_NOT_VERIFIED'})
 }
 for(const broken of [{exit:1},{archived:false},{sealed:false},{gitAudit:'review'},{outside:1},{uncommitted:1},{providerDenied:429}]){
   f.io.summary=r=>{
     const s=summary(r)
     Object.assign(s.jobs[1],broken)
     return s
   }
   assert.equal(rampView(f.current(),f.io.summary(f.current())).readyForApproval,false)
   await assert.rejects(f.run(approve,2),{code:'PILOT_NOT_VERIFIED'})
 }
 assert.equal(f.batches.length,1)
 assert.equal(f.merged.length,0)
 assert.equal(f.opened.length,0)
})

test('the same account and provider are required at both transitions',async()=>{
 for(const field of ['account','provider']){
   const f=fixture()
   await f.run(checkPilot,1)
   f.io[field]='different'
   await assert.rejects(f.run(approve,2),{code:'ACCOUNT_CHANGED'})
   assert.equal(f.opened.length,0)
   f.io[field]='example'
   await f.run(approve,3)
   f.io[field]='different'
   await assert.rejects(f.run(expand,4),{code:'ACCOUNT_CHANGED'})
   assert.equal(f.batches.length,2)
 }
})

test('ambiguous text never authorizes new work and approvals cannot skip the pilot',async()=>{
 const f=fixture()
 for(const text of ['合格了？','加到32并发吗？','不要加到32并发','举例：'+checkPilot,'“合格了”','现在状态如何','合格了，加到32并发'])
   assert.equal(await f.run(text,1),null)
 assert.equal(await f.run(checkPilot,1,'status'),null)
 await assert.rejects(f.run(approve,1),{code:'NO_PILOT'})
 await assert.rejects(f.run(expand,1),{code:'NO_PILOT'})
 await assert.rejects(f.run({stage:'pilot',target:33},1),{code:'INVALID_STAGE'})
 await assert.rejects(f.run(checkPilot,1,'develop'),{code:'SCOPE_CHANGED'})
 assert.equal(f.batches.length,0)
})

test('replays, premature expansion and existing targets never enqueue duplicate tasks',async()=>{
 const f=fixture()
 await f.run(checkPilot,1)
 assert.equal((await f.run(checkPilot,1)).dispatched,false)
 assert.equal((await f.run(expand,2)).dispatched,false)
 await assert.rejects(f.run(checkPilot,3),{code:'PILOT_EXISTS'})
 await f.run(approve,4)
 const stale=await stageWork({action:'check',request:'task',args:approve,turn:5},f.initial(),f.io)
 assert.equal(stale.dispatched,false)
 assert.equal(f.opened.length,1)
 for(const [request,turn] of [[approve,4],[approve,5],[{stage:'expand',target:16},6],[{stage:'expand',target:8},7]])
   assert.equal((await f.run(request,turn)).dispatched,false)
 await f.run(expand,8)
 assert.equal((await f.run(expand,8)).dispatched,false)
 assert.equal((await f.run(expand,9)).dispatched,false)
 assert.equal(f.batches.length,3)
})

test('expansion enforces disjoint scope, unique tasks and incremental capacity before submit',async()=>{
 const f=fixture()
 await f.run(checkPilot,1)
 await f.run(approve,2)
 for(const [jobs,code] of [
   [[{...stress[16],files:[stress[0].files[0].toUpperCase()]}],'FILE_OVERLAP'],
   [[{...stress[16],files:[stress[0].files[0]+'/inside.js']}],'FILE_OVERLAP'],
   [[{...stress[16],task:stress[0].task}],'TASK_DUPLICATE'],
   [stress.slice(15),'FANOUT'],[[],'TASK_REQUIRED']
 ]){
   f.io.jobs=()=>jobs
   await assert.rejects(f.run(expand,3),{code})
 }
 assert.equal(f.batches.length,2)
 assert.equal(f.current().supplement,undefined)
})

test('a lower account limit applies to each phase without silently raising it',async()=>{
 const f=fixture()
 f.io.limit=1
 assert.equal((await f.run(checkPilot,1)).jobs,1)
 f.io.limit=8
 assert.equal((await f.run(approve,2)).jobs,8)
 await assert.rejects(f.run(expand,3),{code:'LIMIT_REACHED'})
 assert.equal(f.batches.length,2)
 f.io.limit=16
 const extra=await f.run(expand,4)
 assert.equal(extra.jobs,8)
 assert.equal(extra.planned,16)
 assert.equal(extra.effectiveLimit,16)
 assert.deepEqual(f.current().supplement.slots,slots(9,8))
})

test('failure or rate limiting during the main wave blocks expansion',async()=>{
 const f=fixture()
 await f.run(checkPilot,1)
 await f.run(approve,2)
 const summary=f.io.summary
 for(const broken of [{exit:2},{gitAudit:'review'},{providerDenied:429},{notStarted:true},{outside:1}]){
   f.io.summary=r=>{
     const s=summary(r)
     Object.assign(s.jobs[0],broken)
     return s
   }
   await assert.rejects(f.run(expand,3),{code:'EXPANSION_BLOCKED'})
 }
 assert.equal(f.batches.length,2)
})

test('raising a lower panel cap tops up the actual count without replacing a previous extension',async()=>{
 const f=fixture()
 await f.run(checkPilot,1)
 f.io.limit=8
 await f.run(approve,2)
 f.io.limit=16
 assert.equal((await f.run({stage:'expand',target:16},3)).jobs,8)
 f.io.limit=32
 assert.equal((await f.run(expand,4)).jobs,16)
 assert.equal(f.current().extensions[0].slots.length,8)
 assert.deepEqual(f.current().supplement.slots,slots(17,16))
})

test('channel mismatch and intervening cancellation cannot activate the business account',async()=>{
 const f=fixture(false)
 await assert.rejects(f.run(checkPilot,1,'check'),{code:'SCOPE_CHANGED'})
 await f.run(pilot,1,'develop')
 await assert.rejects(stageWork({request:'task',args:approve,turn:3,lastCancellation:2,action:'develop'},f.current(),f.io),{code:'CANCELLED'})
 assert.equal(f.batches.length,1)
})
