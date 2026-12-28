import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createHash} from 'node:crypto'
import {planNext,preflight,capacity,query,reviews,diagnosis} from './mediation.mjs'
import {authorize,intentWarnings,planTasks} from './coordinator.mjs'
import {rollup,notifyWhenDone,monitor} from './supervision.mjs'
const hash=s=>createHash('sha256').update(s).digest('hex')
const session=hash('test'),workspace=hash('ws'),r={session,workspace,project:'zone-'+session.slice(0,28)}
const topics=['核对推理后端的调用关系','验证推理失败后的回退路径']
const review='检查 MAA 最小改动如何支持 NPU'
test('normal work splits within explicit limits and does not grant implementation',()=>{
 authorize('review',review,1,r,3)
 authorize('develop','请排查并修复运行报错',1,r,3)
 assert.doesNotThrow(()=>authorize('develop',review,1,r,2))
 assert.ok(intentWarnings('develop',review,1,r,2).some(w=>w.code==='REVIEW_ONLY'))
 assert.throws(()=>authorize('review',review+'只用一个代理',1,r,2),{code:'FANOUT'})
 assert.doesNotThrow(()=>authorize('review',review+'，不派发',1,r,2))
 assert.ok(intentWarnings('review',review+'，不派发',1,r,2).some(w=>w.code==='STATUS_ONLY'))
 authorize('develop','请实现功能',1,r,12)
 assert.equal(capacity('并行开到16个，最多２路'),2)
 for(const input of ['只做分工预检','只给方案','只要计划','别启动代理','dry run']){
  assert.doesNotThrow(()=>authorize('review',review+input,1,r,2))
  assert.ok(intentWarnings('review',review+input,1,r,2).some(w=>w.code==='STATUS_ONLY'),input)
 }
 assert.equal(capacity('确认',true),32)
})
test('independent review reports and preview without dispatch',()=>{
 const tasks=reviews(session,review,topics)
 assert.notEqual(tasks[0].files[0],tasks[1].files[0])
 assert.equal(planTasks(r.project,tasks).parallel,2)
 const result=preflight(r,{topics},review,1,planTasks)
 assert.equal(result.dispatched,false)
 assert.equal(result.withinBudget,false)
 assert.equal(result.suggestedParallel,1)
 assert.throws(()=>preflight(r,{topics:[...topics,topics[0]]},review,4,planTasks),{code:'TASK_DUPLICATE'})
})
test('preflight locates conflicting work before any model request',()=>{
 const tasks=reviews(session,review,topics)
 tasks[1].files=[tasks[0].files[0].toUpperCase()]
 assert.throws(()=>preflight(r,{tasks},review,4,planTasks),{code:'PLAN_OVERLAP'})
 tasks[1].files=['../outside']
 assert.throws(()=>preflight(r,{tasks},review,4,planTasks),{code:'INVALID_PATH'})
})
test('read-only project inspection accepts only bounded literal queries',()=>{
 for(const path of ['../x','C:/Users/user/file','/etc/config','.git/config','a/.env','a/AGENTS.md','a/b.pem','a\\test'])assert.throws(()=>query({path}))
 assert.throws(()=>query({mode:'find',term:''}))
 assert.throws(()=>query({mode:'read'}))
 assert.equal(query({mode:'read',path:'a/test.cpp'}).offset,0)
})
test('diagnosis preserves structured errors and never resubmits',()=>{
 const error={code:'STREAM_INTERRUPTED',cause:{code:'DECODE'}}
 const d=diagnosis({jobs:[{slot:'task1',gitAudit:'verified',sealed:true,archived:true,exit:0},{slot:'task2',error,uncommitted:0}]})
 assert.deepEqual(d.problems[0].error,error)
 assert.equal(d.retained,1)
 assert.equal(d.dispatched,false)
})
test('aggregate separate batches, deliver one non-authoritative terminal notice',()=>{
 const dir=fs.mkdtempSync(join(tmpdir(),'supervision-'))
 const ids=[hash('first'),hash('second')],head=hash('head').slice(0,40)
 const record={...r,id:ids[0],head,supplement:{id:ids[1]},ramp:{stage:'main',target:2,count:2},inspection:{key:hash(ids.join('/')),accepted:1,partial:true,eligible:false}}
 const put=(where,file,value)=>{fs.mkdirSync(where,{recursive:true});fs.writeFileSync(join(where,file),JSON.stringify(value))}
 put(join(dir,'native',workspace),session+'.json',record)
 for(const [i,id] of ids.entries()){
   const folder=join(dir,id),slot='task'+(i+1)
   put(folder,'plan.json',{key:'p'+id.slice(0,15),head,w:{project:r.project,tasks:[{slot}]}})
   put(folder,'outcome.json',{})
   put(folder,slot+'.live',{})
   put(folder,slot+'.final',{result:{slot,exit:i},metrics:{startMs:1+i,endMs:3,gitAudit:i?'review':'verified',sealed:true,archived:!i,calls:20}})
 }
 assert.equal(rollup(dir,record).peak,2)
 assert.equal(rollup(dir,record).verified,1)
 const messages=[],agent={session:{id:'test'},status:'idle',followup:m=>messages.push(m)}
 const deliver=()=>notifyWhenDone(agent,workspace,session,dir,Date.now()+1000)
 assert.ok(deliver())
 assert.equal(deliver(),false)
 assert.equal(messages[0].source.kind,'pirten-supervision')
})

test('suggest preflight before unbounded exploration without blocking deep reviews',()=>{
 const ctx={request:'只做分工预检',inspections:9}
 assert.ok(planNext(ctx))
 assert.ok(!planNext({...ctx,previewed:true}))
 assert.ok(!planNext({...ctx,request:'详细检查并拆分'}))
 assert.ok(!planNext({...ctx,request:'帮我看一下这里的代码'}))
})

test('hot reload disposes all timer generations, including queued callbacks',()=>{
 const ticks=new Set()
 const clock={setInterval(cb){ticks.add(cb);return cb},clearInterval(cb){ticks.delete(cb)}}
 let reads=0
 for(let i=0;i<100;i++){
   const ctx={effect:fn=>fn(),get agents(){reads++;return {list:()=>[]}}}
   const dispose=monitor(ctx,()=>{},clock)
   assert.equal(ticks.size,1)
   const [tick]=ticks
   tick()
   dispose()
   dispose()
   tick()
   assert.equal(ticks.size,0)
 }
 assert.equal(reads,100)
})
test('late inactive Cordis service access cannot crash the desktop host',()=>{
 for(const mode of ['service','iterator','fiber']){
   let cb,cleared=0
   const dead=()=>{throw Error('cannot get required service "agents" in inactive context')}
   const ctx={effect:fn=>fn(),fiber:{assertActive:mode==='fiber'?dead:()=>{}},get agents(){if(mode==='service')dead();return {list:dead}}}
   const dispose=monitor(ctx,()=>{},{setInterval(fn){cb=fn;return {}},clearInterval(){cleared++}})
   assert.doesNotThrow(cb)
   cb()
   dispose()
   assert.equal(cleared,1)
 }
})

test('explicit work with a concurrency budget remains authorized in the same review thread',()=>{
 const job='开始进行最小代码实现NPU推理后端的开发任务，'
 for(const phrase of ['并发数量32','并发数量为 32','并发数：３２','并行度32','并行开到32个','最多32路']){
   assert.equal(capacity(job+phrase),32)
   authorize('develop',job+phrase,5,r,32)
 }
 for(const phrase of ['并发数量32，先试跑','并发数量32可以吗？','并发数量32，查看进度','并发数量32，先等等','并发数量32，不派发']){
  assert.doesNotThrow(()=>authorize('develop',job+phrase,5,r,32))
  assert.ok(intentWarnings('develop',job+phrase,5,r,32).some(w=>w.code==='STATUS_ONLY'),phrase)
 }
 assert.throws(()=>authorize('develop',job+'并发数量32，最多2路',5,r,32),{code:'FANOUT'})
 authorize('develop',job+'并发数量32继续原任务，'+job+'并发数量32',5,r,32)
 assert.throws(()=>authorize('develop',job+'并发数量32继续原任务，'+job+'并发数量2',5,r,32),{code:'FANOUT'})
 assert.doesNotThrow(()=>authorize('develop','并发数量32',5,r,32))
 assert.ok(intentWarnings('develop','并发数量32',5,r,32).some(w=>w.code==='REVIEW_ONLY'))
})

import {dispatchWidth} from './mediation.mjs'
test('DSH chooses the pool independently of the number of queued jobs',()=>{
 for(const n of [1,3,5,6,7,11,19,32])assert.equal(dispatchWidth(n,32,32),n)
 assert.equal(dispatchWidth(13,20,8),8)
 assert.equal(dispatchWidth(12,5,32),5)
 assert.equal(dispatchWidth(undefined,9,32),9)
 for(const n of [0,1.5,33,'4',null])assert.throws(()=>dispatchWidth(n,10,32),{code:'INVALID_PARALLEL'})
 assert.equal(capacity('继续推进重写项目'),32)
 assert.equal(capacity('开发，并发不超过3'),3)
 assert.equal(capacity('串行开发'),1)
 assert.equal(capacity('不要并发'),1)
})
