import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createHash} from 'node:crypto'
import {bindingStats} from './bindings.mjs'
import {bindAgents,contextOf} from './native.mjs'
import {capacity,preflight,reviews} from './mediation.mjs'
import {authorize,intentWarnings,planTasks} from './coordinator.mjs'
import {stageDecision} from './intent.mjs'
const hash=s=>createHash('sha256').update(s).digest('hex')
function agent(id,origin='user'){
 const entries=new Set()
 const a={session:{id,header:{origin},snapshotEvents:()=>[]},entries,status:'running'}
 a.ctx={tools:{
   restrict:rule=>{a.rule=rule;return ()=>delete a.rule},
   register:tool=>{assert.ok(!entries.has(tool.name));entries.add(tool.name);return ()=>entries.delete(tool.name)}
 }}
 return a
}
test('existing, empty, late attached, concurrent and reopened workspaces use only isolated tools',t=>{
 const root=fs.mkdtempSync(join(tmpdir(),'binding-'))
 t.after(()=>fs.rmSync(root,{recursive:true}))
 const w={id:'first',sessionIds:['old']},items=[w],old=agent('old')
 const folder=join(root,hash(w.id))
 fs.mkdirSync(folder)
 const preserved=join(folder,'baseline.json')
 fs.writeFileSync(preserved,'preserved')
 let guard,tick,section,closed=false
 const handlers={},cleanup=[]
 const ctx={workspaceRegistry:{list:()=>items},agents:{list:()=>[old]},
   agentPresets:{presetForSession:s=>s.id==='special'?'pirten-review':'standard'},
   on:(name,fn)=>handlers[name]=fn,tools:{guard:g=>guard=g},systemPrompt:{section:s=>section=s},
   effect:fn=>cleanup.push(fn())}
 bindAgents(ctx,'rules',root,{setInterval:f=>{tick=f;return 1},clearInterval:()=>closed=true})
 assert.equal(old.entries.size,13)
 assert.equal(bindingStats(root).bound,1)
 const other={id:'second',sessionIds:[]}
 items.push(other);tick()
 assert.deepEqual(bindingStats(root),{bound:2,total:2,sessions:1,failed:0})
 const a=agent('new')
 handlers['agent/created']({agent:a})
 assert.deepEqual(a.rule,{deny:['subagent','subagent_fork','list_agents','send_message','wait_agent','interrupt_agent']})
 assert.ok(a.entries.has('pirten_plan')&&a.entries.has('pirten_review'))
 assert.throws(()=>contextOf(ctx,{agent:a}),/WORKSPACE_NOT_ATTACHED/)
 other.sessionIds.push('new')
 handlers['agent/inbox/claimed']({agent:a})
 assert.match(section.text({agent:a}),/rules/)
 assert.equal(contextOf(ctx,{agent:a}).workspace,hash('second'))
 const added=Array.from({length:32},(_,i)=>agent('open'+i))
 w.sessionIds.push(...added.map(a=>a.session.id))
 for(const agent of added){
   handlers['agent/status']({agent,status:'running'})
   handlers['agent/inbox/claimed']({agent})
   assert.equal(agent.entries.size,13)
 }
 assert.equal(new Set(added.map(agent=>contextOf(ctx,{agent}).session)).size,32)
 const f=join(folder,'binding.json'),stamp=fs.statSync(f).mtimeMs
 tick()
 assert.equal(fs.statSync(f).mtimeMs,stamp)
 assert.equal(bindingStats(root).sessions,34)
 assert.equal(fs.readFileSync(preserved,'utf8'),'preserved')
 const child=agent('child','subagent')
 handlers['agent/created']({agent:child})
 assert.equal(child.entries.size,0)
 assert.ok(guard({agent:child,name:'pirten_review'}))
 for(const target of [old,a,agent('special'),child]){
   for(const name of a.rule.deny)assert.ok(guard({agent:target,name}))
 }
 for(const target of [old,a,agent('special')])for(const name of ['pwsh','web_fetch','read_file','cua_run_code','custom_tool','write_file','jobs','ask_user'])assert.equal(guard({agent:target,name}),undefined)
 for(const release of cleanup.reverse())release()
 assert.ok(closed)
 assert.equal(a.entries.size,0)
 tick()
})
test('preflight only then two parallel reviews in the same conversation',()=>{
 const request='我希望检查一下 MAA 当前后端使用Rust重写的方法。先拉取源码，确认推理后端的情况，按实际代码拆成能并行的复核任务并做派发预检。只到预检为止，暂时先不派发、不改文件。简短说明依据和分工。'
 const follow='派遣两个并发检查全局交叉复核确认技术实现路径'
 const session=hash('existing'),r={session,project:'zone-'+session.slice(0,28)}
 const topics=['核对推理后端与 Rust 边界','复核跨平台构建及推理回退路径']
 assert.equal(stageDecision('sync',{request,turn:1},r),'SYNC')
 assert.doesNotThrow(()=>authorize('review',request,1,r,2))
 assert.ok(intentWarnings('review',request,1,r,2).some(w=>w.code==='STATUS_ONLY'))
 const plan=preflight(r,{topics},request,32,planTasks)
 assert.equal(plan.count,2)
 assert.equal(plan.dispatched,false)
 assert.equal(plan.channel,'pirten')
 assert.equal(capacity(follow),2)
 assert.equal(capacity('并发开到十六'),16)
 assert.equal(capacity('三十二路复核'),32)
 authorize('review',follow,2,r,2)
 assert.throws(()=>authorize('review',follow,2,r,3))
 assert.doesNotThrow(()=>authorize('develop',follow,2,r,2))
 assert.ok(intentWarnings('develop',follow,2,r,2).some(w=>w.code==='REVIEW_ONLY'))
 assert.equal(planTasks(r.project,reviews(session,follow,topics)).tasks.length,2)
})

import {checkedTasks} from './native.mjs'
test('reuse only successful same-turn development previews and still validate capacity',()=>{
 const tasks=Array.from({length:32},(_,i)=>({task:'实现隔离模块并验证行为 '+i,files:['trial/m'+i+'.rs'],acceptance:'执行离线测试并覆盖空输入和越界'}))
 const result={ok:true,status:'preview',dispatched:false,mode:'develop',withinBudget:true,count:32}
 const call={type:'tool/call',data:{name:'pirten_plan',callId:'one',arguments:JSON.stringify({tasks})}}
 const receipt=data=>({type:'tool/result',data:{message:{toolCallId:'one',content:[{text:JSON.stringify(data)}]}}})
 const read=(...events)=>checkedTasks({snapshotEvents:()=>events})
 assert.deepEqual(read(call,receipt(result)),tasks)
 for(const mutation of [{ok:false},{withinBudget:false},{count:31},{mode:'review'},{dispatched:true}])
    assert.throws(()=>read(call,receipt({...result,...mutation})),/PLAN_REQUIRED/)
 for(const event of [{type:'turn/start'},{type:'user/message'},call])
    assert.throws(()=>read(call,receipt(result),event),/PLAN_REQUIRED/)
 authorize('develop','执行32并发重写任务测试',3,{},32)
 assert.throws(()=>authorize('develop','执行16并发重写任务测试',3,{},32))
})

import {untouchedRust} from './unstarted.mjs'
test('recovery excludes any work that might already have run',()=>{
 const result={slot:'task15',exit:125}
 const m={phase:'prepare_failed',error:{stage:'prepare',code:'TOOLCHAIN_INSTALL_TIMEOUT'}}
 assert.equal(untouchedRust(result,m,false),true)
 assert.equal(untouchedRust({slot:'task16',exit:null},{phase:'frozen',notStarted:true},false),true)
 assert.equal(untouchedRust(result,m,true),false)
 for(const bad of [{error:{stage:'execution',code:'TOOLCHAIN_INSTALL_TIMEOUT'}},{calls:1},{sessions:1},{commit:'a'},{providerDenied:429},{archived:true},{phase:'unknown'}])
    assert.ok(!untouchedRust(result,{...m,...bad},false))
})

import {snapshotView} from './mediation.mjs'
test('prefer the published session tree and reject stale or unrelated receipts',()=>{
 const base='1'.repeat(40),head='2'.repeat(40),id='3'.repeat(64)
 const r={id,head:base,published:true,next:{head,source:'/audit/'+id+'/mix-'+'4'.repeat(24)}}
 assert.equal(snapshotView({...r,published:false}).revision,base.slice(0,12))
 assert.equal(snapshotView(r).revision,head.slice(0,12))
 assert.equal(snapshotView({...r,next:{head,source:'/audit/'+id+'/combined'}}).snapshot,'merged')
 for(const bad of [{recycled:true},{diverged:true},{id:'4'.repeat(64)},{next:null},{next:{head,source:r.next.source+'/..'}}])
   assert.throws(()=>snapshotView({...r,...bad}),{code:'MERGE_IDENTITY'})
})
