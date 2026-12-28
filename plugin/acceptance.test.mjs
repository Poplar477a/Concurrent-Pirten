import {test} from 'node:test'
import assert from 'node:assert/strict'
import {collectAudited,checkTree,verifyPythonCandidate,runAcceptance} from './acceptance.mjs'

const HEX40='0123456789abcdef0123456789abcdef01234567'
const BATCH='b'.repeat(64)
const codeIs=expected=>error=>{assert.equal(error.code,expected);return true}

const planOf=slots=>({w:{tasks:slots.map(slot=>({slot,owned_files:['src/'+slot+'.rs']}))}})
const job=slot=>({slot,exit:0,uncommitted:false,outside:false,providerDenied:false,error:null,gitAudit:'verified',archived:true,sealed:true,commit:HEX40})
const finished=(jobs,extra={})=>({status:'finished',telemetry:'available',jobs,...extra})

// ---- collectAudited ----

test('collectAudited returns audited entries mapped from plans and jobs',()=>{
 const plans=new Map([[BATCH,planOf(['task1','task2'])]])
 const first={...job('task1'),commit:'1'.repeat(40)}
 const second={...job('task2'),commit:'2'.repeat(40)}
 const entries=collectAudited(finished([second,first]),plans)
 assert.deepEqual(entries,[
  {batch:BATCH,files:['src/task2.rs'],slot:'task2',head:'2'.repeat(40)},
  {batch:BATCH,files:['src/task1.rs'],slot:'task1',head:'1'.repeat(40)},
 ])
})

test('collectAudited accepts any iterable of [batch, plan] pairs',()=>{
 const entries=collectAudited(finished([job('task1')]),[[BATCH,planOf(['task1'])]])
 assert.equal(entries.length,1)
 assert.equal(entries[0].batch,BATCH)
})

test('collectAudited rejects malformed batch identifiers in plans',()=>{
 for(const bad of ['B'.repeat(64),'b'.repeat(63),'b'.repeat(65),'g'.repeat(64),'','b'.repeat(63)+' ']){
  assert.throws(()=>collectAudited(finished([]),new Map([[bad,planOf(['task1'])]])),codeIs('INVALID_BATCH'),JSON.stringify(bad))
 }
})

test('collectAudited rejects duplicate or unknown slots even in partial mode',()=>{
 const twoBatches=new Map([['a'.repeat(64),planOf(['task1'])],[BATCH,planOf(['task1'])]])
 assert.throws(()=>collectAudited(finished([job('task1')]),twoBatches),codeIs('INVALID_SLOT'))
 assert.throws(()=>collectAudited(finished([]),twoBatches,true),codeIs('INVALID_SLOT'))
 const onePlan=new Map([[BATCH,planOf(['task1'])]])
 assert.throws(()=>collectAudited(finished([job('task1'),job('task2')]),onePlan),codeIs('INVALID_SLOT'))
 assert.throws(()=>collectAudited(finished([job('task1'),job('task1')]),onePlan),codeIs('INVALID_SLOT'))
 assert.throws(()=>collectAudited(finished([job('other')]),onePlan,true),codeIs('INVALID_SLOT'))
 assert.throws(()=>collectAudited(finished([job(undefined)]),onePlan),codeIs('INVALID_SLOT'))
})

const badJobs={
 'non-zero exit':{exit:1},
 'uncommitted changes':{uncommitted:true},
 'outside edits':{outside:true},
 'provider denied':{providerDenied:true},
 'recorded error':{error:'boom'},
 'missing git audit':{gitAudit:undefined},
 'failed git audit':{gitAudit:'unverified'},
 'not archived':{archived:false},
 'not sealed':{sealed:false},
 'short commit':{commit:'abc'},
 'missing commit':{commit:undefined},
 'uppercase commit':{commit:'A'.repeat(40)},
 'non-hex commit':{commit:'z'.repeat(40)},
}
for(const [label,patch] of Object.entries(badJobs)){
 test('collectAudited rejects a job with '+label+' and partial mode skips it',()=>{
  const plans=new Map([[BATCH,planOf(['task1','task2'])]])
  const good=job('task1'),bad={...job('task2'),...patch}
  assert.throws(()=>collectAudited(finished([good,bad]),plans),codeIs('INCOMPLETE'))
  const partial=collectAudited(finished([good,bad]),plans,true)
  assert.deepEqual(partial,[{batch:BATCH,files:['src/task1.rs'],slot:'task1',head:HEX40}])
 })
}

test('collectAudited requires every planned slot unless partial',()=>{
 const plans=new Map([[BATCH,planOf(['task1','task2'])]])
 assert.throws(()=>collectAudited(finished([job('task1')]),plans),codeIs('INCOMPLETE'))
 const partial=collectAudited(finished([job('task1')]),plans,true)
 assert.deepEqual(partial.map(entry=>entry.slot),['task1'])
})

test('collectAudited rejects blocked batch state unless partial',()=>{
 const plans=new Map([[BATCH,planOf(['task1'])]])
 for(const patch of [
  {error:'failed'},
  {pause:true},
  {status:'running'},
  {status:undefined},
  {status:'needs_review'},
  {telemetry:'unavailable'},
 ]){
  const s={...finished([job('task1')]),...patch}
  assert.throws(()=>collectAudited(s,plans),codeIs('INCOMPLETE'),JSON.stringify(patch))
  assert.deepEqual(collectAudited(s,plans,true),[ {batch:BATCH,files:['src/task1.rs'],slot:'task1',head:HEX40} ])
 }
 assert.doesNotThrow(()=>collectAudited(finished([job('task1')]),plans))
})

test('collectAudited reports EMPTY_RESULT when nothing passed',()=>{
 assert.throws(()=>collectAudited(finished([]),new Map()),codeIs('EMPTY_RESULT'))
 assert.throws(()=>collectAudited(finished([]),new Map(),true),codeIs('EMPTY_RESULT'))
 const plans=new Map([[BATCH,planOf(['task1'])]])
 assert.throws(()=>collectAudited(finished([{...job('task1'),exit:1}]),plans,true),codeIs('EMPTY_RESULT'))
})

// ---- checkTree ----

const MODULES=['guard.mjs','safety.mjs','isolation.mjs','limits.mjs','lifecycle.mjs','session_metrics.py']
const row=(name,{mode='100644',type='blob',hash='d'.repeat(40)}={})=>`${mode} ${type} ${hash}\t${name}`
const tree=names=>names.map(name=>row(name)).join('\0')+'\0'

test('checkTree returns names for the fixed module set and audited tests',()=>{
 const raw=tree([...MODULES,'accounts.test.mjs','test_math.py'])
 assert.deepEqual(checkTree(raw,['accounts.test.mjs','test_math.py']),[...MODULES,'accounts.test.mjs','test_math.py'])
})

test('checkTree accepts executable modules, extra test files and repeated NULs',()=>{
 const raw=[row('guard.mjs',{mode:'100755'}),...MODULES.slice(1).map(name=>row(name)),row('extra.test.mjs'),row('tool.test.mjs',{mode:'100755'}),''].join('\0')+'\0'
 assert.deepEqual(checkTree(raw,[]),[...MODULES,'extra.test.mjs','tool.test.mjs'])
})

test('checkTree rejects any row outside the allowed file and mode scope',()=>{
 const extras=[
  ['symlink',row('guard.mjs',{mode:'120000'})],
  ['world-readable mode',row('a.test.mjs',{mode:'100664'})],
  ['non-executable module mode',row('guard.mjs',{mode:'100600'})],
  ['tree entry','040000 tree '+'d'.repeat(40)+'\tdir'],
  ['submodule','160000 commit '+'d'.repeat(40)+'\tsub'],
  ['non-blob type',row('a.test.mjs',{type:'tree'})],
  ['short hash',row('a.test.mjs',{hash:'d'.repeat(39)})],
  ['uppercase hash',row('a.test.mjs',{hash:'D'.repeat(40)})],
  ['non-hex hash',row('a.test.mjs',{hash:'z'.repeat(40)})],
  ['subdirectory path',row('tests/a.test.mjs')],
  ['uppercase name',row('Guard.mjs')],
  ['unlisted runtime file',row('native.mjs')],
  ['test prefix mismatch',row('test_a.mjs')],
  ['underscore test name',row('a_b.test.mjs')],
  ['backup suffix',row('guard.mjs.bak')],
  ['shell metacharacters',row('a.test.mjs;rm')],
  ['missing tab','100644 blob '+'d'.repeat(40)+' guard.mjs'],
 ]
 for(const [label,badRow] of extras){
  assert.throws(()=>checkTree(tree(MODULES)+badRow+'\0',[]),codeIs('TREE_SCOPE'),label)
 }
})

test('checkTree requires every runtime module',()=>{
 for(const missing of MODULES){
  const present=MODULES.filter(name=>name!==missing)
  assert.throws(()=>checkTree(tree(present),[]),codeIs('TREE_INCOMPLETE'),missing)
 }
})

test('checkTree requires every expected test file and only test-shaped expectations',()=>{
 const raw=tree(MODULES)
 assert.throws(()=>checkTree(raw,['missing.test.mjs']),codeIs('TREE_INCOMPLETE'))
 assert.throws(()=>checkTree(tree([...MODULES,'present.test.mjs']),['present.test.mjs','missing.test.mjs']),codeIs('TREE_INCOMPLETE'))
 assert.throws(()=>checkTree(raw,['guard.mjs']),codeIs('TREE_INCOMPLETE'))
 assert.throws(()=>checkTree(raw,['../x.test.mjs']),codeIs('TREE_INCOMPLETE'))
 assert.throws(()=>checkTree(raw,['Upper.test.mjs']),codeIs('TREE_INCOMPLETE'))
 assert.throws(()=>checkTree('',[]),codeIs('TREE_INCOMPLETE'))
 assert.throws(()=>checkTree('\0\0',[]),codeIs('TREE_INCOMPLETE'))
})

// ---- verifyPythonCandidate / runAcceptance argument validation (pre-Docker) ----

const source=kind=>'/audit/'+'a'.repeat(64)+'/'+kind
const validNext={source:source('mix-'+'b'.repeat(24)),head:'c'.repeat(40)}

test('verifyPythonCandidate rejects invalid root names before inspecting vault',async()=>{
 for(const root of ['',' root','a b','a/b','a.b','-a','ré','a;rm','a'.repeat(1)+'/x','../SECRETROOT']){
  await assert.rejects(verifyPythonCandidate(validNext,root,1),error=>{
   assert.equal(error.code,'RECOVERY_TEST_FAILED')
   assert.equal(error.message,'候选版本联合测试未通过或无法核验，未推进基线')
   assert.ok(!error.message.includes('SECRETROOT'))
   return true
  },JSON.stringify(root))
 }
})

test('verifyPythonCandidate rejects invalid candidate source before inspecting vault',async()=>{
 for(const bad of [
  source('combined'),
  source('mix-'+'b'.repeat(23)),
  source('mix-'+'b'.repeat(25)),
  source('mix-'+'B'.repeat(24)),
  source('mix-'+'g'.repeat(24)),
  '/audit/'+'a'.repeat(63)+'/mix-'+'b'.repeat(24),
  '/audit/'+'A'.repeat(64)+'/mix-'+'b'.repeat(24),
  '/audit/'+'a'.repeat(64)+'/mix-'+'b'.repeat(24)+'/x',
  'audit/'+'a'.repeat(64)+'/mix-'+'b'.repeat(24),
  source('mix-'+'b'.repeat(24))+'\n',
  '',
  undefined,
 ])await assert.rejects(verifyPythonCandidate({...validNext,source:bad},'pirten-plugin',1),codeIs('RECOVERY_TEST_FAILED'),JSON.stringify(bad))
})

test('verifyPythonCandidate rejects invalid candidate head before inspecting vault',async()=>{
 for(const head of ['','c'.repeat(39),'c'.repeat(41),'C'.repeat(40),'g'.repeat(40),undefined,42]){
  await assert.rejects(verifyPythonCandidate({...validNext,head},'pirten-plugin',1),codeIs('RECOVERY_TEST_FAILED'),JSON.stringify(head))
 }
})

test('runAcceptance rejects invalid receipt source or head before inspecting vault',async()=>{
 for(const bad of [
  source('other'),
  source('mix-'+'b'.repeat(23)),
  source('mix-'+'b'.repeat(25)),
  source('mix-'+'B'.repeat(24)),
  '/audit/'+'A'.repeat(64)+'/combined',
  '/audit/'+'a'.repeat(63)+'/combined',
  '/audit/'+'a'.repeat(65)+'/combined',
  '/audit/'+'a'.repeat(64)+'/combined/x',
  'audit/'+'a'.repeat(64)+'/combined',
  source('combined')+'\n',
  '',
  undefined,
 ])await assert.rejects(runAcceptance({source:bad,head:'c'.repeat(40)},[]),codeIs('INVALID_RECEIPT'),JSON.stringify(bad))
 for(const head of ['','c'.repeat(39),'c'.repeat(41),'C'.repeat(40),'g'.repeat(40),undefined,42]){
  await assert.rejects(runAcceptance({source:source('combined'),head},[]),error=>{
   assert.equal(error.code,'INVALID_RECEIPT')
   assert.equal(error.message,'无法验证合并快照')
   return true
  },JSON.stringify(head))
 }
})
