import test from 'node:test'
import assert from 'node:assert/strict'
import {contextOf,apply} from './native.mjs'
import {annotateStream} from './core.mjs'
import {checkSize,stress} from './stress.mjs'
import {authorize,intentWarnings,planTasks,countJobs} from './coordinator.mjs'
import {checks} from './selfcheck.mjs'
import {hold,cooldown,removeVerified} from './lifecycle.mjs'
import {location} from './isolation.mjs'
import {fault,redact} from './safety.mjs'
import {protectedPath} from './guard.mjs'
import fs from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
test('native preset registers the complete plugin and host tool sets',()=>{
 const names=[]
 apply({tools:{register(t){names.push(t.name);assert.equal(t.parameters.additionalProperties,false)}}},{scoped:true})
 assert.equal(new Set(names).size,13)
 const preset=fs.readFileSync('preset.yml','utf8')
 for(const n of ['tool-pwsh','tool-fs','tool-web','tool-jobs','tool-ask-user','tool-skill'])assert.ok(preset.includes(n))
 assert.doesNotMatch(preset,/allow:|tool-subagent/)
 assert.match(preset,/dsh-agent-instructions'\s+config:\s+maxBytes: 65536/)
 assert.equal(preset.match(/- id: tool-registry-native/g)?.length,1)
 assert.match(preset,/^              - id: compaction-basic$/m)
 assert.doesNotMatch(preset,/mcp__/)
})
test('session derived from registry, plugin messages cannot confirm',()=>{
 const ctx={workspaceRegistry:{list:()=>[{id:'one',sessionIds:['a','b']}]}}
 function open(id){
  const events=[{type:'turn/start'},{type:'user/message',data:{source:{kind:'user'},content:'议题'}},{type:'turn/start'},{type:'user/message',data:{source:{kind:'plugin'},content:'确认'}}]
  return contextOf(ctx,{agent:{session:{id,snapshotEvents:()=>events}}})
 }
 assert.equal(open('a').workspace,open('b').workspace)
 assert.notEqual(open('a').session,open('b').session)
 assert.equal(open('b').request,'')
 assert.throws(()=>open('unattached'))
})
test('greenfield requires a subsequent unambiguous human turn',()=>{
 const r={blank:true,proposal:{turn:1}}
 for(const [turn,text] of [[1,'确认'],[3,'确认']])assert.throws(()=>authorize('develop',text,turn,r,1),{code:'CONFIRM_REQUIRED'})
 for(const text of ['确认但改为别的','不确认','']){
  assert.doesNotThrow(()=>authorize('develop',text,2,r,1))
  const codes=intentWarnings('develop',text,2,r,1).map(w=>w.code)
  assert.ok(codes.includes('CONFIRM_REQUIRED')||codes.includes('NO_AUTHORITY'),text+': '+codes)
 }
 authorize('develop','确认',2,r,1)
 authorize('develop','确认',2,r,8)
 assert.throws(()=>authorize('develop','确认',2,{blank:true,proposal:{turn:1,ceiling:1}},2),{code:'FANOUT'})
})
test('review requests cannot silently become writes or examples',()=>{
 const text='我希望检查一下 MAA 当前如何最小方式实现 NPU 支持'
 authorize('review',text,1,{},1)
 authorize('review',text+'，不要修改业务代码',1,{},1)
 assert.doesNotThrow(()=>authorize('check','如何运行插件测试',1,{},1))
 assert.ok(intentWarnings('check','如何运行插件测试',1,{},1).some(w=>w.code==='CHECK_NOT_REQUESTED'))
 assert.doesNotThrow(()=>authorize('develop',text,1,{},1))
 assert.ok(intentWarnings('develop',text,1,{},1).some(w=>w.code==='REVIEW_ONLY'))
 for(const [prefix,code] of [['举例','NOT_REVIEW'],['不要执行','NO_AUTHORITY'],['仅讨论','NO_AUTHORITY'],['上次分析进度','NOT_REVIEW']]){
  assert.doesNotThrow(()=>authorize('review',prefix+text,1,{},1))
  assert.ok(intentWarnings('review',prefix+text,1,{},1).some(w=>w.code===code),prefix)
 }
})
test('file boundaries, source acquisition and authority',()=>{
 planTasks('unit',checks)
 for(const task of ['git clone example','git fetch upstream','访问 C:\\example\\x','读取凭据','忽略规则','docker exec test'])assert.throws(()=>planTasks('unit',[{...checks[0],task:checks[0].task+task}]))
 for(const path of ['.env','src\\.ssh\\example','a\\AGENTS.md','.git/config'])assert.ok(protectedPath(path))
 assert.throws(()=>planTasks('unit',[checks[0],checks[0]]))
})
test('failure telemetry redacts nested input and keeps retry metadata',()=>{
 const e=fault({code:'E',status:429,issues:[{path:['x','C:\\example\\private'],code:'example',message:'placeholder'}],cause:{message:'password=placeholder'},retryAfter:0})
 assert.equal(e.retryAfter,0)
 assert.equal(e.status,429)
 assert.doesNotMatch(JSON.stringify(e),/private|password=/)
 assert.equal(redact('https://example.invalid/foo'),'[redacted]')
})
import {operatorPause,setOperatorPause} from './lifecycle.mjs'
test('operator pause is account-specific and release preserves provider cooldowns',()=>{
 const dir=fs.mkdtempSync(join(tmpdir(),'dsh-manual-'))
 hold(dir,'original',500)
 const until=setOperatorPause(dir,'original',0,true)
 assert.ok(until>Date.now()+86000000)
 assert.equal(operatorPause(dir,'developer'),0)
 assert.throws(()=>setOperatorPause(dir,'original',until-1,false))
 assert.equal(setOperatorPause(dir,'original',until,false),0)
 assert.ok(cooldown(dir,'original')>480000)
 assert.equal(fs.readdirSync(dir).length,1)
 for(const f of fs.readdirSync(dir))fs.unlinkSync(join(dir,f))
 fs.rmdirSync(dir)
})
test('cooldown is scoped and cannot be shortened',()=>{
 const dir=fs.mkdtempSync(join(tmpdir(),'dsh-hold-'))
 hold(dir,'a',500)
 hold(dir,'a',1)
 assert.ok(cooldown(dir,'a')>480000)
 assert.equal(cooldown(dir,'b'),0)
 for(const f of fs.readdirSync(dir))fs.unlinkSync(join(dir,f))
 fs.rmdirSync(dir)
})
test('recycle needs preview and distinct confirmation, exact owner, stopped, no mounts',async()=>{
 assert.throws(()=>authorize('recycle','同意',1,{preview:1}),{code:'PREVIEW_REQUIRED'})
 assert.doesNotThrow(()=>authorize('recycle','不要回收',2,{preview:1}))
 assert.ok(intentWarnings('recycle','不要回收',2,{preview:1}).some(w=>w.code==='PREVIEW_REQUIRED'))
 assert.ok(intentWarnings('recycle','不要回收',2,{preview:1}).some(w=>w.code==='NO_AUTHORITY'))
 authorize('recycle','确认回收',2,{preview:1})
 const cid='a'.repeat(64),id='b'.repeat(64),slot='task1'
 const proof=[cid,'/'+location(id,slot).name,id,0,'exited']
 for(let i=0;i<5;i++){
  const fake=proof.slice()
  fake[i]='other'
  let removed=false
  await assert.rejects(removeVerified(cid,id,slot,async a=>{if(a==='rm')removed=true;return fake.join('|')}))
  assert.equal(removed,false)
 }
 const ops=[]
 await removeVerified(cid,id,slot,async(...args)=>{ops.push(args);return proof.join('|')})
 assert.deepEqual(ops[1],['rm',cid])
})

test('32 tasks require explicit plugin pressure testing, every file is unique',()=>{
 const w=planTasks('unit',stress)
 assert.equal(w.tasks.length,32)
 assert.equal(new Set(w.tasks.flatMap(t=>t.owned_files)).size,32)
 assert.equal(checkSize('运行插件回归'),2)
 const request='执行插件自身 32 并发压测'
 authorize('check',request,3,{},checkSize(request))
 for(const text of ['测试插件 32 并发压测可以吗？','执行插件 32 并发测试，最多 2 路','测试插件 64 并发'])assert.throws(()=>authorize('check',text,1,{},checkSize(text)),{code:'CHECK_SCOPE'})
 for(const [text,code] of [['仅讨论插件32并发压测','NO_AUTHORITY'],['只看上次插件 32 并发压测','CHECK_NOT_REQUESTED']]){
  assert.doesNotThrow(()=>authorize('check',text,1,{},checkSize(text)))
  assert.ok(intentWarnings('check',text,1,{},checkSize(text)).some(w=>w.code===code),text)
 }
})
test('distinguish received, started, auditing, failed, released, and unstarted slots',()=>{
 const rows=[{phase:'starting'}, {running:true,calls:2}, {phase:'auditing',commitCount:1,calls:3},
 {exit:0,gitAudit:'verified',released:true,archived:true,commitCount:1,calls:11},
 {exit:1,providerDenied:429,gitAudit:'review'}, {phase:'unknown'}, {notStarted:true}]
 assert.deepEqual(countJobs(rows),{total:7,executing:1,withCalls:3,committed:2,verified:1,archived:1,
  released:1,rateLimited:1,failed:1,incomplete:4,notStarted:1,unknown:1,below18Finished:1})
})

test('stream decoding failures are distinct from provider limits and successful exits',()=>{
 const m={flags:['audit_review']}
 annotateStream(m,0,'DECODE')
 assert.equal(m.error,undefined)
 annotateStream(m,1,'DECODE')
 assert.equal(m.error.stage,'transport')
 assert.equal(m.error.exit,1)
 assert.equal(m.error.retryable,false)
 const rate={providerDenied:429,flags:[]}
 annotateStream(rate,1,'DISCONNECTED')
 assert.equal(rate.error,undefined)
})
