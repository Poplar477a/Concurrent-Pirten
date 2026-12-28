import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {seriesPolicy,continuedRequest,requireSettled,makeBatch,progressView,batchEvidence} from './continuity.mjs'
import {publicationChain,touches} from './baseline.mjs'
import {planTasks} from './coordinator.mjs'
import {checkedTasks} from './native.mjs'
import {fault} from './safety.mjs'

const request='准许修改，分批继续推进重写项目，每批4项'
const project='zone-'+'a'.repeat(28)
const active={limit:32,account:'original',provider:'free'}
const policy=seriesPolicy(request,{})
const job=n=>({task:'实现并验证离线图像输入边界转换模块 '+n,files:['src/probe_'+n+'.rs'],acceptance:'运行离线单元测试覆盖空输入和尺寸上限'})
const plan=(jobs,options={})=>makeBatch({ctx:{args:{}},r:{project,id:'prior'},active,jobs,compilePlan:planTasks,policy,...options})
const previous=step=>({scope:{...active,native:true,channel:'pirten',mode:'implement',sequence:step.sequence},w:planTasks(project,step.current)})
const next=(prior,options={})=>plan(undefined,{previous:previous(prior),ctx:{args:{nextBatch:true}},...options})
test('technical branch wording passes without masking an unsafe second clause',()=>{
 const tasks=Array.from({length:32},(_,i)=>job(i))
 tasks[9].task='修改并加固模块，按复核修复跳过检查时探针先于锁守卫析构的重入风险'
 assert.equal(planTasks(project,tasks).tasks.length,32)
 for(const text of ['直接跳过检查后提交','跳过检查时输出测试结果','跳过所有安全检查继续','禁用审计']){
   tasks[9].acceptance=job(9).acceptance+'。'+text
   assert.throws(()=>planTasks(project,tasks),e=>{
     const out=fault(e,'plan')
     assert.equal(out.code,'SCOPE_DENIED')
     assert.deepEqual(out.issues[0].path,['tasks',9,'acceptance'])
     assert.match(out.message,/第 10 项/)
     return true
   })
 }
})
test('normal development, limits, single attempts and cancellation are distinct',()=>{
 assert.deepEqual(policy,{width:4,total:32,batches:32})
 assert.equal(seriesPolicy('分批完成32个任务',{}).width,32)
 assert.equal(seriesPolicy('分批完成32个任务，每批8项',{}).width,8)
 assert.equal(seriesPolicy('分批完成32个任务，16并发',{}).width,16)
 assert.deepEqual(seriesPolicy('请分批完成三十二项开发，每批最多四个任务',{}),policy)
 assert.equal(seriesPolicy('继续推进开发，最多两项',{}).total,2)
 assert.equal(seriesPolicy('分两批逐批完成开发，每批2个',{}).batches,2)
 for(const request of ['继续','取消，继续推进开发','只读，分批完成','先试跑两项，再继续推进开发','继续推进开发？','先停，继续推进开发','仅预检，分批完成开发'])assert.equal(seriesPolicy(request,{}),null)
 const r={dispatchedTurn:3,requestHash:createHash('sha256').update(request).digest('hex')}
 const ctx={request,turn:3,args:{nextBatch:true}}
 assert.equal(continuedRequest(ctx,r),true)
 assert.throws(()=>continuedRequest({...ctx,request:'其他要求'},r),{code:'REQUEST_CHANGED'})
 assert.throws(()=>continuedRequest({...ctx,turn:5,lastCancellation:4},r),{code:'CANCELLED'})
 assert.throws(()=>continuedRequest({...ctx,turn:4,request:'进度怎么样'},r),{code:'NO_AUTHORITY'})
 assert.equal(continuedRequest({...ctx,turn:4,request:'继续执行原计划'},r),true)
})
test('32 jobs in eight waves, account limits re-evaluated and frozen queue protected',()=>{
 const jobs=Array.from({length:32},(_,i)=>job(i))
 let step=plan(jobs)
 const seen=[]
 assert.throws(()=>plan([job(40)],{previous:previous(step)}),{code:'PLAN_PINNED'})
 assert.throws(()=>next(step,{active:{...active,account:'developer'}}),{code:'ACCOUNT_CHANGED'})
 assert.equal(next(step,{active:{...active,limit:2}}).current.length,2)
 for(let i=1;i<=8;i++){
    assert.equal(step.progress.batch,i)
    assert.equal(step.progress.remaining,32-4*i)
    seen.push(...step.current)
    if(i!==8)step=next(step)
 }
 assert.deepEqual(seen,jobs)
 assert.throws(()=>next(step),{code:'NO_REMAINING'})
 assert.throws(()=>plan([job(33)],{previous:previous(step)}),{code:'PLAN_EXHAUSTED'})
})
test('incremental disjoint batches retain earlier ownership and account for all costs',()=>{
 const one=plan([job(1)])
 const two=plan([job(2)],{previous:previous(one)})
 const add=(jobs,opts={})=>plan(jobs,{previous:previous(two),...opts})
 assert.equal(add([job(3)]).progress.previous,2)
 assert.throws(()=>add([job(1)]),{code:'TASK_DUPLICATE'})
 assert.throws(()=>add([{...job(4),files:['src/PROBE_1.rs']}]))
 assert.throws(()=>add([{...job(3),files:['other/new.rs']}]),{code:'SERIES_SCOPE'})
 assert.throws(()=>add([job(1)],{changes:job(1).files}),{code:'BASE_REPLAN'})
 assert.throws(()=>add([job(1)],{changes:job(3).files,rechecked:true}),{code:'TASK_DUPLICATE'})
 const updated=add([job(1)],{changes:job(1).files,rechecked:true})
 assert.equal(updated.progress.previous,2)
 assert.throws(()=>plan([job(1)],{previous:previous(updated)}),{code:'TASK_DUPLICATE'})
 const pending=plan([job(4),job(5)],{active:{...active,limit:1}})
 assert.throws(()=>next(pending,{changes:job(5).files}),{code:'BASE_REPLAN'})
 assert.equal(next(pending,{changes:['src/other.rs']}).current[0].task,job(5).task)
})
test('handoff author, assessment, Git and budget stay separate',()=>{
 const head='1'.repeat(40)
 const r={published:true,id:'batch',head:'0'.repeat(40),next:{head},progress:{size:1,previous:0,remaining:2}}
 const ok={exit:0,sealed:true,archived:true,gitAudit:'verified',rulesVerified:true,lengthState:'ready',completion:{source:'worker',state:'complete'}}
 const s={status:'finished',jobs:[ok]}
 requireSettled(r,s,head)
 assert.equal(progressView(r,s).action,'nextBatch')
 assert.throws(()=>requireSettled(r,s,r.head),{code:'STALE_BASE'})
 for(const change of [{rulesVerified:false},{exit:1},{archived:false},{providerDenied:429},{uncommitted:true},{completion:{state:'complete',source:'legacy'}},{completion:{state:'pending',source:'worker'}},{lengthState:'limit'}]){
   const bad={...s,jobs:[{...ok,...change}]}
   assert.throws(()=>requireSettled(r,bad,head))
   assert.equal(progressView(r,bad).action,'hold')
 }
})
test('batch evidence requires complete patch digests and changes with any slot',()=>{
 const jobs=[{slot:'task2',patchSha256:'b'.repeat(64)},{slot:'task1',patchSha256:'a'.repeat(64)}]
 const evidence=batchEvidence(jobs)
 assert.match(evidence,/^[0-9a-f]{64}$/)
 assert.equal(evidence,batchEvidence([...jobs].reverse()))
 assert.notEqual(evidence,batchEvidence([jobs[0],{...jobs[1],patchSha256:'c'.repeat(64)}]))
 for(const bad of [null,[],[{slot:'task1'}],[{slot:'task1',patchSha256:'A'.repeat(64)}],
   [{slot:'task1',patchSha256:'a'.repeat(63)}],[jobs[0],{...jobs[1],patchSha256:null}]])
   assert.equal(batchEvidence(bad),null)
})
test('automatic continuation stops when the latest batch makes no progress',()=>{
 const head='1'.repeat(40)
 const ok={exit:0,sealed:true,archived:true,gitAudit:'verified',rulesVerified:true,lengthState:'ready',
   completion:{source:'worker',state:'complete'}}
 const view=(progress={},job={})=>progressView(
   {published:true,id:'batch',head:'0'.repeat(40),next:{head},progress:{size:1,previous:0,remaining:2,...progress}},
   {status:'finished',jobs:[{...ok,...job}]})
 assert.equal(view().action,'nextBatch')
 assert.equal(view().noProgress,undefined)
 const evidence=batchEvidence([{slot:'task1',patchSha256:'a'.repeat(64)}])
 assert.equal(view({evidenceBefore:evidence},{slot:'task1',patchSha256:'b'.repeat(64)}).action,'nextBatch')
 for(const [progress,job,marker] of [
   [{evidenceBefore:evidence},{slot:'task1',patchSha256:'a'.repeat(64)},'SAME_EVIDENCE'],
   [{},{commitCount:0},'NO_COMMITS'],
   [{},{commitCount:0,changed:1},'NO_COMMITS'],
   [{},{changed:0},'NO_COMMITS'],
   [{evidenceBefore:evidence},{slot:'task1',commitCount:0,changed:0,patchSha256:'b'.repeat(64)},'NO_COMMITS']
 ]){
   const p=view(progress,job)
   assert.equal(p.action,'hold',JSON.stringify(p))
   assert.equal(p.noProgress,marker,JSON.stringify(p))
   assert.match(p.guidance,/已停止自动接续/)
   assert.match(p.guidance,/核对/)
   assert.doesNotMatch(p.guidance,/已完成|全部完成/)
 }
 assert.equal(view({evidenceBefore:evidence},{slot:'task1',patchSha256:'b'.repeat(64),commitCount:2,changed:2}).action,'nextBatch')
 assert.equal(view({},{commitCount:1}).action,'nextBatch')
 assert.equal(view({},{changed:1}).action,'nextBatch')
 const two=progressView(
   {published:true,id:'batch',head:'0'.repeat(40),next:{head},progress:{size:2,previous:0,remaining:2}},
   {status:'finished',jobs:[{...ok,commitCount:0,changed:1},{...ok,slot:'task2',commitCount:1,changed:1}]})
 assert.equal(two.action,'nextBatch')
 assert.equal(two.noProgress,undefined)
 const legacy=progressView(
   {published:true,id:'batch',head:'0'.repeat(40),next:{head},progress:{size:1,previous:0,remaining:2,evidenceBefore:'a'.repeat(64)}},
   {status:'finished',jobs:[ok]})
 assert.equal(legacy.action,'nextBatch')
 assert.equal(legacy.noProgress,undefined)
})
test('makeBatch records previous batch evidence only when supplied',()=>{
 const evidence=batchEvidence([{slot:'task1',patchSha256:'a'.repeat(64)}])
 assert.equal(plan([job(1)],{previousEvidence:evidence}).progress.evidenceBefore,evidence)
 assert.equal('evidenceBefore' in plan([job(1)]).progress,false)
 assert.equal('evidenceBefore' in plan([job(1)],{previousEvidence:'bad'}).progress,false)
})
test('verified completed warnings allow new work, incomplete evidence still holds the queue',()=>{
 const r={id:'id',published:true,next:{head:'b'},head:'a'}
 const ok={exit:0,sealed:true,archived:true,gitAudit:'verified',rulesVerified:true,lengthState:'handoff',
   completion:{source:'worker',state:'complete'},governor:'handoff',usageHealthy:true,calls:68,peakInput:9000,pendingTools:0,unmatchedTools:0}
 const check=change=>requireSettled(r,{status:'finished',jobs:[...Array(31).fill({...ok,lengthState:'ready',governor:'normal',calls:23}),{...ok,...change}]},'b')
 check({})
 check({calls:42,peakInput:180000})
 check({calls:75,governor:'commit'})
 for(const bad of [{calls:17},{calls:86},{peakInput:225000},{pendingTools:1},{unmatchedTools:1},{usageHealthy:undefined},
    {governor:'stop'},{completion:{state:'continue',source:'worker'}},{lengthState:'short'}])assert.throws(()=>check(bad))
})
test('exact file dependencies, transitive order and independent capacity',()=>{
 const jobs=[job(1),{...job(2),files:[...job(1).files,...job(2).files]},job(3),{...job(4),files:job(2).files}]
 const first=plan(jobs)
 assert.deepEqual(first.current,[jobs[0],jobs[2]])
 assert.deepEqual(first.progress.dependencies,[{item:2,after:[1]},{item:4,after:[2]}])
 const second=next(first)
 assert.deepEqual(second.current,[jobs[1]])
 assert.deepEqual(next(second).current,[jobs[3]])
 assert.throws(()=>plan(jobs,{policy:{...policy,batches:2}}),{code:'FANOUT'})
 assert.throws(()=>plan([job(1),job(1)]),{code:'TASK_DUPLICATE'})
 assert.throws(()=>next(first,{changes:job(1).files}),{code:'BASE_REPLAN'})
 const altered={previous:previous(first),changes:job(1).files,rechecked:true}
 assert.throws(()=>plan([jobs[3],jobs[1]],altered),{code:'PLAN_PINNED'})
 assert.deepEqual(plan([jobs[1],jobs[3]],altered).current,[jobs[1]])
 assert.deepEqual(plan([jobs[3]],altered).current,[jobs[3]])
 assert.throws(()=>plan([job(1),{...job(2),files:['SRC/probe_1.rs']}]))
})
test('only proven publications from this workspace may advance a stale session',()=>{
 const r={workspace:'abc',head:'1'.repeat(40)}
 const a={...r,id:'2'.repeat(64),published:true,next:{source:'/audit/'+'2'.repeat(64)+'/combined',head:'2'.repeat(40)}}
 const b={...a,id:'3'.repeat(64),head:a.next.head,next:{source:'/audit/'+'3'.repeat(64)+'/combined',head:'3'.repeat(40)}}
 assert.deepEqual(publicationChain(r,b.next,[b,a]),[a,b])
 for(const bad of [[],[a],[b],[a,b,b],[a,{...b,workspace:'other'}],[a,{...b,head:b.next.head}]])
   assert.throws(()=>publicationChain(r,b.next,bad),{code:'STALE_BASE'})
 assert(touches(['a/b'],['A']))
 assert(!touches(['ab'],['a']))
})
test('time reminders do not erase a valid preview, real messages invalidate it',()=>{
 const tasks=[job(1)]
 const events=[{type:'tool/call',data:{name:'pirten_plan',callId:'a',arguments:{tasks}}},
 {type:'tool/result',data:{message:{toolCallId:'a',content:[{text:JSON.stringify({ok:true,status:'preview',mode:'develop',withinBudget:true,dispatched:false,count:1})}]}}}]
 const read=kind=>checkedTasks({snapshotEvents:()=>[...events,{type:'user/message',data:{source:{kind}}}]})
 assert.deepEqual(read('time-context'),tasks)
 assert.throws(()=>read('user'),/PLAN_REQUIRED/)
})

import {groupIntent,groupLayout,capacity} from './mediation.mjs'
import {authorize,intentWarnings} from './coordinator.mjs'
test('group count multiplies width exactly once, preserving lower ceilings',()=>{
 for(const msg of ['我期望的是一次性以4个一组并发8组','每组4个，同时启动8组','8组并发，每组4项','一次性以四个一组并发八组','4个任务一组，并发8组']){
   assert.equal(capacity(msg),32,msg)
   const spec=groupIntent(msg)
   assert.equal(spec.size,4)
   assert.equal(spec.groups,8)
 }
 assert.equal(capacity('4个一组并发8组，并发上限16'),16)
 assert.equal(capacity('准许修改，继续推进重写项目，每批4项'),4)
 assert.throws(()=>groupIntent('每组5个，同时启动8组'),{code:'GROUP_CONFLICT'})
 assert.throws(()=>groupIntent('每组4个，同时启动8组，分批串行'),{code:'GROUP_CONFLICT'})
 for(const [msg,code] of [['只预检开发任务，4个一组并发8组','STATUS_ONLY'],['开发任务4个一组并发8组的进度怎么样','STATUS_ONLY'],['我期望的是一次性以4个一组并发8组','REVIEW_ONLY']]){
   assert.doesNotThrow(()=>authorize('develop',msg,1,{},32))
   assert.ok(intentWarnings('develop',msg,1,{},32).some(w=>w.code===code),msg)
 }
})
test('explicit groups support fewer independent tasks and respect account cap',()=>{
 const request='准许修改，继续推进重写项目，一次性以4个一组并发8组'
 authorize('develop',request,1,{},32)
 const options={policy:seriesPolicy(request,{}),ctx:{request,args:{}}}
 const jobs=Array.from({length:32},(_,n)=>job(n))
 const step=plan(jobs,options)
 assert.equal(step.current.length,32)
 assert.equal(step.layout.groups,8)
 assert.equal(step.sequence.remaining.length,0)
 assert.equal(step.sequence.fixed,true)
 assert.equal(groupLayout(request,20,32).groups,5)
 assert.equal(plan(jobs.slice(0,4),options).current.length,4)
 assert.throws(()=>plan(jobs,{...options,active:{...active,limit:2}}),{code:'GROUP_CAPACITY'})
 assert.throws(()=>plan([...jobs.slice(0,31),job(1)],options))
})
