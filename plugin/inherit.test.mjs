import {test} from 'node:test'
import assert from 'node:assert/strict'
import {nextJobs,fromTar} from './inherit.mjs'
import {stress,checkSize} from './stress.mjs'
import {authorize,planTasks} from './coordinator.mjs'
test('only paired Python HTTP fixtures are anonymized before restoring',()=>{
 const name='test_client.py',sample='Bearer '+'example-token'
 const line='headers={"Authorization": "'+sample+'"}\nassertEqual(request_headers["Authorization"], "'+sample+'")'
 const tar=data=>{
   const buf=Buffer.alloc(1024)
   buf.write(name);buf.write(data.length.toString(8),124);buf.write(data,512)
   return buf
 }
 const sanitized=fromTar(tar(line),name)
 assert.ok(!sanitized.includes(sample)&&sanitized.includes('X-Example'))
 assert.throws(()=>fromTar(tar(line.split('\n')[0]),name))
})
test('check count is selected by the operator tool arguments',()=>{
 assert.equal(checkSize(),2)
 assert.equal(checkSize(32),32)
 assert.throws(()=>checkSize('32'))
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
