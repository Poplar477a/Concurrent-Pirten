import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {createHash} from 'node:crypto'
import {tmpdir} from 'node:os'
import {basename,join} from 'node:path'
import {codexDashboard} from './codex-state.mjs'

const account='p'+'a'.repeat(32),other='p'+'b'.repeat(32)
const id=n=>'run-'+n.toString(16).padStart(32,'0')
const write=(file,value)=>fs.writeFileSync(file,JSON.stringify(value))
const digest=text=>createHash('sha256').update(text).digest('hex')

function fixture(t){
 const root=fs.mkdtempSync(join(tmpdir(),'codex-dashboard-'))
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
 function add(n,{repo=1,latest=false,...fields}={}){
   const workspace=join(root,repo.toString(16).padStart(64,'0'))
   const dir=join(workspace,id(n)),file=join(dir,'status.json'),time=1700000000+n
   fs.mkdirSync(dir,{recursive:true})
   const report={batch:id(n),webAccount:account,mode:'docker',smoke:false,base:'c'.repeat(40),
     startedAt:time*1000,parallel:1,tasks:[{state:'review',calls:n,peak:20}],pendingReview:true,...fields}
   write(file,report)
   fs.utimesSync(file,time,time)
   if(latest)write(join(workspace,'latest.json'),id(n))
   return {workspace,dir,file,report}
 }
 return {root,add,view:codexDashboard(root)}
}

test('lists, slot text and verified handoffs stay scoped to one account and batch',t=>{
 const {add,view}=fixture(t)
 const note='示例交接\n第二行\n'
 const {workspace,dir}=add(1,{latest:true,currentItems:[4,7],tasks:[
   {state:'review',task:'示例任务',files:['example.txt'],acceptance:'示例验收',calls:12,peak:100,
     handoffExists:true,note:digest(note),budget:{calls:12,peak:100,usageHealthy:true,stage:'normal'}},
   {state:'review',task:'x'.repeat(60),files:[],acceptance:'示例',handoffExists:1,note:digest(note)}
 ]})
 write(join(workspace,'profile.json'),{mode:'docker',limit:3})
 fs.writeFileSync(join(dir,'task1.md'),note.replaceAll('\n','\r\n'))
 fs.writeFileSync(join(dir,'task2.md'),note)
 add(2,{repo:2,latest:true,webAccount:other})
 const before=fs.readdirSync(dir)
 const batches=view('/batches',account)
 assert.deepEqual(batches.batches.map(b=>b.id),[id(1)])
 assert.equal(batches.batches[0].state,'review')
 assert.equal(batches.incomplete,false)
 assert.deepEqual(view('/workspaces',account).projects,[{project:batches.batches[0].project,id:id(1),
   revision:'c'.repeat(12),count:1,repoLimit:3}])
 assert.deepEqual(view('/recent',account).recent,[{ref:id(1)+'/task1',at:batches.batches[0].updated,calls:12,peakInput:100}])
 const {rows,measured}=view('/batch/'+id(1),account)
 assert.equal(measured,batches.batches[0].updated)
 assert.equal(rows[0].usageHealthy,true)
 assert.deepEqual(rows.map(r=>[r.slot,r.item,r.handoffExists]),[['task1',4,true],['task2',7,false]])
 assert.equal(JSON.stringify({batches,rows}).includes('示例任务'),false)
 const instruction='/instruction/'+id(1)+'/',handoff='/handoff/'+id(1)+'/'
 assert.equal(view(instruction+'task1',account).text,'示例任务\n\n独占范围　example.txt\n\n验收　示例验收')
 assert.match(view(instruction+'task2',account).text,/长标识已隐藏/)
 assert.equal(view(handoff+'task1',account).text,note.trim())
 assert.equal(view(handoff+'task2',account),null)
 assert.deepEqual(fs.readdirSync(dir),before)
 for(const path of ['/batch/'+id(1),instruction+'task1',handoff+'task1'])assert.equal(view(path,other),null)
 for(const path of ['/batch/'+id(2),'/batch/'+id(1)+'/task1','/instruction/'+id(1),
   instruction+'task0',instruction+'task01',instruction+'task3',handoff+'task33',handoff+'../task1'])assert.equal(view(path,account),null)
 assert.deepEqual(view('/batches',[account]).batches,[])
 fs.writeFileSync(join(dir,'task1.md'),'已变更')
 assert.equal(view(handoff+'task1',account),null)
})

test('a live retry and a final provider failure are projected without raw worker data',t=>{
 const {add,view}=fixture(t)
 const retry={attempts:0,limit:5,state:'waiting',error:'RATE_LIMIT',status:429,nextRetryAt:1700000000000}
 const providerFailure={code:'UPSTREAM_CREDENTIAL_REJECTED',status:400,source:'task_complete',retryable:false}
 add(1,{latest:true,webPid:process.pid,tasks:[
   {state:'running',retry,budget:{retry,message:'REDACTED'}},
   {state:'blocked',error:providerFailure.code,providerFailure,workerError:'REDACTED',details:'REDACTED'},
   {state:'review',retry:{...retry,state:'recovered',attempts:1,nextRetryAt:0}},
   {state:'review',budget:{retry}}
 ]})
 const {rows}=view('/batch/'+id(1),account)
 assert.deepEqual(rows[0].retry,retry)
 assert.equal(rows[0].running,true)
 assert.deepEqual(rows[1].providerFailure,providerFailure)
 assert.equal(rows[1].error,providerFailure.code)
 assert.deepEqual(rows[2].retry,{...retry,state:'recovered',attempts:1,nextRetryAt:0})
 assert.equal(rows[3].retry,null)
 assert.equal(rows[3].providerFailure,null)
 assert.doesNotMatch(JSON.stringify(rows),/REDACTED/)
})

test('invalid nested metadata is discarded independently without hiding the batch',t=>{
 const {add,view}=fixture(t)
 const retry={attempts:5,limit:5,state:'exhausted',error:'HTTP_503',status:503,nextRetryAt:0}
 const providerFailure={code:'HTTP_503',status:503,source:'stderr',retryable:false}
 add(1,{tasks:[
   {state:'blocked',retry:{...retry,message:'REDACTED'},providerFailure,error:'REDACTED'},
   {state:'blocked',retry,providerFailure:{...providerFailure,details:'REDACTED'},error:['HTTP_503']},
   {state:'blocked',retry:{...retry,attempts:'5'},providerFailure:{...providerFailure,source:'REDACTED'}},
   {state:'blocked',retry:{...retry,error:'REDACTED'},providerFailure:{...providerFailure,code:'REDACTED'}},
   {state:'blocked',retry:{...retry,status:'503'},providerFailure:{...providerFailure,retryable:true}}
 ]})
 const {rows}=view('/batch/'+id(1),account)
 assert.deepEqual(rows.map(r=>r.retry),[null,retry,null,{...retry,error:'UNKNOWN'},null])
 assert.deepEqual(rows.map(r=>r.providerFailure),[providerFailure,null,null,null,null])
 assert.equal(rows[1].error,null)
 assert.doesNotMatch(JSON.stringify(rows),/REDACTED/)
})

test('only a live latest report counts and stale running or queued slots become unknown',t=>{
 const {add,view}=fixture(t)
 const tasks=[{state:'running'},{state:'queued'},{state:'blocked',calls:3}]
 add(1,{webPid:process.pid,tasks})
 const {workspace,report}=add(2,{latest:true,tasks})
 add(3,{repo:2,latest:true,webPid:0,tasks})
 let now=report.startedAt+119999
 t.mock.method(Date,'now',()=>now)
 const first=view('/batches',account)
 assert.deepEqual(first.batches.map(b=>[b.id,b.state]),[[id(2),'pending'],[id(3),'interrupted'],[id(1),'interrupted']])
 assert.deepEqual([first.running,first.queued,first.occupied],[1,1,1])
 now++
 const stale=view('/batches',account)
 assert.deepEqual([stale.running,stale.queued,stale.occupied],[0,0,0])
 assert.ok(stale.batches.every(b=>!b.active&&b.state==='interrupted'))
 assert.deepEqual(view('/batch/'+id(2),account).rows.map(r=>r.state),['unknown','unknown','blocked'])
 write(join(workspace,'latest.json'),id(1))
 assert.equal(view('/batches',account).batches[0].active,true)
})

test('128 is an inclusive account limit and an older active latest beats newer completed latest reports',t=>{
 const {add,view}=fixture(t)
 for(let i=1;i<=128;i++)add(i,{repo:i,latest:true})
 const exact=view('/batches',account)
 assert.equal(exact.batches.length,128)
 assert.equal(exact.incomplete,false)
 const live=add(0,{repo:0,latest:true,webPid:process.pid,tasks:[{state:'running'}]})
 const over=view('/batches',account)
 assert.equal(over.incomplete,true)
 assert.equal(over.running,1)
 assert.deepEqual(over.batches.map(b=>b.id),[id(0),...Array.from({length:127},(_,i)=>id(128-i))])
 const newest=add(129)
 assert.equal(view('/batches',account).batches[1].id,id(129))
 assert.equal(view('/batch/'+id(1),account),null)
 fs.rmSync(newest.dir,{recursive:true})
 fs.rmSync(live.workspace,{recursive:true})
 const restored=view('/batches',account)
 assert.equal(restored.batches.at(-1).id,id(1))
 assert.equal(restored.incomplete,false)
})

test('other accounts cannot consume the visible history or supply rows after an account switch',t=>{
 const {add,view}=fixture(t)
 add(1)
 for(let i=2;i<=131;i++)add(i,{webAccount:other,latest:i===131})
 assert.deepEqual(view('/batches',account).batches.map(b=>b.id),[id(1)])
 assert.deepEqual(view('/recent',account).recent.map(r=>r.ref),[id(1)+'/task1'])
 const foreign=view('/batches',other)
 assert.equal(foreign.batches.length,128)
 assert.equal(foreign.batches.at(-1).id,id(4))
 assert.equal(view('/batch/'+id(1),other),null)
 assert.equal(view('/batch/'+id(1),account).rows[0].calls,1)
})

test('bounded cold reads still find live reports and advance past foreign and damaged history',t=>{
 const {add,view}=fixture(t)
 const live=add(0,{repo:2,latest:true,webPid:process.pid,tasks:[{state:'queued'}]})
 add(1)
 for(let i=2;i<=512;i++)add(i,{webAccount:other})
 const invalid=add(513,{tasks:[]}),broken=add(514)
 fs.writeFileSync(broken.file,'{')
 let opens=0
 const open=fs.openSync
 t.mock.method(fs,'openSync',(path,...args)=>{
   if(path!==live.file&&basename(path)==='status.json')opens++
   return open(path,...args)
 })
 const first=view('/batches',account)
 assert.equal(first.incomplete,true)
 assert.equal(first.queued,1)
 assert.ok(opens>0&&opens<=512)
 const next=view('/batches',account)
 assert.equal(next.incomplete,true)
 assert.deepEqual(next.batches.map(b=>b.id),[id(0),id(1)])
 assert.equal(opens,514)
 view('/recent',account)
 assert.equal(opens,514)
 write(broken.file,broken.report)
 write(invalid.file,{...invalid.report,tasks:[{state:'held'}]})
 const repaired=view('/batches',account)
 assert.deepEqual(repaired.batches.map(b=>b.id),[id(0),id(514),id(513),id(1)])
 assert.equal(opens,516)
})

test('32 MiB of damaged history exhausts one scan without permanently hiding older reports',t=>{
 const {add,view}=fixture(t)
 add(1)
 // Extend with zeroes to make invalid JSON at the exact per-file size limit.
 for(let i=2;i<=17;i++)fs.truncateSync(add(i).file,2*1024*1024)
 const first=view('/batches',account)
 assert.equal(first.incomplete,true)
 assert.deepEqual(first.batches,[])
 assert.deepEqual(view('/batches',account).batches.map(b=>b.id),[id(1)])
})

test('directory loss, unreadable status and malformed reports leave intact workspaces available',t=>{
 const {root,add,view}=fixture(t)
 const gone=add(1,{repo:1}),denied=add(2,{repo:2})
 fs.writeFileSync(add(3,{repo:3}).file,'{')
 add(4,{repo:3,batch:id(5)})
 add(5,{repo:3,mode:'local'})
 add(6,{repo:3,smoke:true})
 add(7,{repo:4,latest:true})
 const list=fs.readdirSync,stat=fs.lstatSync
 t.mock.method(fs,'readdirSync',(path,...args)=>{
   if(path===gone.workspace)fs.rmSync(path,{recursive:true,force:true})
   return list(path,...args)
 })
 t.mock.method(fs,'lstatSync',(path,...args)=>{
   if(path===denied.file||path===join(root,'rate-limit.json'))throw Object.assign(Error(),{code:'EACCES'})
   return stat(path,...args)
 })
 const result=view('/batches',account)
 assert.equal(result.incomplete,true)
 assert.equal(result.quotaPaused,true)
 assert.deepEqual(result.batches.map(b=>b.id),[id(7)])
 assert.deepEqual(view('/workspaces',account).projects.map(p=>p.id),[id(7)])
 assert.equal(view('/batch/'+id(4),account),null)
 fs.rmSync(root,{recursive:true})
 assert.deepEqual(view('/batches',account).batches,[])
})

test('directories, hard links and oversized files are rejected before open, including auxiliary files',t=>{
 const {root,add,view}=fixture(t)
 const {dir,workspace}=add(1,{tasks:[{state:'review',handoffExists:true,note:digest('示例')}]})
 const note=join(dir,'task1.md'),linked=add(2).file,large=add(3).file
 fs.writeFileSync(note,'示例')
 fs.linkSync(note,join(dir,'duplicate'))
 fs.linkSync(linked,join(dir,'duplicate-status'))
 fs.truncateSync(large,2097153)
 const folder=add(4).file,transport=join(root,'transport.json'),latest=join(workspace,'latest.json')
 fs.unlinkSync(folder)
 for(const path of [folder,transport,latest])fs.mkdirSync(path)
 const rejected=[note,linked,large,folder,transport,latest],opened=[]
 const open=fs.openSync
 t.mock.method(fs,'openSync',(path,...args)=>{
   if(rejected.includes(path))opened.push(basename(path))
   return open(path,...args)
 })
 const result=view('/batches',account)
 assert.deepEqual(result.batches.map(b=>b.id),[id(1)])
 assert.deepEqual(result.transport,{paused:true,unavailable:true})
 assert.equal(result.incomplete,true)
 assert.equal(view('/handoff/'+id(1)+'/task1',account),null)
 assert.deepEqual(opened,[])
})

test('symlinks cannot substitute valid status or handoff files',t=>{
 const {add,view}=fixture(t)
 const {dir}=add(1,{tasks:[{state:'review',handoffExists:true,note:digest('示例')}]})
 const {file}=add(2)
 fs.renameSync(file,file+'.copy')
 fs.writeFileSync(join(dir,'copy'),'示例')
 try{
   fs.symlinkSync(file+'.copy',file,'file')
   fs.symlinkSync(join(dir,'copy'),join(dir,'task1.md'),'file')
 }catch(e){
   if(process.platform==='win32'&&e.code==='EPERM')return t.skip('Windows symlink privilege unavailable')
   throw e
 }
 assert.deepEqual(view('/batches',account).batches.map(b=>b.id),[id(1)])
 assert.equal(view('/handoff/'+id(1)+'/task1',account),null)
})

test('a file swapped between lstat and open is skipped and the replacement is read on refresh',t=>{
 const {add,view}=fixture(t)
 const {file,report}=add(1)
 write(file+'.next',{...report,tasks:[{state:'review',calls:9,peak:20}]})
 let swap=true
 const open=fs.openSync
 t.mock.method(fs,'openSync',(path,...args)=>{
   if(path===file&&swap){
     swap=false
     fs.renameSync(file+'.next',file)
   }
   return open(path,...args)
 })
 const changed=view('/batches',account)
 assert.equal(changed.incomplete,true)
 assert.deepEqual(changed.batches,[])
 assert.equal(view('/batch/'+id(1),account).rows[0].calls,9)
})

test('slot retention shows the audit marker and deadline only',t=>{
 const {add,view}=fixture(t)
 const sealedAt=Date.now()
 add(3,{tasks:[{state:'blocked',sessionRecorded:true,sealedAt,sessionId:'private_marker'}]})
 const row=view('/batch/'+id(3),account).rows[0]
 assert.equal(row.sessionRecorded,true)
 assert.equal(row.expiresAt,sealedAt+21600000)
 assert.ok(!JSON.stringify(row).includes('private_marker'))
})
