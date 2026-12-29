import assert from 'node:assert/strict'
import {test} from 'node:test'
import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {once} from 'node:events'
import fs from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createCodexWeb} from './codex-web.mjs'

function fixture(t){
 const home=fs.mkdtempSync(join(tmpdir(),'pirten-terminal-'))
 t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
 const base=join(home,'.pirten-codex'),state=join(base,'web')
 const cli=(...args)=>{
   const res=spawnSync(process.execPath,[join(import.meta.dirname,'terminal.mjs'),...args],{
     cwd:home,encoding:'utf8',timeout:8000,env:{...process.env,HOME:home,USERPROFILE:home}})
   assert.equal(res.error,undefined)
   return res
 }
 const run=(...args)=>{
   const res=cli(...args)
   assert.equal(res.status,0,res.stderr)
   return res.stdout
 }
 const account='p'+'1'.repeat(32),other='p'+'2'.repeat(32)
 function seed(){
   fs.mkdirSync(state,{recursive:true,mode:0o700})
   const accounts=[account,other].map((id,i)=>({id,name:i?'备用':'开发',provider:'ws',limit:4,confirmed:4}))
   fs.writeFileSync(join(state,'limits.json'),JSON.stringify({account,accounts,rev:1}))
 }
 return {home,state,base,cli,run,seed,account,other}
}

test('terminal defaults to a single read on a pipe and rejects unconfirmed changes',t=>{
 const {cli,run,seed,home,state}=fixture(t)
 assert.match(run(),/未选择/)
 assert.match(run('help'),/--confirm/)
 assert.notEqual(cli('pause','--confirm').status,0)
 seed()
 const before=fs.readFileSync(join(state,'limits.json'))
 for(const args of [['switch','2'],['limit','8'],['pause'],['limit','3','--confirm'],['switch','0','--confirm'],['batch','-1']]){
   assert.notEqual(cli(...args).status,0)
 }
 const path=join(home,'假 文件.sh')
 fs.writeFileSync(path,'echo private_marker > invalid\nBASE_URL="https://unsupported.invalid"')
 const result=cli('import',path,'新账号','4','--confirm')
 assert.notEqual(result.status,0)
 assert(!result.stderr.includes(home)&&!result.stderr.includes('private_marker'))
 assert(!fs.existsSync(join(home,'invalid')))
 assert.deepEqual(fs.readFileSync(join(state,'limits.json')),before)
})

test('terminal and loopback Web share revisions, account settings and operator pause',async t=>{
 const {state,seed,run,account,other}=fixture(t)
 seed()
 const server=createCodexWeb({state,port:0})
 await once(server,'listening')
 t.after(()=>{server.closeAllConnections();server.close()})
 const origin='http://127.0.0.1:'+server.address().port
 const headers={'X-Pirten-View':'1','Content-Type':'application/json',origin}
 const view=async()=>await (await fetch(origin+'/batches',{headers})).json()
 const post=(path,params)=>fetch(origin+path,{method:'POST',headers,body:JSON.stringify(params)})
 const initial=await view()
 assert.match(run('accounts'),/备用/)
 run('limit','8','--confirm')
 assert.equal((await view()).limit,8)
 assert.equal((await post('/limit',{account,rev:initial.rev,limit:2})).status,409)
 run('pause','--confirm')
 const paused=await view()
 assert(paused.operatorUntil>Date.now())
 assert.equal((await post('/operator-pause',{account,rev:paused.rev,until:paused.operatorUntil,paused:false})).status,200)
 assert.match(run('show'),/未暂停/)
 run('switch','2','--confirm')
 assert.equal((await view()).account,other)
 assert.equal((await post('/limit',{account:other,rev:(await view()).rev,limit:2})).status,200)
 assert.match(run('show'),/并发配置：2/)
})

test('terminal separates historical counters, failed telemetry, tasks and verified handoff text',t=>{
 const {seed,base,account,cli,run}=fixture(t)
 seed()
 const id='run-'+'b'.repeat(32),dir=join(base,'a'.repeat(64),id)
 fs.mkdirSync(dir,{recursive:true})
 const note='正文\n\u001b[31m已核对\u001b[0m'
 const sha=createHash('sha256').update(note).digest('hex')
 const tasks=Array.from({length:8},(_,i)=>({state:i===6?'blocked':'review',task:'任务书 '+(i+1),acceptance:'验证',files:['test.py'],
   ...(i===6?{error:'TELEMETRY_UNAVAILABLE',short:true,calls:3,peak:9424,budget:{stage:'normal',usageHealthy:true,calls:3,peak:9424}}:
     {handoffExists:true,calls:20,note:sha,patch:'a'.repeat(64)})}))
 fs.writeFileSync(join(dir,'status.json'),JSON.stringify({webAccount:account,mode:'docker',smoke:false,base:'c'.repeat(40),
   batch:id,parallel:8,effort:'ultra',model:'gpt-6.3-astra',tasks}))
 fs.writeFileSync(join(dir,'task1.md'),note)
 const text=run('batch','1')
 assert.match(text,/任务 7：受阻[\s\S]*调用 3 次[\s\S]*用量异常[\s\S]*TELEMETRY_UNAVAILABLE/)
 assert(!text.includes('任务书')&&!text.includes(account))
 assert.match(run('history'),/调用 20 次/)
 assert.match(run('repos'),/批次数 1/)
 assert.match(run('task','1','8'),/任务书 8/)
 const body=run('handoff','1','1')
 assert.match(body,/正文\n已核对/)
 assert(!body.includes('\u001b')&&!fs.existsSync(join(dir,'read.json')))
 fs.writeFileSync(join(dir,'task1.md'),'changed')
 assert.notEqual(cli('handoff','1','1').status,0)
 assert.notEqual(cli('handoff','1','7').status,0)
})

test('only the explicit sessions command lists private IDs, independently of expiry',async t=>{
 const {base,seed,state,run,cli}=fixture(t)
 seed()
 const sessionId='00000000-1111-2222-3333-444444444444'
 const path=join(base,'recent-sessions.json')
 const entry={sessionId,batch:'run-'+'a'.repeat(32),repo:'b'.repeat(64),slot:'task7',at:1,mode:'docker'}
 fs.writeFileSync(path,JSON.stringify([entry]))
 assert.ok(run('sessions').includes('task7  '+sessionId))
 assert.ok(!run('show').includes(sessionId))
 const server=createCodexWeb({state,port:0})
 await once(server,'listening')
 t.after(()=>{server.closeAllConnections();server.close()})
 for(const route of ['/sessions','/health','/batches']){
   const response=await fetch('http://127.0.0.1:'+server.address().port+route,{headers:{'X-Pirten-View':'1'}})
   if(route==='/sessions')assert.equal(response.status,404)
   assert.ok(!(await response.text()).includes(sessionId))
 }
 fs.writeFileSync(path,JSON.stringify([{...entry,extra:'private_marker'}]))
 const failed=cli('sessions')
 assert.notEqual(failed.status,0)
 assert.ok(!(failed.stderr+failed.stdout).includes('private_marker'))
})

test('terminal permanent import and deletion share Web storage and revision checks',async t=>{
 if(process.platform!=='linux')return
 const {home,state,cli,run}=fixture(t)
 const script=join(home,'fixture.sh')
 fs.writeFileSync(script,'BASE_URL="https://free.pirten.com/v1"\nAPI_KEY="fixture_key_12"')
 assert.notEqual(cli('import',script,'永久账号','4','permanent').status,0)
 assert.match(run('import',script,'永久账号','4','permanent','--confirm'),/永久导入完成/)
 let doc=JSON.parse(fs.readFileSync(join(state,'limits.json')))
 const imported=doc.accounts.at(-1),index=doc.accounts.length
 assert.equal(imported.storage,'permanent');assert.equal(imported.expiresAt,0)
 assert.ok(fs.existsSync(join(state,imported.id+'.vault')))
 assert.ok(!fs.readFileSync(join(state,imported.id+'.vault'),'utf8').includes('fixture_key_12'))
 assert.match(run('accounts'),/永久保存/)
 assert.notEqual(cli('delete',String(index)).status,0)
 assert.match(run('delete',String(index),'--confirm'),/已删除/)
 assert.ok(!fs.existsSync(join(state,imported.id+'.vault')))
 doc=JSON.parse(fs.readFileSync(join(state,'limits.json')))
 assert.ok(!doc.accounts.some(a=>a.id===imported.id))
 assert.notEqual(cli('delete','1','--confirm').status,0)
})

test('Web permanent account import and deletion require the local origin and preserve historical batches',async t=>{
 if(process.platform!=='linux')return
 const {state,base,seed,other}=fixture(t)
 seed()
 const server=createCodexWeb({state,port:0})
 await once(server,'listening')
 t.after(()=>{server.closeAllConnections();server.close()})
 const origin='http://127.0.0.1:'+server.address().port
 const headers={'X-Pirten-View':'1','Content-Type':'application/json',origin}
 const post=(path,input,h=headers)=>fetch(origin+path,{method:'POST',headers:h,body:JSON.stringify(input)})
 const request={script:'BASE_URL="https://free.pirten.com/v1"\nAPI_KEY="fixture_key_12"',name:'Web永久',limit:4,rev:1,storage:'permanent'}
 assert.equal((await post('/account-import',request,{...headers,origin:'http://example.invalid'})).status,403)
 let response=await post('/account-import',request)
 assert.equal(response.status,200)
 const imported=await response.json()
 assert.equal(imported.storage,'permanent')
 const historical=join(base,'a'.repeat(64),'run-'+'b'.repeat(32))
 fs.mkdirSync(historical,{recursive:true});fs.writeFileSync(join(historical,'evidence.txt'),'historical receipt')
 fs.writeFileSync(join(historical,'status.json'),JSON.stringify({batch:'run-'+'b'.repeat(32),webAccount:imported.id,
  mode:'docker',smoke:false,base:'c'.repeat(40),parallel:1,pendingReview:true,
  tasks:[{state:'review',task:'历史任务',files:['old.txt'],calls:20}]}))
 response=await post('/account-delete',{id:imported.id,rev:1,confirm:true})
 assert.equal(response.status,409)
 response=await post('/account-delete',{id:imported.id,rev:2,confirm:true})
 assert.equal(response.status,200)
 assert.ok(!fs.existsSync(join(state,imported.id+'.vault')))
 assert.equal(fs.readFileSync(join(historical,'evidence.txt'),'utf8'),'historical receipt')
 assert.equal((await post('/account-delete',{id:'original',rev:3,confirm:true})).status,409)
 assert.equal((await post('/account-persist',{id:other,rev:3,confirm:false})).status,409)
})
