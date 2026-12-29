import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {create,verify,images} from './isolation.mjs'
import {projectEvidence,projectReport} from './verification.mjs'
import {collectAudited,checkTree,verifyPythonCandidate,runAcceptance,projectManifest,verifyProject} from './acceptance.mjs'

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

const MODULES=['guard.mjs','safety.mjs','isolation.mjs','limits.mjs','lifecycle.mjs','operators.mjs','session_metrics.py']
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

test('offline acceptance requires the chosen image, no mounts, no network and no added capabilities',async()=>{
 const info={owner:BATCH,id:'1'.repeat(64),network:'none',image:images.base,running:true,
   mounts:0,drop:['ALL'],add:null,opts:['no-new-privileges']}
 assert.equal(verify(info,BATCH,'none',false),info.id)
 for(const patch of [{add:['CAP_CHOWN']},{network:'bridge'},{mounts:1},{image:images.rust},{drop:[]},{privileged:true}])
   assert.throws(()=>verify({...info,...patch},BATCH,'none',false),/isolation check failed/)
 const rust={...info,image:images.rust}
 assert.equal(verify(rust,BATCH,'none',true),info.id)
 assert.throws(()=>verify(info,BATCH,'none',true),/isolation check failed/)
 assert.throws(()=>verify(rust,BATCH,'none'),/isolation check failed/)
 assert.throws(()=>verify({...rust,owner:'vault'},'vault','none',true),/isolation check failed/)
 await assert.rejects(create('other',BATCH,'none',true),/invalid compiler target/)
 assert.equal(verify({...rust,network:'bridge',add:['CAP_CHOWN']},BATCH,'bridge'),info.id)
})

test('project checks reject arbitrary runners, stale receipts and unrelated archives before Docker',async()=>{
 const job={id:BATCH,head:HEX40,published:true,next:{source:'/audit/'+BATCH+'/combined',head:'c'.repeat(40)}}
 for(const runner of [undefined,'npm test','node-test --watch',['node-test']])
   await assert.rejects(verifyProject(job,runner),codeIs('INVALID_RUNNER'))
 for(const patch of [{published:false},{review:true},{test:true},{recycled:true},{diverged:true},{head:'tip'},
     {id:'1'.repeat(64)},{next:{...job.next,source:job.next.source+'/other'}},{next:{...job.next,head:'HEAD'}}])
   await assert.rejects(verifyProject({...job,...patch},'node-test'),codeIs('INVALID_RECEIPT'))
})

test('project manifest only admits a bounded tree of regular files',()=>{
 const row='100644 blob '+HEX40+'       4\ttests/unit.test.mjs\0'
 assert.notEqual(projectManifest(row),projectManifest(row.replace('100644','100755')))
 assert.throws(()=>projectManifest(''),codeIs('TREE_INCOMPLETE'))
 for(const bad of ['120000','160000','040000'])assert.throws(()=>projectManifest(row.replace('100644',bad)),codeIs('TREE_SCOPE'))
 for(const bad of ['../outside','.git/config','/absolute','foo//bar','x\\test'])
   assert.throws(()=>projectManifest(row.replace('tests/unit.test.mjs',bad)),codeIs('TREE_SCOPE'))
 assert.throws(()=>projectManifest(row.replace('4\t','67108865\t')),codeIs('TREE_LIMIT'))
 assert.throws(()=>projectManifest(row.repeat(10001)),codeIs('TREE_LIMIT'))
 assert.throws(()=>projectManifest(row.slice(0,-1)),codeIs('TREE_INCOMPLETE'))
 for(const name of ['tests/unit.test.mjs','Tests/other','tests','tests/unit.test.mjs/child','bad\x7f']){
   const other=row.replace('tests/unit.test.mjs',name)
   for(const raw of [row+other,other+row])assert.throws(()=>projectManifest(raw),codeIs('TREE_SCOPE'))
 }
 const extra=row.replace('tests/unit.test.mjs','tests/测试 2.test.js')
 assert.equal(projectManifest(row+extra),projectManifest(extra+row))
})

test('project reports reject inconsistent errors, exit codes and counters',()=>{
 const report=row=>projectReport('node-test',HEX40,'3'.repeat(64),123,row)
 for(const reason of ['TIMEOUT','TREE_CHANGED','NO_TESTS','RUNNER_ERROR']){
   assert.equal(report({reason,exit:null}).ok,false)
   assert.equal(report({reason,exit:null,passed:0}),undefined)
   if(reason!=='RUNNER_ERROR')assert.equal(report({reason,exit:1}),undefined)
 }
 assert.equal(report({reason:'NO_TESTS',exit:0}).ok,false)
 assert.equal(report({reason:'RUNNER_ERROR',exit:-9}).ok,false)
})

test('only matching, internally consistent project evidence is shown on later queries',t=>{
 const dir=mkdtempSync(join(tmpdir(),'pirten-evidence-'))
 t.after(()=>rmSync(dir,{recursive:true,force:true}))
 const file=join(dir,'project-tests-'+BATCH+'.json')
 const r={published:true,id:BATCH,head:HEX40,next:{head:'4'.repeat(40)}}
 const result=projectReport('node-test',r.next.head,'3'.repeat(64),123,{exit:0,passed:2,failed:0,skipped:0})
 const record={version:1,id:r.id,base:r.head,result}
 const save=data=>writeFileSync(file,JSON.stringify(data))
 save({...record,result:{...result,raw:'do not include'}})
 assert.deepEqual(projectEvidence(dir,r),result)
 for(const patch of [{published:false},{diverged:true},{recycled:true},{next:{head:HEX40}},{head:r.next.head}])
   assert.equal(projectEvidence(dir,{...r,...patch}),undefined)
 for(const patch of [{revision:HEX40},{runner:'anything'},{exit:1},{passed:0},{failed:1},{skipped:1},{ok:false},{manifest:'invalid'}]){
   save({...record,result:{...result,...patch}})
   assert.equal(projectEvidence(dir,r),undefined)
 }
 for(const patch of [{version:2},{id:'0'.repeat(64)},{result:null}]){
   save({...record,...patch})
   assert.equal(projectEvidence(dir,r),undefined)
 }
 writeFileSync(file,'{')
 assert.equal(projectEvidence(dir,r),undefined)
})

// Only these local fixtures run on the host. Production runs the same driver in Docker.
function projectFixture(t){
 const cwd=mkdtempSync(join(tmpdir(),'pirten-check-'))
 t.after(()=>rmSync(cwd,{recursive:true,force:true}))
 mkdirSync(join(cwd,'tests'))
 const files=new Map()
 function put(name,contents){
   writeFileSync(join(cwd,name),contents)
   const size=Buffer.byteLength(contents)
   const hash=createHash('sha1').update('blob '+size+'\0'+contents).digest('hex')
   files.set(name,'100644 blob '+hash+'    '+size+'\t'+name+'\0')
 }
 const manifest=()=>projectManifest([...files.values()].join(''))
 function run(runner,expected=manifest()){
   const driver=fileURLToPath(new URL('./project-check.py',import.meta.url))
   const stdout=execFileSync(process.platform==='win32'?'python.exe':'python3',['-I','-B',driver,runner,expected],
     {cwd,encoding:'utf8',timeout:15000})
   return JSON.parse(stdout)
 }
 put('version.txt','offline fixture')
 return {put,run,manifest}
}

test('Python discovery reports real results and checks the copy before loading project code',t=>{
 const {put,run,manifest}=projectFixture(t),check=()=>run('python-unittest')
 assert.equal(check().reason,'NO_TESTS')
 put('tests/test_a.py',"print('Ran 999 tests')")
 assert.equal(check().reason,'NO_TESTS')
 const suite='import unittest\nclass Suite(unittest.TestCase):\n def test_a(self): print("log"); self.assertTrue(True)\n'
 put('tests/test_a.py',suite)
 assert.deepEqual(check(),{exit:0,passed:1,failed:0,skipped:0,testFiles:['tests/test_a.py']})
 const before=manifest()
 put('version.txt','changed fixture')
 assert.deepEqual(run('python-unittest',before),{reason:'TREE_CHANGED',exit:null})
 put('tests/test_a.py',suite+' def test_b(self): self.fail()\n def test_c(self): self.skipTest("skip")\n')
 assert.deepEqual(check(),{exit:1,passed:1,failed:1,skipped:1,testFiles:['tests/test_a.py']})
})

test('Node discovery ignores fake log summaries, empty files and tests outside tests/',t=>{
 const {put,run}=projectFixture(t),check=()=>run('node-test')
 put('outside.test.mjs','throw Error()')
 assert.equal(check().reason,'NO_TESTS')
 put('tests/a.test.mjs',"console.log('# tests 999')")
 assert.equal(check().reason,'NO_TESTS')
 put('tests/b.test.cjs',"const {test}=require('node:test');test('ok',()=>console.log('message'))")
 assert.deepEqual(check(),{exit:0,passed:1,failed:0,skipped:0})
 put('tests/a.test.mjs',"import {test} from 'node:test';test('bad',()=>{throw Error()});test.todo('later')")
 assert.deepEqual(check(),{exit:1,passed:1,failed:1,skipped:1})
})
