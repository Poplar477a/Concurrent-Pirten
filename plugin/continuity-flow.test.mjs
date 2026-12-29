import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {registerHooks,syncBuiltinESMExports} from 'node:module'

const hash=s=>createHash('sha256').update(s).digest('hex')
const initial='0'.repeat(40)
const workspace=hash('workspace')
const request='准许修改，分批继续推进重写项目，每批4项'
const item=n=>({task:'完成独立图像变换函数的重写并验证行为 '+n,files:['src/m'+n+'.py'],acceptance:'运行单元测试，验证边界与正常结果'})
test('coordinator routes immutable successors, survives a cap change and does not replay a registered job',async t=>{
 const home=fs.mkdtempSync(join(os.tmpdir(),'dsh-batches-'))
 const root=join(home,'.dsh','state','pirten'),dir=join(root,'native',workspace)
 fs.mkdirSync(dir,{recursive:true})
 const save=(file,obj)=>fs.writeFileSync(file,JSON.stringify(obj))
 const read=file=>JSON.parse(fs.readFileSync(file))
 const original=os.homedir
 os.homedir=()=>home
 syncBuiltinESMExports()
 const plans=new Map(),started=[],accepted=new Set()
 const merged=id=>({source:'/audit/'+id+'/combined',head:hash('merge'+id).slice(0,40)})
 let genericFailure=null
 let short=true,changes=[],blocked=false,interrupted=null,bad=false,regression=true
 const cid='c'.repeat(64),checks=[]
 let container,report,staleParent=false
 globalThis.testIO={
   acceptance:{
     inspect:()=> 'vault-id',
     create:(name,owner,network,rust)=>{
       assert.equal(network,'none')
       assert.equal(rust,false)
       container={name,owner}
       checks.push('create')
       return cid
     },
     pipe:(from,to)=>{
       assert.deepEqual(from.slice(-4),['archive','--format=tar',merged(started.at(-1)).head,'--'])
       assert.deepEqual(to.slice(0,6),['exec','-i',cid,'tar','-C','/workspace'])
       checks.push('copy')
     },
     docker:(...args)=>{
       const tip=merged(started.at(-1))
       if(args[1]==='vault-id'){
         assert.equal(args[5],tip.source)
         if(args[6]==='rev-parse')return tip.head+'\n'+(staleParent?'f'.repeat(40):initial)
         if(args[6]==='status')return ''
         assert.deepEqual(args.slice(6),['ls-tree','-rlz',tip.head])
         return '100644 blob '+initial+'    42\ttests/demo.test.mjs\0'
       }
       if(args[0]==='update')assert.deepEqual(args.slice(1),['--memory','1g','--memory-swap','1g','--cpus','2',cid])
       else if(args[0]==='exec'&&args[1]==='--user'){
         assert.deepEqual(args.slice(2,10),['65534:65534','-w','/workspace',cid,'python3','-I','-B','-c'])
         assert.equal(args.at(-2),'node-test')
         assert.match(args.at(-1),/^[a-f0-9]{64}$/)
         checks.push('run')
         if(typeof report==='string')return JSON.stringify({reason:report,exit:null})
         const [passed,failed,skipped]=report
         return JSON.stringify({passed,failed,skipped,exit:Number(failed>0)})
       }else if(args[0]==='exec')assert.equal(args[2],'chmod')
       else{
         assert.equal(args.at(-1),cid)
         checks.push(args[0])
         if(args[0]==='inspect')return [cid,'/'+container.name,container.owner,0,'exited'].join('|')
       }
     }
   },
   savePlan:(id,plan)=>plans.set(id,structuredClone(plan)),
   loadPlan:id=>structuredClone(plans.get(id)),
   registered:id=>started.includes(id),
   start:(w,head,id)=>{
     if(blocked)throw Object.assign(Error('test cooldown'),{status:429})
     assert(!started.includes(id))
     assert.equal(head,read(join(dir,'baseline.json')).head)
     started.push(id)
   },
   rustAcceptance:async(_r,files)=>({ok:regression,files:32,passed:493,integration:{passed:493},head:_r.next.head.slice(0,12)}),
   status:id=>{
     const tasks=plans.get(id).w.tasks
     const slots=Object.fromEntries(tasks.map(({slot})=>[slot,{archived:true,commit:hash(id+slot).slice(0,40),sealed:true,gitAudit:'verified',lengthState:'ready',rulesVerified:true,
       completion:{source:'worker',state:accepted.has(id)?'complete':'pending'}}]))
     if(id===genericFailure){
       const failSlot=tasks.length===1?'task1':'task2'
       for(const m of Object.values(slots))Object.assign(m,{gitVerified:true,pirtenModelMatched:true,highEffort:true,sessions:1,
         outside:0,dirtyCount:0,uncommitted:false,calls:27})
       Object.assign(slots[failSlot],{archived:false,commit:plans.get(id).head,commitCount:0,changed:0,gitAudit:'review',
         completion:{state:'unknown'},flags:['audit_review','no_committed_diff'],error:{stage:'audit',code:'AUDIT_REVIEW'}})
       return {slots,status:'needs_review',pause:{slot:failSlot,reason:'audit_review'},results:tasks.map(({slot})=>({slot,exit:slot===failSlot?1:0}))}
     }
     if(id===interrupted){
       for(const m of Object.values(slots))Object.assign(m,{gitVerified:true,pirtenModelMatched:true,highEffort:true,sessions:1,
         outside:0,dirtyCount:0,uncommitted:false,calls:27})
       Object.assign(slots.task7,{archived:false,commit:plans.get(id).head,commitCount:0,changed:0,gitAudit:'review',
         calls:short?9:25,completion:{state:'unknown'},lengthState:short?'short':'ready',flags:['stream_interrupted'],streamFailure:'DISCONNECTED',
         uncommitted:bad,error:{stage:'transport',code:'STREAM_INTERRUPTED'}})
       return {slots,status:'needs_review',pause:{slot:'task7',reason:'audit_review'},results:tasks.map(({slot})=>({slot,exit:slot==='task7'?1:0}))}
     }
     return {slots,status:'finished',results:tasks.map(({slot})=>({slot,exit:0}))}
   },
   inspect:()=>null,
   docker:(...args)=>{assert.equal(args.at(-6),'open');return JSON.stringify({head:args.at(-1)})},
   input:args=>JSON.stringify(merged(args.at(-1)==='--partial'?args.at(-4):args.at(-3))),
   compareChain:()=>changes
 }
 // Limit doubles to the execution transports. The ledger, plan digest, intent,
 // ownership checks, preflight, publication and routing all run as shipped.
 const hook=registerHooks({load(url,ctx,load){
   if(url.endsWith('/toolchain.mjs'))return {shortCircuit:true,format:'module',source:'export const prepareToolchain=async()=>({kit:"fixture"})'}
   if(url.endsWith('/acceptance.mjs')){
     const source=fs.readFileSync(new URL(url),'utf8').replace(
       "import {inspect,vault,docker,pipe,create,location} from './isolation.mjs'",
       "import {location,vault} from './isolation.mjs'\nconst {inspect,docker,pipe,create}=globalThis.testIO.acceptance")
     return {shortCircuit:true,format:'module',source}
   }
   if(!url.endsWith('/coordinator.mjs'))return load(url,ctx)
   const source=fs.readFileSync(new URL(url),'utf8')
    .replace("import {rustAcceptance} from './rust-acceptance.mjs'","const {rustAcceptance}=globalThis.testIO")
    .replace('publicationChain,compareChain,touches','publicationChain,touches')
    .replace('digest,start,status,bindAccount,registered','digest,bindAccount')
    .replace('savePlan,loadPlan,inspect,docker,vault,input','vault')
   return {shortCircuit:true,format:'module',source:source+'\nconst {compareChain,start,status,registered,savePlan,loadPlan,inspect,docker,input}=globalThis.testIO\n'}
 }})
 t.after(()=>{
   hook.deregister()
   os.homedir=original
   syncBuiltinESMExports()
   delete globalThis.testIO
   for(const file of fs.readdirSync(dir))fs.unlinkSync(join(dir,file))
   if(interrupted&&fs.existsSync(join(root,interrupted)))fs.rmdirSync(join(root,interrupted))
   fs.unlinkSync(join(root,'limits.json'))
   for(const folder of [dir,join(root,'native'),root,join(home,'.dsh','state'),join(home,'.dsh'),home])fs.rmdirSync(folder)
 })
 const {dispatch,externalRecovery}=await import('./coordinator.mjs')
 function limit(n){save(join(root,'limits.json'),{limit:n,confirmed:32,rev:1})}
 limit(32)
 const base=join(dir,'baseline.json')
 save(base,{source:'/workspace/existing',head:initial})
 function sessionFor(label,source={}){
   const session=hash(label)
   save(join(dir,session+'.json'),{workspace,session,maa:true,project:'zone-'+session.slice(0,28),head:read(base).head,blank:false,...source})
   return (action,args={},extra={})=>dispatch({action,session,workspace,turn:10,request,fromSource:true,args,...extra})
 }
 const main=sessionFor('primary')
 const jobs=Array.from({length:32},(_,i)=>item(i))
 const preview=await main('plan',{tasks:jobs,batchSize:4})
 assert.equal(preview.withinBudget,true,JSON.stringify(preview.error))
 assert.equal(preview.progress.remaining,28)
 assert.equal(started.length,0)
 const mismatch=await main('develop',{tasks:jobs,batchSize:8},{fromPlan:true})
 assert.equal(mismatch.error.code,'PLAN_REQUIRED')
 assert.equal(started.length,0)
 const a=await main('develop',{tasks:jobs,batchSize:4},{fromPlan:true})
 assert.equal(a.status,'queued',JSON.stringify(a.error))
 assert.equal(a.jobs,4)
 const advance=()=>main('develop',{nextBatch:true})
 assert.equal((await advance()).error.code,'ASSESSMENT_REQUIRED')
 assert.equal((await main('status')).progress.action,'hold')
 const retest=(args={},extra={})=>main('result',{verify:'node-test',...args},extra)
 assert.equal((await retest()).error.code,'NOT_PUBLISHED')
 assert.equal((await retest({},{request:''})).error.code,'NO_AUTHORITY')
 assert.equal((await retest({},{maintenance:hash('elsewhere')})).error.code,'NO_AUTHORITY')
 assert.equal((await retest({assessments:[]})).error.code,'INVALID_RUNNER')
 assert.equal((await retest({verify:'npm test'})).error.code,'INVALID_RUNNER')
 let count=4
 while(count<32){
   const prior=started.at(-1)
   accepted.add(prior)
   const status=await main('status')
   assert.equal(status.progress.action,'nextBatch',JSON.stringify(status.error))
   assert.equal(status.progress.merged,count)
   assert.equal((await main('status',{}, {turn:11,request:'监控'})).progress.action,'nextBatch')
   if(count===4){
     const record=join(dir,hash('primary')+'.json')
     const before=read(record)
     staleParent=true
     assert.equal((await retest()).error.code,'TREE_CHANGED')
     staleParent=false
     assert.deepEqual(checks,[])
     for(report of [[2,0,0],[1,1,0],[1,0,1],'NO_TESTS','TIMEOUT',[1,-1,0]]){
       const result=await retest()
       if(report[1]===-1)assert.equal(result.error.code,'INVALID_RESULT')
       else{
         assert.equal(result.ok,true,JSON.stringify(result.error))
         assert.equal(result.projectTests.ok,report[0]===2)
         assert.equal(result.projectTests.revision,merged(prior).head)
         assert.equal(result.dispatched,false)
         if(typeof report==='string')assert.equal(result.projectTests.reason,report)
       }
       assert.deepEqual(checks.splice(0),['create','copy','run','stop','inspect','rm'])
       const queried=await main('status')
       assert.deepEqual(queried.projectTests,result.projectTests)
       assert.deepEqual(queried.counts,status.counts)
       assert.deepEqual(queried.completion,status.completion)
       assert.deepEqual(queried.length,status.length)
       assert.deepEqual(checks,[])
       assert.deepEqual(read(record),before)
       assert.deepEqual(read(base),merged(prior))
     }
     blocked=true
     assert.equal((await advance()).error.status,429)
     blocked=false
     assert.equal((await main('status')).progress.merged,4)
     assert.equal((await main('develop',{nextBatch:true},{turn:12,request:'继续',lastCancellation:11})).error.code,'CANCELLED')
   }
   limit(count===4?2:32)
   const result=await advance()
   assert.equal(result.status,'queued',JSON.stringify(result.error))
   assert.equal(plans.get(started.at(-1)).head,merged(prior).head)
   assert.equal(result.jobs,Math.min(32-count,count===4?2:4))
   count+=result.jobs
 }
 accepted.add(started.at(-1))
 assert.equal((await main('status')).progress.action,'done')
 assert.equal((await advance()).error.code,'NO_REMAINING')
 assert.equal(new Set(started.map(id=>plans.get(id).w.project)).size,started.length)
 assert.deepEqual(started.flatMap(id=>plans.get(id).w.tasks.map(t=>t.owned_files[0])),jobs.map(t=>t.files[0]))

 const run=sessionFor('incremental')
 async function submit(client,jobs){
   const p=await client('plan',{tasks:jobs})
   assert.equal(p.withinBudget,true,JSON.stringify(p.error))
   const d=await client('develop',{tasks:jobs},{fromPlan:true})
   assert.equal(d.status,'queued',JSON.stringify(d.error))
   accepted.add(started.at(-1))
   const s=await client('status')
   assert(s.published)
   return s
 }
 await submit(run,[item(33)])
 await submit(run,[item(34)])
 assert.equal((await run('plan',{tasks:[item(33)]})).error.code,'TASK_DUPLICATE')
 const held=await run('plan',{tasks:[item(35)]})
 assert(held.ok)
 await submit(sessionFor('other'),[item(36)])
 changes=item(36).files
 const unaffected=await run('develop',{tasks:[item(35)]},{fromPlan:true})
 assert.equal(unaffected.baselineAdvanced,true,JSON.stringify(unaffected.error))
 accepted.add(started.at(-1))
 assert((await run('status')).published)
 const stale=await run('plan',{tasks:[item(37)]})
 assert(stale.ok)
 await submit(sessionFor('other2'),[item(37)])
 changes=item(37).files
 const before=started.length
 assert.equal((await run('develop',{tasks:[item(37)]},{fromPlan:true})).error.code,'BASE_REPLAN')
 assert.equal(started.length,before)
 await submit(run,[item(37)])
 // A genuinely changed target and a new explicit user turn permit the same task again.
 await submit(sessionFor('other3'),[item(37)])
 const nextTurn={turn:11}
 assert.equal((await run('develop',{tasks:[item(37)]},nextTurn)).error.code,'BASE_REPLAN')
 const again=await run('plan',{tasks:[item(37)]},nextTurn)
 assert.equal(again.baselineAdvanced,true)
 const updated=await run('develop',{tasks:[item(37)]},{...nextTurn,fromPlan:true})
 assert.equal(updated.status,'queued',JSON.stringify(updated.error))
 accepted.add(started.at(-1))
 await run('status',{},nextTurn)
 assert.equal((await run('plan',{tasks:[item(37)]},nextTurn)).error.code,'TASK_DUPLICATE')
 // One preflight and one submission start eight independent groups.
 const full=sessionFor('grouped')
 const user={request:'准许修改，继续推进重写项目，每组4项同时启动8组'}
 const autonomous=sessionFor('autonomous')
 const auto={request:'准许修改，继续推进重写项目'}
 const twelve={tasks:jobs.slice(0,12)}
 const pre=await autonomous('plan',twelve,auto)
 assert.equal(pre.parallelCeiling,32)
 assert.equal(pre.layout,undefined)
 const chosen=await autonomous('develop',{...twelve,parallel:6},{...auto,fromPlan:true})
 assert.equal(chosen.jobs,12,JSON.stringify(chosen.error))
 assert.equal(chosen.parallel,6)
 assert.equal(plans.get(started.at(-1)).w.parallel,6)
 accepted.add(started.at(-1))
 await autonomous('status',{},auto)
 const grouped=await full('plan',{tasks:jobs,group:{size:4,groups:8}},user)
 assert.equal(grouped.layout.groups,8,JSON.stringify(grouped.error))
 const beforeGroups=started.length
 const all=await full('develop',{tasks:jobs,group:{size:4,groups:8}},{...user,fromPlan:true})
 assert.equal(all.jobs,32,JSON.stringify(all.error))
 assert.equal(started.length,beforeGroups+1)
 assert.equal(plans.get(started.at(-1)).w.parallel,32)
 assert.equal(plans.get(started.at(-1)).scope.layout.size,4)
 accepted.add(started.at(-1))
 assert.equal((await full('status',{},user)).progress.action,'done')
 // Change the live scheduling preference after 12 tasks without resubmission.
 const mid=sessionFor('mid')
 for(let i=0;i<12;i+=4)await submit(mid,jobs.slice(i,i+4))
 const change={turn:11,lastCancellation:0,request:'我期望的是一次性以4个一组并发8组'}
 const remainder={tasks:jobs.slice(12),group:{size:4,groups:8}}
 const selected=await mid('plan',remainder,change)
 assert.equal(selected.progress?.previous,12,JSON.stringify(selected.error))
 assert.equal(selected.progress.layout.groups,5)
 const final=await mid('develop',remainder,{...change,fromPlan:true})
 assert.equal(final.jobs,20,JSON.stringify(final.error))
 assert.equal(final.progress.remaining,0)
 assert.equal(plans.get(started.at(-1)).w.parallel,20)
 const rust=jobs.slice(0,20).map((t,n)=>({...t,files:['src/Rust/inference_trial/m'+n+'.rs']}))
 const repair=sessionFor('interrupted')
 const repairRequest={turn:11,request:'继续推进项目'}
 const recover=(mode,extra={})=>repair('recover',{mode},{...repairRequest,...extra})
 const first=await repair('develop',{tasks:rust},auto)
 assert.equal(first.jobs,20,JSON.stringify(first.error))
 interrupted=started.at(-1)
 const oldHead=read(base).head,priorCount=started.length
 assert.equal((await recover('resume')).error.code,'RECOVERY_BLOCKED')
 accepted.add(interrupted)
 fs.mkdirSync(join(root,interrupted))
 const shortErr=(await recover('resume')).error
 assert.equal(shortErr.code,'ORIGINAL_SESSION_REQUIRED')
 assert.match(shortErr.message,/禁止派生新会话/)
 assert.match(shortErr.next,/emergency\.mjs inspect/)
 assert.match(shortErr.next,/emergency\.mjs run/)
 assert.match(shortErr.next,/紧急修复/)
 const shortView=await externalRecovery(interrupted)
 assert.equal(shortView.blocked,'ORIGINAL_SESSION_REQUIRED')
 assert.match(shortView.next,/紧急修复/)
 assert.equal(shortView.receipt,undefined)
 assert.equal(started.length,priorCount)
 short=false
 const view=await recover('inspect',{request:'检查'})
 assert.deepEqual(view.recovery?.items,[7],JSON.stringify(view.error))
 assert.equal(view.recovery.accepted,19)
 for(const change of [{turn:10},{request:''},{lastCancellation:10}])
   assert.equal((await recover('resume',change)).ok,false)
 bad=true
 assert.equal((await recover('resume')).error.code,'RECOVERY_BLOCKED')
 assert.equal((await repair('plan',{tasks:[rust[6]]},repairRequest)).error.code,'RECOVERY_BLOCKED')
 bad=false
 assert.equal((await repair('plan',{tasks:[rust[4]]},repairRequest)).error.code,'RECOVERY_SCOPE')
 assert.equal((await repair('plan',{tasks:[rust[6]]},repairRequest)).recovery.accepted,19)
 regression=false
 assert.equal((await repair('develop',{tasks:[rust[6]]},{...repairRequest,fromPlan:true})).error.code,'RECOVERY_TEST_FAILED')
 assert.equal(read(base).head,oldHead)
 regression=true
 const only={request:'只合并已验收部分，不调用模型'}
 const mergeGuidance=await recover('inspect',only)
 assert.equal(mergeGuidance.dispatched,false)
 assert.equal(started.length,priorCount)
 const mergedResult=await recover('merge',only)
 assert.equal(mergedResult.recovery.merged,19,JSON.stringify(mergedResult.error))
 assert.equal(read(base).head,merged(interrupted).head)
 assert.equal(started.length,priorCount)
 const inspection=await externalRecovery(interrupted.slice(0,10))
 assert.equal(inspection.dispatched,false)
 assert.deepEqual(inspection.itemsToResume,['task7'],JSON.stringify(inspection.error))
 const consent={confirm:true,receipt:inspection.receipt,validUntil:inspection.validUntil}
 assert.equal((await externalRecovery(interrupted,{...consent,receipt:'invalid'})).error.code,'STALE_RECOVERY')
 assert.equal((await externalRecovery(interrupted,{...consent,confirm:'true'})).error.code,'STALE_RECOVERY')
 assert.equal((await externalRecovery(interrupted,{...consent,validUntil:0})).error.code,'STALE_RECOVERY')
 assert.equal(started.length,priorCount)
 const recovered=await externalRecovery(interrupted,consent)
 assert.equal(recovered.jobs,1,JSON.stringify(recovered.error))
 const child=started.at(-1),priorPlan=plans.get(interrupted)
 assert.equal((await externalRecovery(interrupted,consent)).error.code,'ALREADY_ASSIGNED')
 const sealed=await externalRecovery(interrupted)
 assert.equal(sealed.successor,child.slice(0,12))
 assert.equal(sealed.successorId,child)
 assert.equal(sealed.items.find(row=>row.slot==='task7').takenBy,'task1')
 assert.equal(sealed.receipt,undefined)
 assert.equal(started.length,priorCount+1)
 assert.equal(plans.get(child).head,merged(interrupted).head)
 assert.notEqual(plans.get(child).w.project,priorPlan.w.project)
 assert.deepEqual(plans.get(child).w.tasks[0].owned_files,rust[6].files)
 assert.equal(plans.get(child).w.tasks[0].task,priorPlan.w.tasks[6].task)
 assert.equal((await recover('resume')).ok,false)
 accepted.add(child)
 const published=await repair('status',{},repairRequest)
 assert.equal(published.published,true)
 assert.equal(published.progress.merged,20)
 assert.equal(published.verification.combined,493)
 assert.equal(started.length,priorCount+1)
 {
 const repeated=sessionFor('repeated')
 const instruction={turn:12,request:'继续推进项目'}
 const a={tasks:[item(70)]},b={tasks:[{...item(71),files:['api/message.rs']}]}
 assert.equal((await repeated('develop',a,instruction)).jobs,1)
 accepted.add(started.at(-1))
 await repeated('status',{},instruction)
 assert.equal((await repeated('plan',b,instruction)).error.code,'SERIES_SCOPE')
 const another={...instruction,turn:13}
 assert.equal((await repeated('plan',a,another)).error.code,'TASK_DUPLICATE')
 const preview=await repeated('plan',b,another)
 assert.ok(preview.ok,JSON.stringify(preview.error))
 const resumed=await repeated('develop',b,{...another,fromPlan:true})
 assert.equal(resumed.jobs,1,JSON.stringify(resumed.error))
 }
 const urls=['https://github.com/Poplar477a/document-intelligence-platform','https://github.com/IPADS-SAI/Mobiinfer-Android']
 const comparison=sessionFor('independent-review',{maa:false,urls})
 const compare={topics:['查明离线索引导出格式和依赖','确认手机端模型加载和内存要求']}
 const directive={request:'我希望把'+urls.join('和')+'相结合形成在手机上运行的离线知识库，先进行分析怎么结合，派遣并发研究两个仓库'}
 const declined=await comparison('plan',compare,{request:'只预检，不派发'})
 assert.equal(declined.dispatched,false)
 const beforeReview=started.length
 assert.equal((await comparison('review',compare,{request:''})).error.code,'NO_AUTHORITY')
 assert.equal(started.length,beforeReview)
 const actual=await comparison('review',compare,directive)
 assert.equal(actual.jobs,2,JSON.stringify(actual))
 for(const job of plans.get(started.at(-1)).w.tasks){
   assert.ok(job.task.includes('PIRTEN-SOURCES.json'))
   assert.ok(!job.task.includes('我希望把'))
 }
 assert.equal(started.length,beforeReview+1)
 const series=sessionFor('dependencies')
 const writers=[item(90),{...item(91),files:item(90).files},item(92)]
 const planned=await series('plan',{tasks:writers})
 assert.deepEqual(planned.progress?.currentItems,[1,3],JSON.stringify(planned.error))
 assert.equal((await series('develop',{tasks:writers},{fromPlan:true})).jobs,2)
 const batch=started.at(-1)
 accepted.add(batch)
 assert.equal((await series('status')).progress.action,'nextBatch')
 const childStep=await series('develop',{nextBatch:true})
 assert.equal(childStep.jobs,1,JSON.stringify(childStep.error))
 assert.equal(plans.get(started.at(-1)).head,merged(batch).head)
 accepted.add(started.at(-1))
 assert.equal((await series('status')).progress.action,'done')



 const generic=sessionFor('generic',{maa:false})
 assert.equal((await generic('develop',{tasks:[item(101),item(102)]})).jobs,2)
 genericFailure=started.at(-1)
 accepted.add(genericFailure)
 const probe=await generic('recover',{mode:'inspect'},{turn:11,request:'Review the interrupted run'})
 assert.deepEqual(probe.recovery.items,[2])
 const recoveredGeneric=await generic('recover',{mode:'resume'},{turn:11,request:'Resolve the pending work'})
 assert.equal(recoveredGeneric.jobs,1,JSON.stringify(recoveredGeneric.error))
 const registeredGeneric=read(join(dir,hash('generic')+'.json'))
 assert.equal(registeredGeneric.partial.tests.kind,'git-audit')
 assert.equal(registeredGeneric.partial.tests.ran,false)
 genericFailure=started.at(-1)
 assert.equal(plans.get(genericFailure).head,registeredGeneric.next.head)
 const childPath=join(root,genericFailure)
 fs.mkdirSync(childPath)
 const outcome=join(childPath,'outcome.json')
 save(outcome,{status:'needs_review',pause:{slot:'task1',reason:'audit_review'},results:[{slot:'task1',exit:1}],started:{executing:1,prepared:1}})
 try{
   const again=await generic('recover',{mode:'resume'},{turn:12,request:'Fix it'})
   assert.equal(again.jobs,1,JSON.stringify(again.error))
   assert.deepEqual(plans.get(started.at(-1)).w.tasks[0].owned_files,item(102).files)
   assert.equal((await generic('recover',{mode:'resume'},{turn:12})).ok,false)
 }finally{
   fs.unlinkSync(outcome)
   fs.rmdirSync(childPath)
 }
})
