import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {compile,digest,work} from './core.mjs'
import {execute,waitForExit} from './isolation.mjs'

const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms))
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
  assert.equal((await execute(loc,'x','original','free',io)).error,'isolation_check_failed')
  io.inspect=async()=>loc.cid
  io.launch=async()=>{throw Error('injected')}
  assert.equal((await execute(loc,'x','original','free',io)).error,'launch_failed')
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

function dockerShell(script,input,{timeout=30000}={}){
  const run=promisify(execFile)
  const child=run('docker.exe',[
    'run','--rm','-i','--network','none','--user','0:0','--cap-drop','ALL',
    '--security-opt','no-new-privileges','--pids-limit','64',
    '--entrypoint','sh','sha256:c661e45652267576b373c3af91daa5a28dfec5fd7c9d3b503e50c42383b15717','-ec',script
  ],{windowsHide:true,timeout,maxBuffer:100000})
  child.child.stdin.on('error',()=>{})
  child.child.stdin.end(input)
  return child
}
const quote=value=>`'${value.replaceAll("'",`'\\''`)}'`
const shellFile=(path,lines)=>`printf '%s\\n' ${lines.map(quote).join(' ')} >${quote(path)}`
function slotFixture(kind){
  const lines=['#!/bin/sh']
  if(kind==='success')lines.push('mkdir -p "$CODEX_HOME/sessions"')
  lines.push(kind==='failure'?'exit 7':'exit 0')
  return [
    'set -eu',
    'cat >/tmp/slot-under-test',
    'sh -n /tmp/slot-under-test',
    'home=/root/offline-home',
    'work=/workspace-wt/p0123456789abcde/check',
    'tmp=/tmp/wt-p0123456789abcde-check',
    'mkdir -p "$work" "$tmp/scratch" "$home" /mockbin',
    'git init -q "$work"',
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
    'elif [ "$rc" -eq 7 ]; then',
    '  test "$(cat "$tmp/exit.code")" -eq 7',
    'else',
    '  test "$rc" -eq 0',
    '  test "$(cat "$tmp/exit.code")" -eq 0',
    '  test -d "$home/sessions"',
    'fi'
  ].join('\n')
}

for(const kind of ['preflight','mismatch','success','failure'])test(`slot.sh ${kind} always records its true exit code`,async()=>{
  // prepare.py normalizes newlines before handing this script to the container.
  const script=fs.readFileSync(new URL('./slot.sh',import.meta.url),'utf8').replaceAll('\r\n','\n')
  await dockerShell(slotFixture(kind),script)
}, {timeout:45000})
