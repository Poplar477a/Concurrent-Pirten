import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createHash} from 'node:crypto'
import {preflight,query,reviews,diagnosis} from './mediation.mjs'
import {authorize,planTasks} from './coordinator.mjs'
import {rollup,notifyWhenDone,monitor} from './supervision.mjs'
const hash=s=>createHash('sha256').update(s).digest('hex')
const session=hash('test'),workspace=hash('ws'),r={session,workspace,project:'zone-'+session.slice(0,28)}
const topics=['核对推理后端的调用关系','验证推理失败后的回退路径']
test('structured calls are independent of vocabulary and still capped',()=>{
 for(const text of ['RAG offline pipeline','状态机和历史兼容性','请实现取消按钮','怎么结合，派遣并发研究两个仓库']){
  for(const mode of ['develop','review']){
    assert.equal(authorize(mode,text,1,r,2),true)
    assert.throws(()=>authorize(mode,text,1,r,33),{code:'FANOUT'})
  }
 }
})
test('independent review reports and preview without dispatch',()=>{
 const tasks=reviews(session,topics)
 assert.notEqual(tasks[0].files[0],tasks[1].files[0])
 assert.equal(planTasks(r.project,tasks).parallel,2)
 const result=preflight(r,{topics},1,planTasks)
 assert.equal(result.dispatched,false)
 assert.equal(result.withinBudget,false)
 assert.equal(result.suggestedParallel,1)
 assert.throws(()=>preflight(r,{topics:[...topics,topics[0]]},4,planTasks),{code:'TASK_DUPLICATE'})
})
test('preflight locates conflicting work before any model request',()=>{
 const tasks=reviews(session,topics)
 tasks[1].files=[tasks[0].files[0].toUpperCase()]
 assert.throws(()=>preflight(r,{tasks},4,planTasks),{code:'PLAN_OVERLAP'})
 tasks[1].files=['../outside']
 assert.throws(()=>preflight(r,{tasks},4,planTasks),{code:'INVALID_PATH'})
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

test('inspection remains available after repeated calls and preflight',()=>{
 const source=fs.readFileSync(new URL('./coordinator.mjs',import.meta.url),'utf8')
 assert.doesNotMatch(source,/plan_next|ctx\.inspections/)
 for(let n=0;n<16;n++)assert.equal(query({mode:'tree',offset:n}).offset,n)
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


import {dispatchWidth} from './mediation.mjs'
test('DSH chooses the pool independently of the number of queued jobs',()=>{
 for(const n of [1,3,5,6,7,11,19,32])assert.equal(dispatchWidth(n,32,32),n)
 assert.equal(dispatchWidth(13,20,8),8)
 assert.equal(dispatchWidth(12,5,32),5)
 assert.equal(dispatchWidth(undefined,9,32),9)
 for(const n of [0,1.5,33,'4',null])assert.throws(()=>dispatchWidth(n,10,32),{code:'INVALID_PARALLEL'})
})

test('acceptance is evidence, not a list of required words',()=>{
 const task={task:'增加索引导出格式的兼容性检查，覆盖旧版输入',files:['src/schema.py'],acceptance:'Run cargo check and compare output with the reference fixture'}
 assert.equal(preflight(r,{tasks:[task]},32,planTasks).count,1)
 assert.throws(()=>preflight(r,{tasks:[{...task,estimated_turns:5}]},32,planTasks),{code:'SHORT_TASK'})
})
