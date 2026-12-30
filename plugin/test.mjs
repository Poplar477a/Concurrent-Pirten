import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {compile,digest,work,lengthState,shouldReview,budgetIssue,engineeringCheckpoint} from './core.mjs'
import {captureNote} from './handoff.mjs'
import {execute,waitForExit,workerRules,location,images} from './isolation.mjs'

const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms))
import {transportState,recordFailure,acknowledge,requireTransport,classifySlots} from './transport.mjs'
function planFor(count=32){
  const w={project:'test-project',parallel:count,tasks:Array.from({length:count},(_,n)=>({
    slot:`slot${String(n).padStart(2,'0')}`,estimated_turns:18,
    owned_files:[`audit/slot${String(n).padStart(2,'0')}.md`],
    task:'离线调度测试任务：只生成指定审计文件并验证正反样例，不运行真实模型，不修改业务文件。'.repeat(4),
    acceptance:'运行 python3 -B audit/test_offline.py 并验证有效正反例。'
  }))}
  const head='b'.repeat(40)
  const scope={mode:'implement',maxTasks:count,account:'original',provider:'free',fingerprint:'c'.repeat(64)}
  return {id:digest(w,head,scope),head,scope,w}
}
function harness(plan,io={}){
  const root=fs.mkdtempSync(join(tmpdir(),'pirten-schedule-test-'))
  const dir=join(root,plan.id)
  fs.mkdirSync(dir)
  fs.writeFileSync(join(root,'limits.json'),JSON.stringify({
    account:'original',rev:1,limit:32,confirmed:32,
    accounts:[{id:'original',name:'test',provider:'free',limit:32,confirmed:32}]
  }))
  let executing=0
  const executions=[]
  let released=false
  const gates=[]
  const releaseExecutions=()=>{
    released=true
    while(gates.length)gates.shift()()
  }
  const waitForExecutions=async(count,timeout=5000)=>{
    const deadline=Date.now()+timeout
    while(executions.length<count&&Date.now()<deadline)await delay(5)
    assert.equal(executions.length,count,'all slots must reach execute before release')
  }
  return {root,dir,executions,releaseExecutions,waitForExecutions,io:{
    root,
    policy:()=>({account:'original',provider:'free',limit:32,confirmed:32,rev:1}),
    loadPlan:async()=>plan,
    probe:async()=>({head:plan.head,clean:true,branchMatches:true}),
    prepare:async(id,project,branch,head,t)=>{
      await delay(8)
      return {cid:`cid-${t.slot}`,key:'p'+id.slice(0,15),slot:t.slot}
    },
    execute:async(loc)=>{
      executing++
      try{
        const peak=executing
        executions.push({slot:loc.slot,peak})
        if(!released)await new Promise(resolve=>gates.push(resolve))
        return {exit:0,timedOut:false,error:null}
      }finally{executing--}
    },
    measure:async(w,id,head,t,cid,exit)=>({
      calls:20,tools:19,sessions:1,running:false,gitVerified:true,
      commit:'d'.repeat(40),commitCount:1,changed:1,outside:0,
      uncommitted:false,flags:[],gitAudit:'verified'
    }),
    archiveSlot:async()=>{},
    docker:async(...args)=>args[0]==='exec'?'MemAvailable: 99999999 kB':'',
    ...io
  }}
}

test('compile tells agents not to repeat the launcher preflight',()=>{
  const [{prompt}]=compile(planFor(1).w)
  assert.match(prompt,/临时目录预检完全由启动器执行/)
  assert.match(prompt,/不要自行执行、补充或修改预检/)
  assert.match(prompt,/预期工作目录是 \$TMPDIR\/scratch/)
  assert.doesNotMatch(prompt,/临时目录预检失败立即停下/)
})

test('execute waits for a real exit record after successful dispatch',async()=>{
  let launched=false,waited=false
  const loc={cid:'a'.repeat(64),key:'p'+'a'.repeat(15),slot:'slot00',tmp:'/tmp/slot00'}
  const result=await execute(loc,'a'.repeat(64),'original','free',{
    inspect:async()=>loc.cid,
    launch:async()=>{await delay(5);launched=true},
    wait:async(cid,tmp)=>{
      assert.equal(launched,true)
      assert.equal(cid,loc.cid)
      assert.equal(tmp,loc.tmp)
      waited=true
      return {exit:44,timedOut:false,error:null}
    }
  })
  assert.equal(waited,true)
  assert.deepEqual(result,{exit:44,timedOut:false,error:null})
})

test('execute reports launch and isolation failures without measuring an exit',async()=>{
  const loc={cid:'a'.repeat(64),key:'p'+'a'.repeat(15),slot:'slot00',tmp:'/tmp/slot00'}
  let waits=0
  const io={inspect:async()=>{throw Error('injected')},wait:async()=>{waits++}}
  assert.equal((await execute(loc,'x','original','free',io)).error.stage,'isolation')
  io.inspect=async()=>loc.cid
  io.launch=async()=>{throw Error('injected')}
  assert.equal((await execute(loc,'x','original','free',io)).error.stage,'launch')
  assert.equal(waits,0)
})

test('waitForExit preserves exit codes and distinguishes timeout from transport errors',async()=>{
  let args
  const result=await waitForExit('cid','/tmp/test',{
    exitTimeoutMs:1,
    docker:async(...values)=>{args=values;return '44\n'}
  })
  assert.deepEqual(result,{exit:44,timedOut:false,error:null})
  assert.match(args[4],/seq 1 1/)
  assert.match(args[4],/test -s .*exit\.code/)
  const timeout=Object.assign(Error('timeout'),{code:124})
  assert.deepEqual(await waitForExit('cid','/tmp/test',{docker:async()=>{throw timeout}}),
    {exit:125,timedOut:true,error:'exit_wait_timeout'})
  assert.deepEqual(await waitForExit('cid','/tmp/test',{docker:async()=>{throw Error('transport')}}),
    {exit:125,timedOut:false,error:'exit_wait_failed'})
  assert.deepEqual(await waitForExit('cid','/tmp/test',{docker:async()=>''}),
    {exit:125,timedOut:false,error:'invalid_exit_record'})
})

test('healthy 32-slot work reaches 32 real executions and records peaks',async()=>{
  const plan=planFor(),fixture=harness(plan)
  const pending=work(plan.id,fixture.io)
  try{await fixture.waitForExecutions(32)}finally{fixture.releaseExecutions()}
  const outcome=await pending
  assert.equal(outcome.status,'finished')
  assert.equal(outcome.results.length,32)
  assert.equal(outcome.started.executing,32)
  assert.equal(outcome.peaks.executing,32)
  assert.equal(fixture.executions.length,32)
  assert.equal(outcome.peaks.prepared,32)
  assert.equal(JSON.parse(fs.readFileSync(join(fixture.dir,'outcome.json'),'utf8')).peaks.executing,32)
  assert.ok(fs.readdirSync(fixture.root).every(name=>!/^seat-\d+$/.test(name)))
  for(const {slot} of plan.w.tasks){
    assert.ok(fs.existsSync(join(fixture.dir,slot+'.prepared')))
    assert.ok(fs.existsSync(join(fixture.dir,slot+'.live')))
    const {result,metrics}=JSON.parse(fs.readFileSync(join(fixture.dir,slot+'.final'),'utf8'))
    assert.equal(result.exit,0)
    assert.equal(metrics.phase,'finished')
    assert.equal(metrics.archived,true)
  }
  fs.rmSync(fixture.root,{recursive:true,force:true})
})

test('a real audit failure freezes queued work and names the trigger',async()=>{
  const plan=planFor(),fixture=harness(plan,{
    prepare:async(id,project,branch,head,t)=>{
      await delay(t.slot==='slot00'?1:60)
      return {cid:`cid-${t.slot}`,key:'p'+id.slice(0,15),slot:t.slot}
    },
    execute:async(loc)=>{
      fixture.executions.push({slot:loc.slot})
      return {exit:0,timedOut:false,error:null}
    },
    measure:async(w,id,head,t)=>({
      calls:t.slot==='slot00'?2:20,tools:1,sessions:1,running:false,gitVerified:true,
      commit:t.slot==='slot00'?head:'d'.repeat(40),commitCount:t.slot==='slot00'?0:1,
      changed:t.slot==='slot00'?0:1,outside:0,uncommitted:false,flags:[],
      gitAudit:t.slot==='slot00'?'review':'verified'
    })
  })
  const outcome=await work(plan.id,fixture.io)
  assert.equal(outcome.status,'needs_review')
  assert.equal(outcome.pause.slot,'slot00')
  assert.equal(outcome.pause.reason,'audit_review')
  assert.deepEqual(fixture.executions.map(x=>x.slot),['slot00'])
  assert.equal(outcome.results.length,32)
  const frozen=outcome.results.filter(x=>x.exit===null)
  assert.equal(frozen.length,31)
  for(const {slot} of frozen){
    const {metrics}=JSON.parse(fs.readFileSync(join(fixture.dir,slot+'.final'),'utf8'))
    assert.equal(metrics.phase,'frozen')
    assert.equal(metrics.pauseReason,'audit_review')
    assert.equal(fs.existsSync(join(fixture.dir,slot+'.live')),false)
  }
  assert.ok(plan.w.tasks.some(({slot})=>fs.existsSync(join(fixture.dir,slot+'.prepared'))))
  fs.rmSync(fixture.root,{recursive:true,force:true})
})

test('execution timeout is retained as an error instead of an early zero-session audit',async()=>{
  const plan=planFor(1),fixture=harness(plan,{
    execute:async()=>({exit:125,timedOut:true,error:'exit_wait_timeout'}),
    measure:async(w,id,head)=>({
      calls:0,tools:0,sessions:1,running:false,gitVerified:true,
      commit:head,commitCount:0,changed:0,outside:0,uncommitted:false,
      flags:[],gitAudit:'review'
    })
  })
  const outcome=await work(plan.id,fixture.io)
  assert.equal(outcome.pause.reason,'startup_error')
  const {metrics}=JSON.parse(fs.readFileSync(join(fixture.dir,'slot00.final'),'utf8'))
  assert.equal(metrics.phase,'finished')
  assert.equal(metrics.executionError,'exit_wait_timeout')
  assert.ok(metrics.flags.includes('execution_timeout'))
  assert.ok(metrics.flags.includes('startup_error'))
  assert.notEqual(metrics.archived,true)
  fs.rmSync(fixture.root,{recursive:true,force:true})
})

function dockerShell(script,input,{timeout=30000,pids=64}={}){
  const run=promisify(execFile)
  // Only these offline fixtures may use a locally built Linux image. Runtime pins stay unchanged.
  const linux=process.platform==='linux'
  const image=linux&&process.env.PIRTEN_TEST_IMAGE_ID||images.base
  assert.match(image,/^sha256:[a-f0-9]{64}$/)
  const child=run(linux?'docker':'docker.exe',[
    'run','--rm','-i','--pull=never','--workdir','/workspace','--network','none','--user','0:0','--cap-drop','ALL',
    '--security-opt','no-new-privileges','--pids-limit',String(pids),
    '--entrypoint','sh',image,'-ec',script
  ],{windowsHide:true,timeout,maxBuffer:100000})
  child.child.stdin.on('error',()=>{})
  child.child.stdin.end(input)
  return child
}
const quote=value=>`'${value.replaceAll("'",`'\\''`)}'`
const shellFile=(path,lines)=>`printf '%s\\n' ${lines.map(quote).join(' ')} >${quote(path)}`
function slotFixture(kind,script){
  const lines=['#!/bin/sh']
  if(kind==='success')lines.push('mkdir -p "$CODEX_HOME/sessions"',`echo '{"type":"token_usage_record","payload":{"usage":{"input_tokens":120}}}' >"$CODEX_HOME/sessions/test.jsonl"`)
  lines.push(kind==='failure'?'exit 7':'exit 0')
  return [
    'set -eu',
    'printf %s '+quote(Buffer.from(script).toString('base64'))+' | base64 -d >/tmp/slot-under-test',
    'sh -n /tmp/slot-under-test',
    'home=/root/offline-home',
    'work=/workspace-wt/p0123456789abcde/check',
    'tmp=/tmp/wt-p0123456789abcde-check',
    'mkdir -p "$work" "$tmp/scratch" "$home" /mockbin',
    'git init -q "$work"',
    'mkdir -p "$home/skills/session-handoff"',
    'printf %s fixture >"$home/AGENTS.md"',
    'printf %s fixture >"$home/skills/session-handoff/SKILL.md"',
    'printf %s fixture >"$tmp/assignment.txt"',
    "printf %s "+quote(Buffer.from(fs.readFileSync(new URL('./budget.py',import.meta.url))).toString('base64'))+" | base64 -d >\"$tmp/budget.py\"",
    "printf %s "+quote(Buffer.from(fs.readFileSync(new URL('./provider_error.py',import.meta.url))).toString('base64'))+" | base64 -d >\"$tmp/provider_error.py\"",
    `python3 -I -B -c 'import runpy,sys,pathlib;print(runpy.run_path(sys.argv[1])["hooks"](pathlib.Path(sys.argv[1]).parent),end="")' "$tmp/budget.py" >"$home/hooks.json"`,
    shellFile('/mockbin/codex',lines),
    shellFile('/tmp/offline-in-scratch',['#!/bin/sh','cd "$TMPDIR/scratch" || exit 44','exec "$@"']),
    'cp /tmp/offline-in-scratch "$tmp/in-scratch"',
    'chmod 700 /mockbin/codex "$tmp/in-scratch"',
    'printf \'offline fixture\\n\' >"$tmp/prompt"',
    'printf \'offline fixture\\n\' >"$work/HANDOFF-check.md"',
    `cleanup(){ rm -f "$tmp/exit.code"; }`,
    'cleanup',
    `if [ ${quote(kind)} = 'preflight' ]; then rm "$tmp/prompt"; fi`,
    'export HOME=/root CODEX_HOME="$home" PIRTEN_SLOT=check TMPDIR="$tmp" PATH="/mockbin:$PATH"',
    `if [ ${quote(kind)} = 'mismatch' ]; then export PIRTEN_SLOT=wrong; fi`,
    'cd "$work"',
    'set +e; sh -e /tmp/slot-under-test; rc=$?; set -e',
    `if [ ${quote(kind)} = 'preflight' ]; then`,
    '  test "$rc" -eq 1',
    '  test "$(cat "$tmp/exit.code")" -eq 1',
    '  test ! -e "$home/sessions"',
    `elif [ ${quote(kind)} = 'mismatch' ]; then`,
    '  test "$rc" -eq 44',
    '  test "$(cat "$tmp/exit.code")" -eq 44',
    '  test ! -e "$home/sessions"',
    `elif [ ${quote(kind)} = 'missing' ]; then`,
    '  test "$rc" -eq 79',
    '  test "$(cat "$tmp/exit.code")" -eq 79',
    'elif [ "$rc" -eq 7 ]; then',
    '  test "$(cat "$tmp/exit.code")" -eq 7',
    'else',
    '  test "$rc" -eq 0',
    '  test "$(cat "$tmp/exit.code")" -eq 0',
    '  test -d "$home/sessions"',
    'fi'
  ].join('\n')
}

for(const kind of ['preflight','mismatch','success','missing','failure'])test(`slot.sh ${kind} always records its true exit code`,async()=>{
  // prepare.py normalizes newlines before handing this script to the container.
  const script=fs.readFileSync(new URL('./slot.sh',import.meta.url),'utf8').replaceAll('\r\n','\n')
  // Keep the embedded Python and shell files out of Windows' command-line limit.
  await dockerShell('cat >/tmp/fixture.sh && sh -e /tmp/fixture.sh',slotFixture(kind,script))
}, {timeout:45000})

test('budget and tool evidence are required before second review or archive',()=>{
 const m={calls:21,peakInput:30000,governor:'normal',usageHealthy:true,pendingTools:0,unmatchedTools:0}
 assert.equal(budgetIssue(m),null)
 for(const [detail,reason] of [[{pendingTools:1},'TOOL_RESULT_PENDING'],[{unmatchedTools:2},'TOOL_RESULT_PENDING'],
     [{governor:'invalid'},'TELEMETRY_UNAVAILABLE'],[{usageHealthy:false},'TELEMETRY_UNAVAILABLE'],[{calls:86},'BUDGET_STOP']]){
   const row={...m,...detail,noteText:'excluded'}
   const checkpoint=engineeringCheckpoint('id','task1','head',row)
   assert.equal(checkpoint.issue,reason)
   assert.equal(checkpoint.requiresReview,true)
   assert.equal('noteText' in checkpoint,false)
   assert.equal(shouldReview(row,{exit:0}),false)
 }
})
test('length is measured, never inferred from the plan or tool count',()=>{
 for(const [calls,state] of [[0,'short'],[17,'short'],[18,'ready'],[60,'ready'],[67,'ready'],[68,'handoff'],[100,'limit']]){
   assert.equal(lengthState({calls,peakInput:14000,tools:70}),state)
 }
 assert.equal(lengthState({calls:23,peakInput:180000}),'handoff')
 assert.equal(lengthState({calls:23,peakInput:250000}),'limit')
 assert.equal(lengthState({calls:23,readError:true}),'unknown')
 assert.equal(lengthState({calls:23}),'unknown')
})
for(const kind of ['implement','review','check']){
 test('native '+kind+' uses selected Pirten account and holds short queued work',async()=>{
  const p=planFor(2)
  p.w.parallel=1
  Object.assign(p.scope,{channel:'pirten',native:true,test:kind==='check',mode:kind==='review'?'review':'implement'})
  p.id=digest(p.w,p.head,p.scope)
  const sent=[]
  const f=harness(p,{execute:async(loc,id,account,provider)=>{
   sent.push([account,provider])
   return {exit:0}
  },removeVerified:async()=>{}})
  const measure=f.io.measure
  f.io.measure=async(...args)=>({...await measure(...args),calls:17,peakInput:30000,pirtenModelMatched:true,highEffort:true})
  const out=await work(p.id,f.io)
  assert.deepEqual(sent,[['original','free']])
  assert.equal(out.pause?.reason,'length_short')
  assert.equal(out.started.executing,1)
  const m=JSON.parse(fs.readFileSync(join(f.dir,'slot00.final'))).metrics
  assert.equal(m.archived,true)
  assert.equal(m.lengthState,'short')
  const checkpoint=JSON.parse(fs.readFileSync(join(f.dir,'slot00.checkpoint.json')))
  assert.equal(checkpoint.calls,17)
  assert.equal(checkpoint.base,p.head)
 })
}
test('never replay test plans from the previous platform',async()=>{
 const p=planFor(1)
 Object.assign(p.scope,{native:true,test:true})
 p.id=digest(p.w,p.head,p.scope)
 const f=harness(p)
 f.releaseExecutions()
 const o=await work(p.id,f.io)
 assert.equal(o.status,'preflight_failed')
 assert.equal(f.executions.length,0)
})

const firstPass={calls:17,tools:10,gitVerified:true,gitAudit:'verified',changed:1,uncommitted:false,outside:0,sessions:1,pirtenModelMatched:true,highEffort:true,peakInput:23000,lastInput:17500}
test('same-session review excludes unusable, finished, limited or ambiguous sessions',()=>{
 assert.equal(shouldReview(firstPass,{exit:0}),true)
 for(const change of [{sealed:true},{archived:true},{notStarted:true},{calls:18},{calls:0},{readError:true},{sessions:2},{providerDenied:429},{streamFailure:'DECODE'},{outside:1},{uncommitted:true},{highEffort:false},{pirtenModelMatched:false},{secondPass:{}},{peakInput:160000},{malformedRecords:1},{lastInput:null}]){
   assert.ok(!shouldReview({...firstPass,...change},{exit:0}))
 }
 for(const run of [{exit:1},{exit:0,timedOut:true},{exit:0,error:'blocked'}])assert.ok(!shouldReview(firstPass,run))
})
for(const [before,after] of [[17,22],[8,15],[18,18]]){
 test('one seat and one archive across '+before+' to '+after+' calls',async()=>{
   const p=planFor(1)
   Object.assign(p.scope,{native:true,channel:'pirten',test:true})
   p.id=digest(p.w,p.head,p.scope)
   let runs=0,archives=0
   const f=harness(p,{removeVerified:async()=>{},archiveSlot:async()=>{archives++},
     execute:async(loc,id,account,provider,opts)=>{
       assert.equal(loc.cid,'cid-slot00')
       assert.equal(opts?.secondPass.calls,runs?before:undefined)
       runs++
       return {exit:0}
     },
     measure:async()=>({...firstPass,commit:'d'.repeat(40),flags:[],calls:runs===1?before:after})
   })
   const out=await work(p.id,f.io)
   assert.equal(runs,before<18?2:1)
   assert.equal(archives,1)
   assert.equal(out.started.executing,1)
   const m=JSON.parse(fs.readFileSync(join(f.dir,'slot00.final'))).metrics
   assert.equal(m.lengthState,after<18?'short':'ready')
   assert.equal(m.secondPass?.after,before<18?after:undefined)
 })
}
test('short sibling cannot cancel an in-flight acceptance review or launch queued work',async()=>{
 const p=planFor(3)
 Object.assign(p.scope,{native:true,channel:'pirten'})
 p.w.parallel=2
 p.id=digest(p.w,p.head,p.scope)
 const counts=new Map()
 let archived,started
 const entered=new Promise(resolve=>{started=resolve})
 const finished=new Promise(resolve=>{archived=resolve})
 const f=harness(p,{removeVerified:async()=>{},archiveSlot:async()=>archived(),
   execute:async loc=>{
     counts.set(loc.slot,(counts.get(loc.slot)||0)+1)
     if(loc.slot==='slot01'){started();await finished}
     else await entered
     return {exit:0}
   },
   measure:async(w,id,head,t)=>({...firstPass,commit:'d'.repeat(40),flags:[],calls:t.slot==='slot00'?10+counts.get(t.slot):16+counts.get(t.slot)})
 })
 const out=await work(p.id,f.io)
 assert.equal(out.pause.reason,'length_short')
 assert.equal(counts.get('slot00'),2)
 assert.equal(counts.get('slot01'),2)
 assert.equal(counts.has('slot02'),false)
})
test('resume launcher reads its own exit status, not the first pass receipt',async()=>{
 const loc={cid:'a'.repeat(64),slot:'task1',key:'p'+'a'.repeat(15),configDigest:'b'.repeat(64)}
 const out=await execute(loc,'x','original','free',{secondPass:{commit:'d'.repeat(40),calls:17},
   inspect:async()=>loc.cid,launch:async(_,args)=>{
    assert.ok(args.includes('-ReviewCommit'))
    assert.equal(args.at(-1),'17')
    return {stdout:'REVIEW_EXIT=23'}
   },wait:async()=>assert.fail('stale exit')})
 assert.equal(out.exit,23)
})

test('isolated worktree reads only the terminal per-slot regular handoff, never a shared or linked file',async()=>{
 const source=fs.readFileSync(new URL('./probe.py',import.meta.url),'utf8').replace('from session_metrics import usage','').replace('from provider_error import classify_stderr, terminal_error, read_retry, valid_failure, select_failure, retry_after','').split('def main():')[0]
 await dockerShell('python3 -I -B -',source+String.raw`
import tempfile,os
with tempfile.TemporaryDirectory() as d:
    root=Path(d).resolve()
    own=root/'HANDOFF-task1.md'
    sibling=root/'HANDOFF-task2.md'
    sibling.write_text('unrelated')
    (root/'HANDOFF.md').write_text('shared')
    assert handoff_text(root,'task1')=={'noteError':'missing'}
    own.write_text('review notes')
    assert handoff_text(root,'task1')=={'noteText':'review notes'}
    assert handoff_text(root,'../task1')=={'noteError':'unsafe'}
    for raw in [b'1'*24577,b'\xff',b'\0']:
        own.write_bytes(raw)
        assert handoff_text(root,'task1')=={'noteError':'unsafe'}
    own.unlink()
    own.symlink_to(sibling)
    assert handoff_text(root,'task1')=={'noteError':'unsafe'}
    own.unlink()
    os.link(sibling,own)
    assert handoff_text(root,'task1')=={'noteError':'unsafe'}
`)
})

test('each worker gets its own explicit skill, AGENTS and reminder target',()=>{
 const rules=new Set()
 for(let i=1;i<=32;i++){
  const slot='task'+i,r=workerRules(slot)
  for(const s of [r.agents,r.skill]){
   assert.ok(s.includes('HANDOFF-'+slot+'.md'))
   assert.doesNotMatch(s,/78~80|\{\{SLOT\}\}/)
  }
  rules.add(r.rulesHash)
 }
 assert.equal(rules.size,32)
})
test('real CLI receives both worker instructions and writes missing handoff on one Stop reminder',async()=>{
 const w=planFor(1).w
 w.tasks[0].slot='task1'
 const t=compile(w)[0]
 const source=name=>fs.readFileSync(new URL(name,import.meta.url),'utf8').replaceAll('\r\n','\n')
 const data={...location('a'.repeat(64),t.slot),...workerRules(t.slot),...t,project:w.project,provider:'free',probe:source('probe.py').split('def main():')[0].replace('from session_metrics import usage','').replace('from provider_error import classify_stderr, terminal_error, read_retry, valid_failure, select_failure, retry_after',''),prepare:source('prepare.py'),budget:source('budget.py'),contentSafety:source('content_safety.py'),providerError:source('provider_error.py'),runner:source('slot.sh')}
 const result=await dockerShell('python3 -I -B -c '+quote(source('verify-worker.py')),JSON.stringify(data),{timeout:65000,pids:512})
 const row=JSON.parse(result.stdout)
 assert.equal(row.rulesHash,data.rulesHash)
 const note=captureNote('a'.repeat(64),t,{gitVerified:true,commit:'1'.repeat(40),...row})
 assert.equal(note.source,'worker')
 assert.ok(note.body.includes('## 5.'))
})

test('eight groups of four all enter the executor before any group is released',async()=>{
 const plan=planFor(32)
 plan.scope.layout={size:4,groups:8,slots:32,requested:8}
 plan.id=digest(plan.w,plan.head,plan.scope)
 const fixture=harness(plan)
 const pending=work(plan.id,fixture.io)
 try{
   await fixture.waitForExecutions(32,12000)
   const perGroup=Array(8).fill(0)
   for(const entry of fixture.executions)perGroup[Math.floor(Number(entry.slot.slice(4))/4)]++
   assert.deepEqual(perGroup,Array(8).fill(4))
   assert.equal(new Set(fixture.executions.map(e=>e.slot)).size,32)
 }finally{fixture.releaseExecutions()}
 const out=await pending
 assert.equal(out.peaks.executing,32)
 assert.equal(out.status,'finished')
 const saved=JSON.parse(fs.readFileSync(join(fixture.dir,'slot00.final'))).metrics
 assert.equal(saved.sealed,true)
 assert.ok(saved.sealedAt>0&&!saved.released)
 assert.equal(fs.readdirSync(fixture.root).filter(n=>n.startsWith('seat-')).length,0)
 for(const file of fs.readdirSync(fixture.dir))fs.unlinkSync(join(fixture.dir,file))
 fs.rmdirSync(fixture.dir)
 fs.unlinkSync(join(fixture.root,'limits.json'))
 fs.rmdirSync(fixture.root)
})

test('independent stream events persist across batches, release is scoped and stale-safe',()=>{
 const p=planFor(1),{root}=harness(p),scope=p.scope
 const record=(id,n,at)=>recordFailure(root,scope,id,'task'+n,'DECODE',at)
 const other='e'.repeat(64)
 record(p.id,1,0)
 record(p.id,2,1000)
 assert.equal(record(p.id,2,1001).paused,false)
 assert.equal(record(other,1,60001).paused,false)
 const active=record(other,2,61000)
 assert.equal(active.count,3)
 assert.throws(()=>requireTransport(root,scope),{code:'TRANSPORT_HOLD'})
 for(const diff of [{account:'developer'},{provider:'ws'}])requireTransport(root,{...scope,...diff})
 const more=record(other,3,62000)
 assert.throws(()=>acknowledge(root,scope,active.revision))
 assert.equal(acknowledge(root,scope,more.revision).paused,false)
 assert.equal(record(other,3,62001).paused,false)
 fs.writeFileSync(join(root,'transport-policy.json'),JSON.stringify({threshold:2,windowSeconds:10}))
 assert.equal(record(other,4,62002).paused,false)
 assert.equal(record(other,5,62003).paused,true)
})
test('secret findings keep a finished slot in review and skip archive',async()=>{
 const p=planFor(1)
 const f=harness(p)
 const base=f.io.measure
 f.io.measure=async(...args)=>({...await base(...args),secretFindings:['provider_token'],patchSha256:'f'.repeat(64)})
 f.releaseExecutions()
 const out=await work(p.id,f.io)
 assert.equal(out.status,'needs_review')
 const m=JSON.parse(fs.readFileSync(join(f.dir,'slot00.final'))).metrics
 assert.equal(m.gitAudit,'review')
 assert(m.flags.includes('secret_found'))
 assert.equal(m.error.code,'CONTENT_REVIEW')
 assert.equal(m.archived,undefined)
 assert.equal(m.sealed,true)
})
test('concurrent worker processes count each batch and slot only once',async()=>{
 const p=planFor(1),{root}=harness(p)
 const script="import {recordFailure} from "+JSON.stringify(new URL('./transport.mjs',import.meta.url).href)+
   ";recordFailure(process.argv[1],{account:'original',provider:'free'},process.argv[2],'task1','SEND')"
 await Promise.all(Array.from({length:8},(_,i)=>promisify(execFile)(process.execPath,
   ['--input-type=module','-e',script,root,String(i%4).repeat(64)])))
 const state=transportState(root,p.scope)
 assert.equal(state.paused,true)
 assert.equal(state.count,4)
})
test('new provider hold between preparation and launch freezes untouched work',async()=>{
 const p=planFor(2)
 const fixture=harness(p)
 const prep=fixture.io.prepare
 fixture.io.prepare=async(...args)=>{
   for(let n=0;n<3;n++)recordFailure(fixture.root,p.scope,'e'.repeat(64),'task'+n,'SEND')
   return prep(...args)
 }
 const out=await work(p.id,fixture.io)
 assert.equal(out.pause.reason,'transport_hold')
 assert.equal(out.started.executing,0)
 assert.equal(fixture.executions.length,0)
})
test('stream failures preserve dirty and committed slots and allow siblings already running to finish',async()=>{
 const p=planFor(4)
 Object.assign(p.scope,{native:true,channel:'pirten'})
 p.id=digest(p.w,p.head,p.scope)
 const f=harness(p,{removeVerified:async()=>{}})
 const start=f.io.execute,measure=f.io.measure
 f.io.execute=async loc=>({...await start(loc),exit:loc.slot==='slot03'?0:1})
 f.io.measure=async(...args)=>{
   const n=Number(args[3].slot.slice(-2))
   return {...await measure(...args),pirtenModelMatched:true,highEffort:true,peakInput:12345,
    uncommitted:n===0,dirtyCount:n===0?1:0,commitCount:n===0?0:1,streamFailure:['SEND','DECODE','DISCONNECTED'][n]}
 }
 const running=work(p.id,f.io)
 await f.waitForExecutions(4)
 f.releaseExecutions()
 const out=await running
 assert.equal(out.status,'needs_review')
 assert.equal(transportState(f.root,p.scope).paused,true)
 for(let n=0;n<4;n++){
   const cp=JSON.parse(fs.readFileSync(join(f.dir,'slot0'+n+'.checkpoint.json')))
   assert.equal(cp.archived,n===3)
   assert.equal(cp.retained,true)
   assert.equal(cp.replayAllowed,false)
   assert.equal(cp.commitCount,n===0?0:1)
   assert.equal(cp.dirtyCount,n===0?1:0)
 }
})
test('a pending review without an HTTP status wins over transport diagnostics',async()=>{
 const p=planFor(1),f=harness(p,{execute:async()=>({exit:1})})
 const measure=f.io.measure
 const providerFailure={code:'REVIEW_REQUIRED',status:null,source:'stderr',retryable:false}
 f.io.measure=async(...args)=>({...await measure(...args),providerFailure,streamFailure:'DECODE'})
 await work(p.id,f.io)
 const {metrics}=JSON.parse(fs.readFileSync(join(f.dir,'slot00.final')))
 assert.deepEqual(metrics.providerFailure,providerFailure)
 assert.equal(metrics.error.code,'provider_denied')
 assert.equal(metrics.error.retryable,false)
 assert.equal(metrics.archived,undefined)
})
test('provider and hard stop take precedence over matching stream text',async()=>{
 for(const [status,expected] of [[401,'auth_failed'],[429,'rate_limited'],[524,'upstream_error'],[null,'BUDGET_STOP']]){
   const p=planFor(1),f=harness(p,{execute:async()=>({exit:1})})
   const measure=f.io.measure
   f.io.measure=async(...args)=>({...await measure(...args),providerDenied:status,
     governor:status?'normal':'stop',streamFailure:'DECODE'})
   await work(p.id,f.io)
   const m=JSON.parse(fs.readFileSync(join(f.dir,'slot00.final'))).metrics
   assert.equal(m.error.code,expected)
   assert.equal(m.error.retryable,false)
   assert.equal(m.archived,undefined)
   assert.equal(transportState(f.root,p.scope).paused,false)
 }
})
test('incident replay only counts sealed Git passes as verified',()=>{
 const rows=Array.from({length:16},(_,i)=>({sealed:true,archived:i>=12,exit:i<11?1:0,
   gitAudit:i>=12?'verified':'review',streamFailure:i<6?'DECODE':i<10?'DISCONNECTED':undefined,
   error:i<10?{code:'STREAM_INTERRUPTED'}:i<12?{code:'AUDIT_REVIEW'}:null}))
 assert.deepEqual(classifySlots(rows),{stream:10,review:2,verified:4,running:0,other:0,DECODE:6,SEND:0,DISCONNECTED:4})
 assert.equal(classifySlots([{executorRunning:true},{notStarted:true}]).running,1)
})
