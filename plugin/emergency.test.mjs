import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {digest} from './core.mjs'
import {location} from './isolation.mjs'
import {readSidecar} from './sidecar.mjs'
import {retentionMs} from './session-policy.mjs'
import {listEmergency,sealedIssues,buildEmergencyPrompt,validatePrompt,parseDirty,allowedFile,validateSlotRead,
 inspectEmergency,runEmergency,collectEmergency,reconcileEmergency} from './emergency.mjs'

const SID='01a2bc90-4d81-7c82-be62-f1f2aea6f068',CID='c'.repeat(64),BASE='a'.repeat(40),NEXT='b'.repeat(40)
const sha256=data=>createHash('sha256').update(data).digest('hex')
const PACKAGED=sha256(fs.readFileSync(new URL('./budget.py',import.meta.url)))
const OLDER=sha256('older governor fixture')

function snapshot(state){
 return fs.readdirSync(state,{recursive:true}).sort().map(name=>{
  const path=join(state,name),stat=fs.statSync(path)
  return [name,stat.mtimeMs,stat.isFile()?fs.readFileSync(path):null]
 })
}

function makeState(){
 const state=mkdtempSync(join(tmpdir(),'pirten-emergency-'))
 const scope={account:'original',provider:'free',native:true,channel:'pirten',mode:'implement',maxTasks:2,fingerprint:'f'.repeat(64)}
 const head=BASE
 const w={project:'demo',parallel:2,tasks:[
  {slot:'task7',estimated_turns:24,owned_files:['src/a.rs'],task:'修复解析模块并补齐边界测试用例，确保离线可验证并且不扩大文件范围。'.repeat(2),acceptance:'rustc --test 全部通过，仅改独占文件'},
  {slot:'task8',estimated_turns:24,owned_files:['src/b.rs'],task:'实现另一个模块并补齐边界测试用例，确保离线可验证并且不扩大文件范围。'.repeat(2),acceptance:'rustc --test 全部通过，仅改独占文件'}
 ]}
 const id=digest(w,head,scope)
 const dir=join(state,id)
 fs.mkdirSync(dir,{recursive:true})
 fs.writeFileSync(join(dir,'plan.json'),JSON.stringify({version:2,account:'original',provider:'free',channel:'pirten',head,key:'p'+id.slice(0,15),w:{project:'demo',parallel:2,tasks:w.tasks.map(t=>({slot:t.slot}))}}))
 const failed={calls:9,peakInput:22000,sealed:true,archived:false,gitAudit:'review',commit:head,error:{code:'STREAM_INTERRUPTED'},streamFailure:'DISCONNECTED',flags:['nonzero_exit','below_18','no_committed_diff','stream_interrupted','audit_review']}
 for(const slot of ['task7','task8']){
  fs.writeFileSync(join(dir,slot+'.final'),JSON.stringify({result:{slot,exit:1,seconds:20},metrics:failed}))
  fs.writeFileSync(join(dir,slot+'.prepared'),JSON.stringify({cid:CID,at:1,rulesHash:'r'.repeat(64),promptHash:'p'.repeat(64)}))
  fs.writeFileSync(join(dir,slot+'.live'),JSON.stringify({cid:CID,at:2,phase:'executing'}))
 }
 fs.writeFileSync(join(state,'limits.json'),JSON.stringify({account:'developer',rev:8,limit:2,confirmed:2,
  accounts:[{id:'original',name:'原账户',provider:'free',limit:32,confirmed:32},{id:'developer',name:'开发者计划',provider:'ws',limit:2,confirmed:2}]}))
 return {state,id,dir,plan:{w,head,scope}}
}
function fakeBackend(fix,options={}){
 const {id}=fix
 const runtime=options.runtime??{budget:true,assignment:true,budgetSha256:PACKAGED}
 const statuses=Object.fromEntries(fix.plan.w.tasks.map(t=>[t.slot,options.status||'exited']))
 const slotOf=name=>name.slice(name.lastIndexOf('-')+1)
 const ctx={mode:options.mode||'before',inputs:[],launches:[],starts:0,stops:0,statuses}
 const read=loc=>{
  const slot=loc.dir.split('/').pop()
  if(ctx.mode==='lost')return {ok:true,sessionFiles:1,session:{id:SID,metaId:SID,cwd:loc.dir,metaType:'session_meta',calls:20,malformed:0},
   markers:{start:'1000'},runnerAlive:false,budget:{stage:'normal',calls:20,peak:30000},head:BASE,dirty:'',runtime,hooks:true,config:true,
   handoff:{exists:true,bytes:100,sha256:'1'.repeat(64),sections:1}}
  if(ctx.mode==='before'||(ctx.mode==='done'&&slot!=='task7'))return {ok:true,sessionFiles:1,session:{id:SID,metaId:SID,cwd:loc.dir,metaType:'session_meta',calls:9,malformed:0},
   markers:{},budget:{stage:'normal',calls:9,peak:22000},head:BASE,dirty:'',runtime,hooks:true,config:true,
   handoff:{exists:true,bytes:100,sha256:'1'.repeat(64),sections:1}}
  return {ok:true,sessionFiles:1,session:{id:SID,metaId:SID,cwd:loc.dir,metaType:'session_meta',calls:26,malformed:0},
   markers:{start:'1000',exit:'0',end:'2000'},runnerAlive:false,budget:{stage:'normal',calls:26,peak:30000},head:NEXT,dirty:'',
   runtime,hooks:true,config:true,handoff:{exists:true,bytes:180,sha256:'2'.repeat(64),sections:5}}
 }
 const deps={
  watch:false,
  loadPlan:async key=>{assert.equal(key,id);return {w:fix.plan.w,head:fix.plan.head,scope:fix.plan.scope}},
  inspectContainer:async(_id,slot)=>({cid:CID,loc:location(id,slot),status:statuses[slot]||'exited',name:location(id,slot).name}),
  start:async name=>{statuses[slotOf(name)]='running';ctx.starts++},
  stop:async name=>{statuses[slotOf(name)]='exited';ctx.stops++},
  status:async name=>statuses[slotOf(name)]||'exited',
  readSlot:async(_cid,loc)=>read(loc),
  gitRange:async(_cid,_loc,from,to)=>{if(from===to)return {count:0,names:[]};return {count:to===NEXT?1:0,names:to===NEXT?['src/a.rs']:[]}},
  input:async(args,data)=>{ctx.inputs.push({args,data})},
  launch:async payload=>{ctx.launches.push(payload)}
 }
 ctx.interrupt=()=>{ctx.mode='lost'}
 ctx.complete=()=>{ctx.mode='done'}
 return {ctx,deps}
}

test('sealed issues classify failures and short sessions',()=>{
 const bad={sealed:true,archived:false,gitAudit:'review',calls:9,commit:BASE,error:{code:'STREAM_INTERRUPTED'},streamFailure:'DISCONNECTED',flags:['stream_interrupted']}
 const issues=sealedIssues(bad,1)
 for(const expected of ['not_archived','audit_review','nonzero_exit','error:STREAM_INTERRUPTED','stream:DISCONNECTED','below_18'])assert(issues.includes(expected),expected)
 const healthy={sealed:true,archived:true,gitAudit:'verified',calls:25,commit:BASE}
 assert.deepEqual(sealedIssues(healthy,0),[])
 assert(sealedIssues({...healthy,calls:10},0).includes('below_18'))
 assert(sealedIssues({...healthy,released:true},0).includes('released'))
})

test('manual emergency after upstream rejection keeps the sealed session, budget and ownership',async t=>{
 const fix=makeState()
 t.after(()=>rmSync(fix.state,{recursive:true,force:true}))
 const file=join(fix.dir,'task7.final'),final=JSON.parse(fs.readFileSync(file,'utf8'))
 final.metrics.providerFailure={code:'UPSTREAM_CREDENTIAL_REJECTED',status:400,source:'task_complete',retryable:false}
 final.metrics.error={code:final.metrics.providerFailure.code}
 delete final.metrics.streamFailure
 final.metrics.flags=final.metrics.flags.filter(flag=>flag!=='stream_interrupted')
 fs.writeFileSync(file,JSON.stringify(final))
 const {ctx,deps}=fakeBackend(fix)
 const run=await runEmergency({state:fix.state,batch:fix.id,slot:'task7',deps})
 assert.equal(run.phase,'launched')
 assert.equal(ctx.starts,1)
 assert.equal(ctx.launches.length,1)
 const {cid,slot,account,provider}=ctx.launches[0]
 assert.deepEqual([cid,slot,account,provider],[CID,'task7','original','free'])
 assert.deepEqual([run.sessionId,run.callsBefore,run.peakBefore,run.baseHead],[SID,9,22000,BASE])
 const record=JSON.parse(fs.readFileSync(join(fix.state,'emergency',run.runId+'.json')))
 assert.deepEqual(record.ownedFiles,['src/a.rs'])
 const [prompt,runner]=ctx.inputs.map(input=>input.data)
 assert(prompt.includes('src/a.rs')&&!prompt.includes('src/b.rs'))
 assert(runner.includes(' resume ')&&runner.includes(' '+SID+' -'))
 assert(!runner.includes('--last'))
 assert.deepEqual(JSON.parse(fs.readFileSync(file)),final)
})

test('emergency prompt and validation stay bounded and same-session',()=>{
 const text=validatePrompt('  请继续完成原任务并补充测试。\r\n不要新建会话。  ')
 assert(text.includes('不要新建会话'))
 assert.throws(()=>validatePrompt('短'),{code:'INVALID_PROMPT'})
 assert.throws(()=>validatePrompt('x'.repeat(8001)),{code:'INVALID_PROMPT'})
 assert.throws(()=>validatePrompt('x\u0000'.repeat(20)),{code:'INVALID_PROMPT'})
 const prompt=buildEmergencyPrompt({slot:'task7',task:'实现解析模块并补测试\n请先核对现有源码、测试入口与实际依赖，再依据任务逐项验证',acceptance:'离线测试通过',files:['src/a.rs','tests/test_a.py'],calls:9,peak:22000,issues:['stream:DISCONNECTED','below_18']})
 assert(prompt.includes('同一会话续问'))
 assert(prompt.includes('HANDOFF-task7.md'))
 assert(prompt.includes('src/a.rs, tests/test_a.py'))
 assert(prompt.includes('当前 9 次'))
 assert(prompt.includes('不新建会话'))
 assert(!prompt.includes('请先核对现有源码'))
})

test('dirty parsing and ownership checks',()=>{
 assert.deepEqual(parseDirty('A  mobile-kb/src/x.py\n M a/b.rs\nR  old.rs -> new.rs\n'),['mobile-kb/src/x.py','a/b.rs','new.rs'])
 assert.equal(allowedFile(['src/a.rs','dir/'],'dir/sub/file.py'),true)
 assert.equal(allowedFile(['src/a.rs'],'src/b.rs'),false)
})

test('validateSlotRead rejects session, ownership and baseline mismatches',()=>{
 const loc={dir:'/workspace-wt/pkey/task7'}
 const metrics={calls:9}
 const owned=['src/a.rs']
 const read={ok:true,sessionFiles:1,session:{id:SID,metaId:SID,cwd:loc.dir,metaType:'session_meta',calls:9},head:BASE,dirty:'',runtime:{budget:true,assignment:true},hooks:true,config:true,handoff:{exists:true,bytes:1,sha256:'x',sections:0}}
 const range={count:0,names:[]}
 const ok=validateSlotRead(read,{metrics,loc,owned,base:BASE,expectedHead:BASE,range})
 assert.equal(ok.sessionId,SID)
 assert.equal(ok.recordStale,false)
 assert.throws(()=>validateSlotRead({...read,sessionFiles:2},{metrics,loc,owned,base:BASE,expectedHead:BASE,range}),{code:'SESSION_COUNT'})
 assert.throws(()=>validateSlotRead({...read,session:{...read.session,cwd:'/workspace-wt/pkey/task8'}},{metrics,loc,owned,base:BASE,expectedHead:BASE,range}),{code:'SESSION_MISMATCH'})
 assert.throws(()=>validateSlotRead({...read,session:{...read.session,calls:5}},{metrics,loc,owned,base:BASE,expectedHead:BASE,range}),{code:'SESSION_MISMATCH'})
 assert.throws(()=>validateSlotRead(read,{metrics,loc,owned,base:BASE,expectedHead:BASE,range:{count:1,names:['src/other.rs']}}),{code:'OUTSIDE_OWNERSHIP'})
 assert.throws(()=>validateSlotRead({...read,dirty:' M src/other.rs'},{metrics,loc,owned,base:BASE,expectedHead:BASE,range}),{code:'OUTSIDE_OWNERSHIP'})
 assert.throws(()=>validateSlotRead({...read,runtime:{budget:false,assignment:true}},{metrics,loc,owned,base:BASE,expectedHead:BASE,range}),{code:'RUNTIME_INCONSISTENT'})
 const stale=validateSlotRead({...read,head:NEXT},{metrics,loc,owned,base:BASE,expectedHead:BASE,range:{count:1,names:['src/a.rs']}})
 assert.equal(stale.recordStale,true)
})

test('list reports retained sealed problems and hides healthy or released slots',()=>{
 const fix=makeState(),id=fix.id
 const healthy={calls:25,peakInput:30000,sealed:true,archived:true,gitAudit:'verified',commit:BASE}
 const short={...healthy,calls:12,released:true}
 fs.writeFileSync(join(fix.dir,'task1.final'),JSON.stringify({result:{slot:'task1',exit:0},metrics:healthy}))
 fs.writeFileSync(join(fix.dir,'task3.final'),JSON.stringify({result:{slot:'task3',exit:0},metrics:short}))
 fs.writeFileSync(join(fix.dir,'plan.json'),JSON.stringify({...JSON.parse(fs.readFileSync(join(fix.dir,'plan.json'),'utf8')),w:{project:'demo',parallel:4,tasks:[{slot:'task1'},{slot:'task3'},{slot:'task7'},{slot:'task8'}]}}))
 const only=listEmergency({state:fix.state})
 assert.deepEqual(only.items.map(x=>x.slot).sort(),['task7','task8'])
 const one=listEmergency({state:fix.state,batch:id.slice(0,8)})
 assert.equal(one.count,2)
 assert(one.items.every(x=>x.batchId===id&&x.container.startsWith('pirten-p')))
 const all=listEmergency({state:fix.state,includeReleased:true})
 assert(all.items.some(x=>x.slot==='task3'&&x.released))
 rmSync(fix.state,{recursive:true,force:true})
})

test('inspect compares governor hashes without changing state or leaving the container running',async t=>{
 const fix=makeState(),{id,state}=fix
 t.after(()=>rmSync(state,{recursive:true,force:true}))
 const before=snapshot(state)
 for(const [metadata,expected] of [
  [{budgetSha256:PACKAGED},PACKAGED],[{budgetSha256:OLDER},OLDER],
  [{budgetSha256:null},null],[{},null],[{budgetSha256:'private/path'},null],[{budget:false},null]
 ]){
  const runtime={budget:true,assignment:true,...metadata}
  const {ctx,deps}=fakeBackend(fix,{runtime})
  if(expected===OLDER){
   const read=deps.readSlot
   deps.readSlot=async(...args)=>({...await read(...args),budget:null})
  }
  const report=await inspectEmergency(id,'task7',{state,deps})
  assert.equal(report.packagedBudgetSha256,PACKAGED)
  assert.equal(report.containerBudgetSha256,expected)
  assert.equal(report.governorMatches,expected===PACKAGED)
  if(expected===PACKAGED)assert.equal(report.governorNote,null)
  else if(expected===OLDER){
   assert.match(report.governorNote,/旧版.*阶段阈值.*不自动替换/)
   assert.equal(report.budgetStage,null)
   assert.equal(report.session.calls,9)
  }else assert.match(report.governorNote,/无法核对版本/)
  assert(!JSON.stringify(report).includes('private/path'))
  assert(!JSON.stringify(report).includes(import.meta.dirname))
  assert.equal(report.eligible,runtime.budget)
  if(!runtime.budget)assert.equal(report.blocked,'RUNTIME_INCONSISTENT')
  assert.equal(ctx.statuses.task7,'exited')
  assert.equal(ctx.starts,1)
  assert.equal(ctx.stops,1)
  assert.deepEqual(ctx.inputs,[])
  assert.deepEqual(ctx.launches,[])
  assert.deepEqual(snapshot(state),before)
 }
})

test('the slot reader hashes only regular governor files up to 1 MiB without executing them',async t=>{
 if(process.platform==='win32')return t.skip('the slot reader requires POSIX file flags')
 try{execFileSync('python3',['-V'])}catch(e){if(e.code==='ENOENT')return t.skip('python3 unavailable');throw e}
 const fix=makeState(),{id,state,dir}=fix
 t.after(()=>rmSync(state,{recursive:true,force:true}))
 const {ctx,deps}=fakeBackend(fix)
 // Execute the actual reader locally with temporary home, work and tmp directories.
 delete deps.readSlot
 deps.docker=async(_exec,_cid,python,...args)=>
  execFileSync(python,[...args.slice(0,4),dir,dir,dir,'','task7'],{encoding:'utf8',timeout:5000})
 const check=async expected=>{
  const report=await inspectEmergency(id,'task7',{state,deps})
  assert.notEqual(report.blocked,'SLOT_READ_FAILED')
  assert.equal(report.containerBudgetSha256,expected)
  assert.equal(report.governorMatches,expected===PACKAGED)
  assert.equal(ctx.statuses.task7,'exited')
 }
 const file=join(dir,'budget.py')
 await check(null)
 fs.copyFileSync(new URL('./budget.py',import.meta.url),file)
 await check(PACKAGED)
 const bytes=Buffer.alloc(1024*1024,0xff)
 fs.writeFileSync(file,bytes)
 await check(sha256(bytes))
 assert.deepEqual(fs.readFileSync(file),bytes)
 fs.appendFileSync(file,'x')
 await check(null)
 fs.unlinkSync(file)
 fs.symlinkSync('task7.final',file)
 await check(null)
 assert(fs.lstatSync(file).isSymbolicLink())
})

test('an older governor changes only the default guidance and is recorded through reconciliation',async t=>{
 const fix=makeState(),{id,state}=fix
 t.after(()=>rmSync(state,{recursive:true,force:true}))
 const {ctx,deps}=fakeBackend(fix,{runtime:{budget:true,assignment:true,budgetSha256:OLDER}})
 const launched=await runEmergency({batch:id,slot:'task7',state,deps})
 assert.equal(launched.packagedBudgetSha256,PACKAGED)
 assert.equal(launched.containerBudgetSha256,OLDER)
 assert.equal(launched.governorMatches,false)
 assert.match(launched.governorNote,/旧版.*阶段阈值/)
 const text=ctx.inputs[0].data
 assert(text.includes(launched.governorNote))
 assert(!text.includes('86 次或 225K'))
 assert.equal(launched.promptSha256,sha256(text))
 assert.equal(launched.promptBytes,Buffer.byteLength(text))
 assert.deepEqual(ctx.inputs.map(x=>x.args.at(-1)),['prompt','sh'].map(ext=>location(id,'task7').tmp+'/emergency-'+launched.runId+'.'+ext))
 ctx.complete()
 const done=await collectEmergency(launched.runId,{state,deps})
 assert.equal(done.governorNote,launched.governorNote)
 const [row]=reconcileEmergency({state}).rows
 assert.equal(row.governorMatches,false)
 assert.equal(row.containerBudgetSha256,OLDER)
 assert.equal(row.governorNote,launched.governorNote)
 fs.unlinkSync(join(state,'emergency',launched.runId+'.json'))
 assert.deepEqual(reconcileEmergency({state}).rows,[row])
 const prompt='请按原任务要求继续补充验证。'
 const custom=await runEmergency({batch:id,slot:'task8',prompt,state,deps})
 assert.equal(ctx.inputs[2].data,prompt)
 assert.equal(custom.promptSha256,sha256(prompt))
 assert.equal(custom.governorNote,launched.governorNote)
})

test('run, concurrency cap, and collect finalize a sealed session',async()=>{
 const fix=makeState(),id=fix.id
 const {ctx,deps}=fakeBackend(fix)
 const inspected=await inspectEmergency(id.slice(0,8),'task7',{state:fix.state,deps})
 assert.equal(inspected.eligible,true)
 assert.equal(inspected.session.calls,9)
 assert.equal(ctx.statuses.task7,'exited')
 const first=await runEmergency({batch:id.slice(0,8),slot:'task7',state:fix.state,deps})
 assert.equal(first.ok,true)
 assert.equal(first.phase,'launched')
 assert.equal(first.governorMatches,true)
 assert.equal(first.governorNote,null)
 assert(ctx.inputs[0].data.includes('86 次或 225K'))
 assert.equal(first.sessionId,SID)
 assert.equal(first.callsBefore,9)
 assert.equal(first.occupied,1)
 assert.equal(ctx.statuses.task7,'running')
 assert(ctx.inputs.some(x=>x.data.includes('同一会话续问')))
 assert(ctx.inputs.every(x=>!JSON.stringify(x).includes('PIRTEN_API_KEY')))
 assert.equal(ctx.launches.length,1)
 const second=await runEmergency({batch:id.slice(0,8),slot:'task8',state:fix.state,deps})
 assert.equal(second.ok,true)
 assert.equal(second.occupied,2)
 await assert.rejects(()=>runEmergency({batch:id.slice(0,8),slot:'task7',state:fix.state,deps}),{code:'EMERGENCY_BUSY'})
 ctx.complete()
 const done=await collectEmergency(first.runId,{state:fix.state,deps})
 assert.equal(done.phase,'done')
 assert.equal(done.exit,0)
 assert.equal(done.callsAfter,26)
 assert.equal(done.peakAfter,30000)
 assert.equal(done.sessionPreserved,true)
 assert.equal(done.commitsAdded,1)
 assert.deepEqual(done.outsideFiles,[])
 assert.equal(done.handoffUpdated,true)
 assert.equal(done.commitAfter,NEXT)
 assert.equal(ctx.statuses.task7,'exited')
 assert.equal(ctx.statuses.task8,'running')
 rmSync(fix.state,{recursive:true,force:true})
})

test('runner exit without receipts becomes interrupted and reseals the container',async()=>{
 const fix=makeState(),id=fix.id
 const {ctx,deps}=fakeBackend(fix)
 const started=await runEmergency({batch:id.slice(0,8),slot:'task7',state:fix.state,deps})
 assert.equal(started.phase,'launched')
 ctx.interrupt()
 const final=await collectEmergency(started.runId,{state:fix.state,deps})
 assert.equal(final.phase,'interrupted')
 assert.equal(final.note,'runner_exited_without_receipt')
 assert.equal(final.callsObserved,20)
 assert.equal(ctx.statuses.task7,'exited')
 assert.equal(fs.existsSync(join(fix.dir,'task7.emergency.json')),false)
 const [row]=reconcileEmergency({state:fix.state}).rows
 assert.equal(row.phase,'interrupted')
 assert.equal(row.emergencyCalls,20)
 assert.equal(row.sidecarPresent,false)
 rmSync(fix.state,{recursive:true,force:true})
})

test('successful collection publishes a summary without changing the sealed final or outcome',async t=>{
 const fix=makeState(),{id,state,dir}=fix
 t.after(()=>rmSync(state,{recursive:true,force:true}))
 const {ctx,deps}=fakeBackend(fix)
 const final=join(dir,'task7.final'),outcome=join(dir,'outcome.json')
 const sealed=fs.readFileSync(final),original='{"status":"needs_review"}\n'
 fs.writeFileSync(outcome,original)
 const {runId}=await runEmergency({batch:id,slot:'task7',state,deps})
 assert.equal(readSidecar(state,id,'task7'),null)
 ctx.complete()
 const done=await collectEmergency(runId,{state,deps})
 assert.equal(done.phase,'done')
 assert.deepEqual(readSidecar(state,id,'task7'),{
  version:1,batch:id,slot:'task7',runId,finishedAt:done.finishedAt,updatedAt:done.updatedAt,exit:0,
  callsBefore:9,callsAfter:26,peakBefore:22000,peakAfter:30000,commitBefore:BASE,commitAfter:NEXT,
  commitsAdded:1,outsideFiles:[],sessionPreserved:true,handoffUpdated:true,handoffSha256:'2'.repeat(64),budgetStage:'normal',
  packagedBudgetSha256:PACKAGED,containerBudgetSha256:PACKAGED
 })
 assert.deepEqual(fs.readFileSync(final),sealed)
 assert.equal(fs.readFileSync(outcome,'utf8'),original)
 assert.deepEqual(JSON.parse(fs.readFileSync(join(state,'emergency',runId+'.json'))),done)
 fs.unlinkSync(join(dir,'task7.emergency.json'))
 assert.deepEqual(await collectEmergency(runId,{state,deps}),done)
 assert.equal(fs.existsSync(join(dir,'task7.emergency.json')),false,'terminal polls must not republish')
})

for(const [reason,change] of [
 ['outside edit',read=>{read.dirty='?? src/b.rs'}],
 ['different session',read=>{read.session.id='other'}],
 ['multiple sessions',read=>{read.sessionFiles=2}],
 ['nonzero exit',read=>{read.markers.exit='1'}]
])test('no sidecar for a completed run with '+reason,async t=>{
 const fix=makeState(),{id,state,dir}=fix
 t.after(()=>rmSync(state,{recursive:true,force:true}))
 const {ctx,deps}=fakeBackend(fix)
 const {runId}=await runEmergency({batch:id,slot:'task7',state,deps})
 ctx.complete()
 const readSlot=deps.readSlot
 deps.readSlot=async(...args)=>{const read=await readSlot(...args);change(read);return read}
 const done=await collectEmergency(runId,{state,deps})
 assert.equal(done.phase,'done')
 assert(done.outsideFiles.length||!done.sessionPreserved||done.exit!==0)
 assert.equal(fs.existsSync(join(dir,'task7.emergency.json')),false)
 assert.equal(reconcileEmergency({state}).rows[0].sidecarPresent,false)
})

test('a missing batch directory does not block collection or recreate the batch',async t=>{
 const fix=makeState(),{id,state,dir}=fix
 t.after(()=>rmSync(state,{recursive:true,force:true}))
 const {ctx,deps}=fakeBackend(fix)
 const {runId}=await runEmergency({batch:id,slot:'task7',state,deps})
 ctx.complete()
 rmSync(dir,{recursive:true})
 assert.equal((await collectEmergency(runId,{state,deps})).phase,'done')
 assert.equal(fs.existsSync(dir),false)
 const [row]=reconcileEmergency({state}).rows
 assert.equal(row.sealedCalls,null)
 assert.equal(row.emergencyCalls,26)
 assert.equal(row.sidecarPresent,false)
})

test('reconcile and CLI compare terminal runs by ID, filter slots and read sidecar-only evidence',async t=>{
 const fix=makeState(),{id,state}=fix
 t.after(()=>rmSync(state,{recursive:true,force:true}))
 const {ctx,deps}=fakeBackend(fix)
 const {runId}=await runEmergency({batch:id,slot:'task7',state,deps})
 await runEmergency({batch:id,slot:'task8',state,deps})
 assert.equal(reconcileEmergency({state}).count,0)
 ctx.complete()
 const done=await collectEmergency(runId,{state,deps})
 const filter={state,batch:id.slice(0,8),slot:'task7'}
 const expected={ok:true,count:1,rows:[{batch:id,slot:'task7',runId,phase:'done',sealedCalls:9,emergencyCalls:26,
  packagedBudgetSha256:PACKAGED,containerBudgetSha256:PACKAGED,governorMatches:true,governorNote:null,
  sealedCommit:BASE,emergencyCommit:NEXT,sidecarPresent:true,updatedAt:done.updatedAt}]}
 const before=snapshot(state)
 assert.deepEqual(reconcileEmergency(filter),expected)
 const output=execFileSync(process.execPath,[join(import.meta.dirname,'emergency.mjs'),'reconcile','--state',state,
  '--batch',filter.batch,'--slot',filter.slot],{encoding:'utf8'})
 assert.deepEqual(JSON.parse(output),expected)
 assert.equal(reconcileEmergency({...filter,slot:'task8'}).count,0)
 assert.throws(()=>reconcileEmergency({...filter,slot:'../task7'}),{code:'INVALID_SLOT'})
 assert.throws(()=>reconcileEmergency({...filter,batch:'../bad'}),{code:'INVALID_BATCH'})
 assert.deepEqual(snapshot(state),before)
 fs.unlinkSync(join(state,'emergency',runId+'.json'))
 assert.deepEqual(reconcileEmergency(filter),expected)
 const failed={batch:id,slot:'task7',runId:'f'.repeat(32),phase:'failed',finishedAt:done.updatedAt+1}
 fs.writeFileSync(join(state,'emergency',failed.runId+'.json'),JSON.stringify(failed))
 const {rows}=reconcileEmergency({state})
 assert.equal(rows.length,2)
 assert.equal(rows[0].phase,'failed')
 assert.equal(rows[0].governorMatches,false)
 assert.equal(rows[0].containerBudgetSha256,null)
 assert.match(rows[0].governorNote,/无法核对版本/)
 assert.equal(rows[0].sidecarPresent,false)
 assert.deepEqual(rows[1],expected.rows[0])
})

test('emergency respects account cooldown, pending review and handoff limits',async t=>{
 const fix=makeState(),{state,id,dir}=fix
 t.after(()=>rmSync(state,{recursive:true,force:true}))
 const {deps}=fakeBackend(fix)
 const file=join(dir,'task7.final'),original=JSON.parse(fs.readFileSync(file,'utf8'))
 const run=()=>runEmergency({batch:id,slot:'task7',state,deps})
 const hold=join(state,'hold-original-'+(Date.now()+60000))
 fs.writeFileSync(hold,'')
 assert.equal((await inspectEmergency(id,'task7',{state,deps})).blocked,'RATE_LIMITED')
 await assert.rejects(run,{code:'RATE_LIMITED'})
 fs.unlinkSync(hold)
 for(const delta of [{providerFailure:{code:'REVIEW_REQUIRED'}},{peakInput:180000}]){
  fs.writeFileSync(file,JSON.stringify({...original,metrics:{...original.metrics,...delta}}))
  assert.equal((await inspectEmergency(id,'task7',{state,deps})).blocked,'REPAIR_NOT_ALLOWED')
  await assert.rejects(run,{code:'REPAIR_NOT_ALLOWED'})
 }
})

test('seats and stale active records count against the shared cap',async()=>{
 const fix=makeState(),id=fix.id
 fs.writeFileSync(join(fix.state,'seat-0'),id)
 fs.writeFileSync(join(fix.state,'seat-1'),id)
 const {deps}=fakeBackend(fix)
 await assert.rejects(()=>runEmergency({batch:id.slice(0,8),slot:'task7',state:fix.state,deps}),{code:'EMERGENCY_BUSY'})
 rmSync(fix.state,{recursive:true,force:true})
})

test('unsealed, released and running containers are rejected with explicit codes',async()=>{
 const fix=makeState(),id=fix.id
 const {deps}=fakeBackend(fix)
 const finalPath=join(fix.dir,'task7.final'),original=JSON.parse(fs.readFileSync(finalPath,'utf8'))
 fs.writeFileSync(finalPath,JSON.stringify({...original,metrics:{...original.metrics,sealed:false}}))
 await assert.rejects(()=>inspectEmergency(id.slice(0,8),'task7',{state:fix.state,deps}),{code:'NOT_SEALED'})
 fs.writeFileSync(finalPath,JSON.stringify({...original,metrics:{...original.metrics,released:true}}))
 await assert.rejects(()=>runEmergency({batch:id.slice(0,8),slot:'task7',state:fix.state,deps}),{code:'SEALED_RELEASED'})
 fs.writeFileSync(finalPath,JSON.stringify(original))
 const running=await inspectEmergency(id.slice(0,8),'task7',{state:fix.state,deps:{...deps,inspectContainer:async(_id,slot)=>({cid:CID,loc:location(id,slot),status:'running',name:location(id,slot).name})}})
 assert.equal(running.eligible,false)
 assert.equal(running.blocked,'CONTAINER_RUNNING')
 rmSync(fix.state,{recursive:true,force:true})
})

for(const legacy of [false,true])test('expired recovery is rejected before starting a container, legacy='+legacy,async t=>{
 const fix=makeState(),{ctx,deps}=fakeBackend(fix)
 t.after(()=>rmSync(fix.state,{recursive:true,force:true}))
 const file=join(fix.dir,'task7.final'),record=JSON.parse(fs.readFileSync(file,'utf8'))
 const sealedAt=1700000000000
 if(!legacy)record.metrics.sealedAt=sealedAt
 fs.writeFileSync(file,JSON.stringify(record))
 fs.utimesSync(file,sealedAt/1000,sealedAt/1000)
 t.mock.method(Date,'now',()=>sealedAt+retentionMs)
 await assert.rejects(inspectEmergency(fix.id,'task7',{state:fix.state,deps}),{code:'SESSION_EXPIRED'})
 await assert.rejects(runEmergency({batch:fix.id,slot:'task7',state:fix.state,deps}),{code:'SESSION_EXPIRED'})
 assert.equal(ctx.starts,0)
 assert.equal(ctx.launches.length,0)
 assert.equal(fs.existsSync(join(fix.state,'emergency')),false)
})

test('recovery rechecks expiry after the asynchronous plan lookup',async t=>{
 const fix=makeState(),{ctx,deps}=fakeBackend(fix)
 t.after(()=>rmSync(fix.state,{recursive:true,force:true}))
 const file=join(fix.dir,'task7.final'),record=JSON.parse(fs.readFileSync(file,'utf8'))
 const sealedAt=1700000000000
 record.metrics.sealedAt=sealedAt
 fs.writeFileSync(file,JSON.stringify(record))
 let now=sealedAt+retentionMs-1
 t.mock.method(Date,'now',()=>now)
 const load=deps.loadPlan
 deps.loadPlan=async id=>{const plan=await load(id);now++;return plan}
 await assert.rejects(runEmergency({batch:fix.id,slot:'task7',state:fix.state,deps}),{code:'SESSION_EXPIRED'})
 assert.equal(ctx.starts,0)
 assert.equal(ctx.launches.length,0)
 assert.equal(fs.existsSync(join(fix.state,'recent-sessions.json')),false)
})

test('a completed repair renews expiry and an unfinished repair blocks another inspection',async t=>{
 const fix=makeState(),{ctx,deps}=fakeBackend(fix)
 t.after(()=>rmSync(fix.state,{recursive:true,force:true}))
 const file=join(fix.dir,'task7.final'),record=JSON.parse(fs.readFileSync(file,'utf8'))
 const now=Date.now(),finishedAt=now-1000
 record.metrics.sealedAt=now-retentionMs
 fs.writeFileSync(file,JSON.stringify(record))
 const dir=join(fix.state,'emergency'),runId='e'.repeat(32)
 fs.mkdirSync(dir)
 const write=phase=>fs.writeFileSync(join(dir,runId+'.json'),JSON.stringify({batch:fix.id,slot:'task7',phase,finishedAt}))
 write('done')
 const inspected=await inspectEmergency(fix.id,'task7',{state:fix.state,deps})
 assert.equal(inspected.eligible,true)
 assert.equal(inspected.expiresAt,finishedAt+retentionMs)
 assert.equal(ctx.starts,1)
 write('launched')
 await assert.rejects(inspectEmergency(fix.id,'task7',{state:fix.state,deps}),{code:'EMERGENCY_BUSY'})
 assert.equal(ctx.starts,1)
})
