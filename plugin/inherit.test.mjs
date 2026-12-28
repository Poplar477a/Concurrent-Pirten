import {test} from 'node:test'
import assert from 'node:assert/strict'
import {continueIntent,nextJobs,fromTar} from './inherit.mjs'
import {stress,checkSize} from './stress.mjs'
import {authorize,planTasks} from './coordinator.mjs'
test('require explicit continuation and a new session',()=>{
 const text='现在正式执行白鹭插件第二轮 32 并发压测。请启动新会话接续上一批。'
 assert.ok(continueIntent(text))
 authorize('check',text,3,{},checkSize(text))
 assert.ok(!continueIntent('告诉我上一批32并发是否完成'))
 assert.throws(()=>authorize('check','不要启动，'+text,4,{},32))
})
test('cannot substitute other slot or missing source',()=>{
 const map=Object.fromEntries(stress.map((j,i)=>['task'+(i+1),{slot:'task'+(i+1),file:j.files[0]}]))
 assert.equal(planTasks('unit',nextJobs(map)).tasks.length,32)
 assert.throws(()=>nextJobs({...map,task3:map.task4}))
 assert.throws(()=>nextJobs({}))
})
test('only a bounded regular file with its exact name',()=>{
 const buf=Buffer.alloc(1024)
 buf.write('a.test.mjs')
 buf.write('00000000003',124)
 buf.write('abc',512)
 assert.equal(fromTar(buf,'a.test.mjs'),'abc')
 assert.throws(()=>fromTar(buf,'b.test.mjs'))
 buf[156]=50
 assert.throws(()=>fromTar(buf,'a.test.mjs'))
})
