import test from 'node:test'
import assert from 'node:assert/strict'
import {validateExpansion} from './parallel-intent.mjs'

const task=(task,...owned_files)=>({task,owned_files})
const old=[task('validate parser','src/parser.py')]
const add=[task('write unit tests','src/parser.test.py')]
test('capacity counts additions, disjoint siblings are accepted without mutating inputs',()=>{
 const snapshot=structuredClone([old,add])
 assert.equal(validateExpansion(old,add,1),true)
 assert.deepEqual([old,add],snapshot)
 const many=Array.from({length:32},(_,i)=>task('work '+i,'dir/'+i))
 assert.equal(validateExpansion(many.slice(0,16),many.slice(16),16),true)
 assert.throws(()=>validateExpansion(old,many,32),{code:'FANOUT'})
 for(const capacity of [0,NaN,undefined,-1,33,1.5,'1'])
   assert.throws(()=>validateExpansion(old,add,capacity),{code:'FANOUT'})
 assert.throws(()=>validateExpansion(old,many.slice(0,2),1),{code:'FANOUT'})
})
test('collision checks span both plans in both directions, and include a single task',()=>{
 for(const path of ['src/parser.py','src/Parser.PY','SRC','src/parser.py/more','Src/other.py']){
   const other=[task('new',path)]
   for(const [a,b] of [[old,other],[other,old],[[...old,...other],add],[[],[...old,...other]]])
     assert.throws(()=>validateExpansion(a,b,2),{code:'FILE_OVERLAP'})
 }
 assert.throws(()=>validateExpansion(old,[task('new','x','X')],1),{code:'FILE_OVERLAP'})
 for(const name of ['validate parser','ＶＡＬＩＤＡＴＥ  Parser','validate\nparser'])
   assert.throws(()=>validateExpansion(old,[task(name,'tests.py')],1),{code:'TASK_DUPLICATE'})
})
test('malformed plans and non-file scopes are rejected',()=>{
 for(const bad of [null,{},[],[null],[task('  ','file')],[task('missing')],[{task:'bad',owned_files:'path'}]])
   assert.throws(()=>validateExpansion(old,bad,1),{code:'INVALID_TASK'})
 for(const p of [null,'','../src','src//file','src/./a','src/../a','/src/file','C:/src/a','src\\file','src/*','src/file.','AGENTS.md'])
   assert.throws(()=>validateExpansion(old,[task('new',p)],1),{code:'INVALID_TASK'})
 assert.throws(()=>validateExpansion(null,add,1),{code:'INVALID_TASK'})
})
