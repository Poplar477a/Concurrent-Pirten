import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {offlineEvidence} from './verification.mjs'
import {assessmentPlan,captureNote,completionOf,completionCounts,reviewRows,handoffPage} from './handoff.mjs'
import {seenHandoffs} from './native.mjs'
import {rampView} from './ramp.mjs'
const id='a'.repeat(64),handoff='修复读取逻辑\n验收：回归通过'
const budget='## DSH 预算交接记录\n### 下一步\n检查。\n### 边界\n禁止扩大文件范围、重复派发、重置工作树或推送。'
const more='读取已修复，仍需处理空输入。',done='读取已修复，已运行 node --test，全部通过。无遗留项。'
function job(dir,i,noteText,lengthState='ready'){
 const slot='task'+i
 const m={slot,noteText,lengthState,commit:'b'.repeat(40),gitVerified:true,gitAudit:'verified',archived:true,sealed:true,exit:0}
 m.note=captureNote(id,{slot,handoff},m)
 assert.ok(!('noteText' in m))
 m.completion=completionOf(dir,id,slot,m,m.exit)
 return m
}
function dirOf(t){
 const dir=fs.mkdtempSync(join(tmpdir(),'dsh-assess-'))
 t.after(()=>{
  for(let i=1;i<=32;i++){
   const path=join(dir,'task'+i+'.assessment.json')
   if(fs.existsSync(path))fs.unlinkSync(path)
  }
  fs.rmdirSync(dir)
 })
 return dir
}
function received(page,name='pirten_result',callId='call1'){
 return seenHandoffs({snapshotEvents:()=>[
  {type:'tool/call',data:{name,callId:'call1'}},
  {type:'tool/result',data:{message:{toolCallId:callId,content:[{text:JSON.stringify({ok:true,...page})}]}}}
 ]})
}
function apply(dir,jobs,rows,seen){
 for(const row of reviewRows(jobs,rows,seen)){
   fs.writeFileSync(join(dir,row.slot+'.assessment.json'),JSON.stringify(row))
   const m=jobs.find(m=>m.slot===row.slot)
   m.completion=completionOf(dir,id,m.slot,m,m.exit)
 }
}
test('no assignment, automated checkpoint, legacy or invalid text can certify delivery',t=>{
 const dir=dirOf(t)
 for(const body of [undefined,'',handoff,handoff+'\r\n\r\n'+budget,budget,'x'.repeat(4100),'\0bad']){
   const m=job(dir,1,body)
   assert.equal(m.completion.state,'unknown')
   assert.equal(handoffPage([m]).handoffs.length,0)
 }
 assert.equal(job(dir,1,handoff+'\n'+budget+'\n'+done).note.body,done)
 assert.equal(completionOf(dir,id,'task1',{lengthState:'ready',handoffExists:true},0).state,'unknown')
 const m=job(dir,1,done+'\ndev@example.com\nC:\\private\\test')
 assert.doesNotMatch(m.note.body,/example|private/)
 assert.equal(m.completion.state,'pending')
 const view=handoffPage([{...m,pendingTools:0,unmatchedTools:1,governor:'invalid'}]).handoffs[0]
 assert.equal(view.evidence.unmatchedTools,1)
 assert.equal(view.evidence.budget,'invalid')
 assert.equal(view.receipt,m.note.receipt)
})
test('ready may require continuation and a handoff can be complete only after DSH reads both',t=>{
 const dir=dirOf(t),jobs=[job(dir,1,more),job(dir,2,done,'handoff')]
 const page=handoffPage(jobs)
 const rows=[{item:1,decision:'continue',reason:more},{item:2,decision:'complete',reason:done}]
 for(const seen of [[],received(page,'other'),received(page,'pirten_result','other'),received(handoffPage(jobs,[2]))])
  assert.throws(()=>reviewRows(jobs,rows,seen),{code:'READ_HANDOFF_FIRST'})
 apply(dir,jobs,rows,received(page,'pirten_develop'))
 assert.deepEqual(jobs.map(m=>m.completion.state),['continue','complete'])
 assert.equal(handoffPage(jobs).handoffs.length,0)
 assert.equal(handoffPage(jobs,[1]).handoffs[0].body,more)
 assert.equal(completionCounts(jobs).complete,1)
 assert.equal(rampView({ramp:{stage:'pilot',count:2}},{status:'finished',jobs}).readyForApproval,false)
})
test('audit conflict, wrong commit, changed body and wrong batch cannot inherit a decision',t=>{
 const dir=dirOf(t),m=job(dir,1,done),rows=[{item:1,decision:'complete',reason:done}]
 const seen=received(handoffPage([m]))
 for(const issue of [{exit:1},{gitAudit:'review'},{outside:1},{archived:false},{sealed:false},{error:{}}])
  assert.throws(()=>reviewRows([{...m,...issue}],rows,seen),{code:'AUDIT_CONFLICT'})
 apply(dir,[m],rows,seen)
 assert.equal(completionOf(dir,id,m.slot,m,1).state,'uncertain')
 for(const [batch,task] of [[id,{...m,commit:'c'.repeat(40)}],[id,{...m,note:{...m.note,body:more}}],['d'.repeat(64),m]])
  assert.equal(completionOf(dir,batch,m.slot,task,0).state,'unknown')
 assert.equal(job(dir,1,more).completion.state,'pending')
})
test('32 slots are delivered in six pages without repetition and reasons persist',t=>{
 const dir=dirOf(t),jobs=Array.from({length:32},(_,i)=>job(dir,i+1,more))
 const sizes=[],seenItems=new Set()
 for(let i=0;i<6;i++){
   const page=handoffPage(jobs)
   sizes.push(page.handoffs.length)
   const rows=page.handoffs.map(({item})=>{
    assert.ok(!seenItems.has(item))
    seenItems.add(item)
    return {item,decision:item%2?'uncertain':'blocked',reason:more}
   })
   apply(dir,jobs,rows,received(page))
   assert.equal(page.remaining,completionCounts(jobs).pending)
 }
 assert.deepEqual(sizes,[6,6,6,6,6,2])
 assert.equal(completionCounts(jobs).blocked,16)
 assert.equal(completionCounts(jobs).uncertain,16)
 assert.ok(jobs.every(m=>m.completion.reason===more))
})

test('32 historical unknowns end with a report even for a stale bulk uncertain submission',()=>{
 const jobs=Array.from({length:32},(_,i)=>({slot:'task'+(i+1),exit:0,completion:{state:'unknown',source:'legacy'}}))
 const args=jobs.map((_,i)=>({item:i+1,decision:'uncertain',reason:'缺少历史交接文件正文'}))
 const plan=assessmentPlan(jobs,'finished')
 assert.equal(plan.next,'report')
 assert.equal(plan.unavailable.length,32)
 assert.deepEqual(handoffPage(jobs).submitItems,[])
 assert.match(handoffPage(jobs).guidance,/禁止提交/)
 assert.ok(reviewRows(jobs,args).every(r=>r.skipped&&!r.receipt))
 assert.throws(()=>reviewRows(jobs,[{...args[0],decision:'complete'}]),{code:'HANDOFF_UNAVAILABLE'})
 assert.equal(completionCounts(jobs).unknown,32)
})
test('mixed batch skips missing text and still enforces reading the real task',t=>{
 const dir=dirOf(t),jobs=[job(dir,1,handoff),job(dir,2,done)]
 const args=[{item:1,decision:'uncertain',reason:'缺失有效交接正文'},{item:2,decision:'complete',reason:done}]
 assert.equal(assessmentPlan(jobs,'pending').next,'wait')
 assert.equal(handoffPage(jobs,undefined,'pending').handoffs.length,0)
 assert.equal(assessmentPlan(jobs,'finished').next,'read')
 const page=handoffPage(jobs)
 assert.deepEqual(page.submitItems,[2])
 assert.throws(()=>reviewRows(jobs,args),{code:'READ_HANDOFF_FIRST'})
 const rows=reviewRows(jobs,args,received(page))
 assert.ok(rows[0].skipped)
 assert.equal(rows[1].decision,'complete')
})
test('retest evidence binds to the exact merged revision, slot commits, batch and suite totals',t=>{
 const dir=dirOf(t),sub=join(dir,id),head='1'.repeat(40),base='2'.repeat(40)
 const r={id,head:base,next:{head},published:true,maa:true}
 const jobs=Array.from({length:32},(_,i)=>job(dir,i+1,undefined))
 const suites=jobs.map((j,i)=>({slot:j.slot,commit:j.commit,batch:id,name:'test_'+i+'.rs',passed:i+1}))
 const run={version:1,head,id,base,at:Date.now(),suites,integration:{compile:0,exit:0,errors:0,ignored:0,passed:528}}
 const file=join(sub,'rust-verification-'+head+'.json')
 fs.mkdirSync(sub)
 try{
   fs.writeFileSync(file,JSON.stringify(run))
   assert.equal(offlineEvidence(dir,r,jobs,()=>id).passed,528)
   assert.equal(completionCounts(jobs).unknown,32)
   assert.equal(offlineEvidence(dir,{...r,next:{head:base}},jobs,()=>id),undefined)
   assert.equal(offlineEvidence(dir,r,jobs,()=>base),undefined)
   assert.equal(offlineEvidence(dir,r,[{...jobs[0],commit:base},...jobs.slice(1)],()=>id),undefined)
   run.integration.passed=1000
   fs.writeFileSync(file,JSON.stringify(run))
   assert.equal(offlineEvidence(dir,r,jobs,()=>id),undefined)
 }finally{fs.unlinkSync(file);fs.rmdirSync(sub)}
})
