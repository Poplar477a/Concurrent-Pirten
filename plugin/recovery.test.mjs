import {test} from 'node:test'
import assert from 'node:assert/strict'
import {selection,checkRecoveryRequest,describeRecovery} from './recovery.mjs'

const active={account:'original',provider:'free',limit:32}
const r={id:'batch',head:'a'.repeat(40),maa:true,kit:'fixture',dispatchedTurn:12}
const plan={scope:{...active,native:true,channel:'pirten',kit:r.kit,mode:'implement'},
 w:{tasks:Array.from({length:20},(_,i)=>({slot:'task'+(i+1),owned_files:['src/Rust/inference_trial/m'+i+'.rs']}))}}
function fixture(){
 const jobs=plan.w.tasks.map(({slot})=>({slot,exit:0,archived:true,gitVerified:true,gitAudit:'verified',
   sealed:true,rulesVerified:true,pirtenModelMatched:true,highEffort:true,sessions:1,calls:25,outside:0,
   dirtyCount:0,uncommitted:false,lengthState:'ready',completion:{source:'worker',state:'complete'}}))
 Object.assign(jobs[6],{exit:1,archived:false,commit:r.head,commitCount:0,changed:0,calls:9,gitAudit:'review',
    completion:{state:'unknown'},flags:['stream_interrupted','below_18'],error:{stage:'transport',code:'STREAM_INTERRUPTED'},streamFailure:'DISCONNECTED'})
 return {status:'needs_review',pause:{reason:'audit_review',slot:'task7'},jobs}
}
test('recovery selects only the interrupted file and pins receipts',()=>{
 const s=fixture(),picked=selection(r,s,plan)
 assert.deepEqual(picked.files,['src/Rust/inference_trial/m6.rs'])
 assert.equal(picked.accepted.length,19)
 const short=describeRecovery(r,s)
 assert.equal(short.blocked,true)
 assert.equal(short.code,'ORIGINAL_SESSION_REQUIRED')
 assert.match(short.next,/emergency\.mjs inspect/)
 assert.match(short.next,/emergency\.mjs run/)
 assert.match(short.next,/紧急修复/)
 assert.match(short.next,/不能转新会话/)
 s.jobs[6].calls=18
 assert.deepEqual(describeRecovery(r,s).failed,[7])
 assert.throws(()=>selection({...r,published:true,partial:{key:'other'}},s,plan))
 assert.throws(()=>selection({...r,repairOf:'prior'},s,plan))
})
test('unsafe or unverified slots never qualify for partial recovery',()=>{
 for(const mutation of [{providerDenied:429},{uncommitted:true},{dirtyCount:1},{outside:1},{commitCount:1},{changed:1},
   {commit:'b'.repeat(40)},{rulesVerified:false},{sessions:2},{calls:68},{sealed:false},{governor:'stop'},
   {error:{stage:'provider',code:'STREAM_INTERRUPTED'}},{flags:['stream_interrupted','outside_ownership']}]){
   const s=fixture()
   Object.assign(s.jobs[6],mutation)
   assert.throws(()=>selection(r,s,plan),{code:'RECOVERY_BLOCKED'})
 }
 const s=fixture()
 s.jobs[1].completion.state='pending'
 assert.throws(()=>selection(r,s,plan),{code:'RECOVERY_BLOCKED'})
})
test('recovery requires a subsequent authorized turn and unchanged account, scope and base',()=>{
 const selected=selection(r,fixture(),plan)
 const run=(extra={},account=active,head=r.head)=>checkRecoveryRequest({turn:13,request:'继续推进项目',...extra},r,selected,account,plan,head)
 run()
 for(const ctx of [{turn:12},{lastCancellation:12},{args:{tasks:[{files:plan.w.tasks[0].owned_files}]}}])assert.throws(()=>run(ctx))
 for(const request of ['检查一下上次原会话为什么补发失败','帮我分析原会话恢复失败的日志','复核原会话的补发实现有没有 bug'])run({request})
 assert.throws(()=>run({},{...active,account:'developer'}),{code:'ACCOUNT_CHANGED'})
 assert.throws(()=>run({},active,'b'.repeat(40)),{code:'STALE_BASE'})
})

import {snapshotDraft} from './draft.mjs'
import {unsafe} from './core.mjs'
import {checkWriters,planTasks} from './coordinator.mjs'
import {preflight} from './mediation.mjs'
import {contextOf} from './native.mjs'
import {createHash} from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import {join} from 'node:path'
test('interrupted edits require bounded ownership and actual worker assessment',async()=>{
 const s=fixture(),m=s.jobs[6]
 Object.assign(m,{dirtyCount:1,uncommitted:true,calls:17,completion:{source:'worker',state:'continue'}})
 m.flags.push('dirty')
 assert.deepEqual(selection(r,s,plan).drafts,['task7'])
 m.completion.source='legacy'
 assert.throws(()=>selection(r,s,plan),{code:'RECOVERY_BLOCKED'})
 const ref={batch:'b'.repeat(64),slot:'task7',count:1}
 const read=(name,data,more={})=>snapshotDraft({...ref,...more},[name],()=>r.head,unsafe,()=>data)
 const {proof}=await read('src/foo.rs','fn foo() {}')
 await read('src/foo.rs','fn foo() {}',{proof})
 for(const [name,data] of [['src/foo.rs','changed'],['../other','changed'],['src/other.rs','fn foo() {}']])
    await assert.rejects(read(name,data,{proof}),{code:'DRAFT_MISMATCH'})
})
test('manual recovery binds a verified first repair and explicit unstarted slots',async()=>{
 const s=fixture(),d=s.jobs[6]
 Object.assign(d,{dirtyCount:1,uncommitted:true,completion:{source:'worker',state:'continue'}})
 d.flags.push('dirty')
 s.jobs[19]={slot:'task20',notStarted:true}
 const record={...r,maa:false,repairOf:'base',previousJob:'base',repairedItems:[1,2]}
 const checked={scope:{...plan.scope,repairOf:'base',repairedItems:[1,2]},w:{tasks:plan.w.tasks.map(t=>({...t,owned_files:['pkg/tests/test_'+t.slot+'.py']}))}}
 const receipt={batch:r.id,root:'pkg',unstarted:['task20']}
 assert.throws(()=>selection(record,s,checked))
 assert.deepEqual(selection(record,s,checked,receipt).failed,['task7','task20'])
 for(const changes of [{root:'other'},{unstarted:[]},{batch:'other'}])assert.throws(()=>selection(record,s,checked,{...receipt,...changes}))
 s.jobs[19].running=true
 assert.throws(()=>selection(record,s,checked,receipt))
 const ref={batch:'a'.repeat(64),slot:'task1',count:1,allowNew:true}
 const snapshot=base=>snapshotDraft(ref,['pkg/src/a.py'],()=>base,unsafe,()=>'x=1')
 ref.proof=(await snapshot(null)).proof
 await snapshot(null)
 await assert.rejects(snapshot(r.head))
})
test('preflight rejects trivial goals before standard instructions are appended',()=>{
 const task={task:'仅查看版本确认程序安装完成',estimated_turns:2,files:['src/a.rs'],acceptance:'运行离线测试验证输出正确'}
 assert.throws(()=>preflight({project:'demo'},{tasks:[task]},32,planTasks),{code:'SHORT_TASK'})
 assert.throws(()=>preflight({session:'root'},{topics:['仅打印当前版本号']},32,planTasks),{code:'SHORT_TASK'})
})
test('an explicitly named conversation resolves from human messages only',()=>{
 const target='session-11111111-1111-1111-1111-111111111111'
 const ctx={workspaceRegistry:{list:()=>[{id:'here',sessionIds:['current']},{id:'there',sessionIds:[target]}]}}
 const hash=x=>createHash('sha256').update(x).digest('hex')
 const open=(action,kind='user')=>contextOf(ctx,{agent:{session:{id:'current',snapshotEvents:()=>[{type:'turn/start'},{type:'user/message',data:{source:{kind},content:target+'修好这个对话'}}]}}},action)
 assert.equal(open('recover').workspace,hash('there'))
 assert.equal(open('diagnose').session,hash(target))
 for(const action of ['develop','recycle','sync','check'])assert.equal(open(action).workspace,hash('here'))
 assert.equal(open('recover','plugin').session,hash('current'))
})
test('active workspace owners block cross-session writes, but release on settlement',async t=>{
 const dir=fs.mkdtempSync(join(os.tmpdir(),'dsh-check-'))
 const owner={workspace:'same',session:'a'.repeat(64),id:'b'.repeat(64)}
 const record=join(dir,owner.session+'.json'),job=join(dir,owner.id),out=join(job,'outcome.json')
 fs.mkdirSync(job)
 fs.writeFileSync(record,JSON.stringify(owner))
 t.after(()=>{fs.unlinkSync(record);if(fs.existsSync(out))fs.unlinkSync(out);fs.rmdirSync(job);fs.rmdirSync(dir)})
 const check=path=>checkWriters(dir,{workspace:'same',session:'other'},[path],()=>({w:{tasks:[{owned_files:['src/a.rs']}]}}),dir)
 await check('src/b.rs')
 for(const name of ['SRC/A.RS','src','src/a.rs/child'])await assert.rejects(check(name),{code:'WORKSPACE_BUSY'})
 fs.writeFileSync(out,'{"status":"finished"}')
 await check('src/a.rs')
})

test('generic audit failures resume only proven unfinished items, never provider or security errors',()=>{
 const record={...r,maa:false}
 const current=fixture()
 const m=current.jobs[6]
 Object.assign(m,{calls:20,error:{stage:'audit',code:'AUDIT_REVIEW'},flags:['no_committed_diff','audit_review'],streamFailure:null})
 current.jobs[19]={slot:'task20',notStarted:true,flags:['not_started']}
 const source={...plan,w:{tasks:plan.w.tasks.map(t=>({...t,owned_files:['lib/'+t.slot+'.ts']}))}}
 const items=selection(record,current,source)
 assert.deepEqual(items.files,['lib/task7.ts','lib/task20.ts'])
 assert.deepEqual(describeRecovery(record,current).failed,[7,20])
 for(const problem of [{error:{stage:'provider',code:'RATE_LIMITED'}},{error:{stage:'audit',code:'CONTENT_REVIEW'}},{secretFindings:['private']},{flags:['outside_ownership']},{error:{stage:'budget',code:'BUDGET_STOP'}},{dirtyCount:1},{commitCount:1}]){
   const copy=structuredClone(current)
   Object.assign(copy.jobs[6],problem)
   assert.throws(()=>selection(record,copy,source),{code:'RECOVERY_BLOCKED'})
 }
 current.jobs[19].calls=1
 assert.throws(()=>selection(record,current,source),{code:'RECOVERY_BLOCKED'})
})
