import {test} from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import {createHash} from 'node:crypto'
import {once} from 'node:events'
import {mkdtempSync,rmSync,mkdirSync,writeFileSync,readFileSync,symlinkSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createDashboard} from './dashboard.mjs'
import {createCodexWeb} from './codex-web.mjs'
import {writeSidecar} from './sidecar.mjs'

async function start(options={}){
 const state=mkdtempSync(join(tmpdir(),'pirten-dashboard-'))
 mkdirSync(join(state,'native'),{recursive:true})
 if(!options.codexAccounts)writeFileSync(join(state,'limits.json'),JSON.stringify({account:'original',rev:1,limit:2,confirmed:2,
  accounts:[{id:'original',name:'原账户',provider:'free',limit:2,confirmed:2},{id:'developer',name:'开发者计划',provider:'ws',limit:2,confirmed:2}]}))
 const create=options.codexAccounts?createCodexWeb:createDashboard
 const server=create({state,port:0,...options})
 if(!server.listening)await once(server,'listening')
 const port=server.address().port
 const close=async()=>{
  server.closeAllConnections?.()
  await new Promise(resolve=>server.close(()=>resolve()))
  rmSync(state,{recursive:true,force:true})
 }
 return {state,server,port,close}
}
function request(port,{method='GET',path='/',headers={},body}={}){
 return new Promise((resolve,reject)=>{
  const payload=body===undefined?null:(Buffer.isBuffer(body)?body:Buffer.from(body))
  const merged={host:`127.0.0.1:${port}`,...headers}
  if(payload&&merged['content-length']===undefined&&!merged['transfer-encoding'])merged['content-length']=String(payload.length)
  const req=http.request({host:'127.0.0.1',port,method,path,headers:merged},res=>{
   const chunks=[]
   res.on('data',chunk=>chunks.push(chunk))
   res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks).toString('utf8')}))
  })
  req.on('error',reject)
  if(payload)req.write(payload)
  req.end()
 })
}
const guarded=(port,extra={})=>({origin:`http://127.0.0.1:${port}`,'x-pirten-view':'1','content-type':'application/json',...extra})

test('Codex test panel isolates DSH routes and returns only safe import codes',{skip:process.platform!=='linux'},async()=>{
 const app=await start({codexAccounts:true})
 try{
  const headers=guarded(app.port)
  const post=(path,input)=>request(app.port,{method:'POST',path,headers,body:JSON.stringify(input)})
  const read=async()=>JSON.parse((await request(app.port,{path:'/batches',headers})).body)
  const initial=await read()
  assert.equal(initial.codexAccounts,true)
  assert.deepEqual(initial.accounts.map(a=>a.id),['original'])
  assert.equal(initial.rev,0)
  assert.equal((await post('/emergency',{action:'list'})).status,403)
  assert.deepEqual(JSON.parse((await request(app.port,{path:'/recent',headers})).body).recent,[])
  assert.deepEqual(JSON.parse((await request(app.port,{path:'/workspaces',headers})).body).projects,[])
  assert.equal((await request(app.port,{path:'/emergency-view',headers})).status,404)
  assert.equal((await post('/limit',{account:'original',limit:8,confirmQuota:8,rev:0})).status,409)
  assert.equal((await post('/operator-pause',{account:'original',paused:true,rev:0})).status,409)
  const script='BASE_URL="https://unsupported.invalid"\nAPI_KEY="fake_marker_123456"\n"x-openai-actor-authorization" = "dummy"'
  for(const [input,code] of [[{script},'UNSUPPORTED_ENDPOINT'],[{script:'bad'},'INVALID_SCRIPT'],[{script,name:'a!'},'INVALID_FIELDS']]){
   const reply=await post('/account-import',{rev:0,name:'test',limit:1,...input})
   assert.equal(reply.status,400)
   assert.deepEqual(JSON.parse(reply.body),{ok:false,code})
  }
  assert.deepEqual(await read(),initial)
 }finally{await app.close()}
})

test('dashboard serves static assets with strict headers and protects JSON routes',async()=>{
 const app=await start()
 try{
  const page=await request(app.port,{path:'/'})
  assert.equal(page.status,200)
  assert.match(page.headers['content-security-policy'],/default-src 'none'/)
  assert.equal(page.headers['x-content-type-options'],'nosniff')
  assert.match(page.body,/调用监控/)
  const script=await request(app.port,{path:'/view.js'})
  assert.equal(script.status,200)
  assert.match(script.body,/loadEmergency/)
  assert.equal((await request(app.port,{path:'/',headers:{host:'evil.example:80'}})).status,403)
  assert.equal((await request(app.port,{path:'/batches',headers:{origin:'http://evil.example'}})).status,403)
  assert.equal((await request(app.port,{path:'/batches'})).status,403)
  const batches=await request(app.port,{path:'/batches',headers:{'x-pirten-view':'1'}})
  assert.equal(batches.status,200)
  const body=JSON.parse(batches.body)
  assert.equal(body.version,'2.9.8')
  assert.equal(body.developerLimit,32)
  assert.equal(body.policy??body.account,'original')
  assert.equal((await request(app.port,{path:'/not-found',headers:{'x-pirten-view':'1'}})).status,404)
 }finally{await app.close()}
})

test('POST endpoints enforce Origin, view header, content type and byte limits',async()=>{
 const app=await start()
 try{
  const path='/operator-pause'
  assert.equal((await request(app.port,{method:'POST',path,headers:{'content-type':'application/json'},body:'{}'})).status,403)
  assert.equal((await request(app.port,{method:'POST',path,headers:guarded(app.port,{'x-pirten-view':''}),body:'{}'})).status,403)
  assert.equal((await request(app.port,{method:'POST',path,headers:guarded(app.port,{'content-type':'text/plain'}),body:'{}'})).status,403)
  const tooLong=JSON.stringify({x:'a'.repeat(300)})
  assert.equal((await request(app.port,{method:'POST',path,headers:guarded(app.port),body:tooLong})).status,413)
  const chunkedHeaders=guarded(app.port,{'transfer-encoding':'chunked'})
  assert.equal((await request(app.port,{method:'POST',path,headers:chunkedHeaders,body:tooLong})).status,413)
  const noOrigin=guarded(app.port);delete noOrigin.origin
  assert.equal((await request(app.port,{method:'POST',path,headers:noOrigin,body:'{}'})).status,403)
 }finally{await app.close()}
})

test('operator pause uses revision CAS and persists the marker',async()=>{
 const app=await start()
 try{
  const path='/operator-pause'
  const stale=await request(app.port,{method:'POST',path,headers:guarded(app.port),body:JSON.stringify({rev:9,account:'original',paused:true})})
  assert.equal(stale.status,409)
  const on=await request(app.port,{method:'POST',path,headers:guarded(app.port),body:JSON.stringify({rev:1,account:'original',paused:true})})
  assert.equal(on.status,200)
  const paused=JSON.parse(on.body)
  assert.equal(paused.ok,true)
  assert(paused.operatorUntil>Date.now())
  const off=await request(app.port,{method:'POST',path,headers:guarded(app.port),body:JSON.stringify({rev:1,account:'original',until:paused.operatorUntil,paused:false})})
  assert.equal(off.status,200)
  assert.equal(JSON.parse(off.body).operatorUntil,0)
  const batches=JSON.parse((await request(app.port,{path:'/batches',headers:{'x-pirten-view':'1'}})).body)
  assert.equal(batches.operatorUntil,0)
 }finally{await app.close()}
})

test('emergency endpoint validates payloads and external mode limits POST routes',async()=>{
 const app=await start()
 try{
  const headers=guarded(app.port)
  assert.equal((await request(app.port,{method:'POST',path:'/emergency',headers,body:JSON.stringify({action:'inspect',batch:'abcdef12'})})).status,400)
  const list=await request(app.port,{method:'POST',path:'/emergency',headers,body:JSON.stringify({action:'list'})})
  assert.equal(list.status,200)
  const payload=JSON.parse(list.body)
  assert.equal(payload.ok,true)
  assert.equal(payload.count,0)
  const get=await request(app.port,{path:'/emergency',headers:{'x-pirten-view':'1'}})
  assert.equal(get.status,200)
  assert.equal(JSON.parse(get.body).policy.account,'original')
 }finally{await app.close()}
 const external=await start({external:true})
 try{
  const headers=guarded(external.port)
  assert.equal((await request(external.port,{method:'POST',path:'/limit',headers,body:'{}'})).status,403)
  assert.equal((await request(external.port,{method:'POST',path:'/emergency',headers,body:JSON.stringify({action:'list'})})).status,200)
  assert.equal((await request(external.port,{path:'/batches',headers:{'x-pirten-view':'1'}})).status,200)
 }finally{await external.close()}
})

for(const external of [false,true])test('repair usage refreshes warm dashboard and issue list without rewriting seal, external='+external,async t=>{
 const {state,port,close}=await start({external})
 t.after(close)
 const batch='b'.repeat(64),slot='task7',head='a'.repeat(40),runId='1'.repeat(32)
 const dir=join(state,batch)
 mkdirSync(dir)
 const save=(name,value)=>writeFileSync(join(dir,name),JSON.stringify(value))
 save('plan.json',{key:'p'+batch.slice(0,15),head,account:'original',version:2,w:{project:'demo',tasks:[{slot}]}})
 save('outcome.json',{status:'needs_review'})
 const metrics={calls:6,peakInput:22000,lengthState:'short',commit:head,sealed:true,gitAudit:'review',flags:['below_18','audit_review']}
 save(slot+'.final',{result:{slot,exit:0},metrics})
 const original=readFileSync(join(dir,slot+'.final'))
 async function get(path){
   const res=await request(port,{path,headers:{'x-pirten-view':'1'}})
   assert.equal(res.status,200)
   return JSON.parse(res.body)
 }
 const row=async()=>(await get('/batch/'+batch)).rows[0]
 assert.equal((await row()).calls,6)
 assert((await get('/emergency')).items[0].issues.includes('below_18'))
 const run={runId,batch,slot,phase:'done',createdAt:Date.now(),finishedAt:Date.now(),exit:0,
   callsBefore:6,callsAfter:38,peakBefore:22000,peakAfter:42000,commitBefore:head,commitAfter:'c'.repeat(40),
   commitsAdded:1,outsideFiles:[],sessionPreserved:true,sessionRecorded:true,handoffUpdated:true}
 mkdirSync(join(state,'emergency'))
 writeFileSync(join(state,'emergency',runId+'.json'),JSON.stringify(run))
 // A terminal record alone must never promote unverified usage.
 assert.equal((await row()).calls,6)
 assert.equal((await get('/emergency')).runs[0].verified,false)
 assert(writeSidecar(state,batch,slot,run))
 const fixed=await row()
 assert.equal(fixed.sealedCalls,6)
 assert.equal(fixed.calls,38)
 assert.equal(fixed.peakInput,42000)
 assert.equal(fixed.lengthState,'ready')
 assert.equal(fixed.gitAudit,'review')
 assert.deepEqual(fixed.flags,['audit_review'])
 assert.equal(fixed.repair.verified,true)
 assert.equal(fixed.sessionRecorded,true)
 assert.equal(fixed.expiresAt,run.finishedAt+21600000)
 const inv=await get('/emergency-view')
 assert.equal(inv.items[0].calls,38)
 assert(!inv.items[0].issues.includes('below_18'))
 assert(inv.items[0].issues.includes('audit_review'))
 assert.equal(inv.runs[0].verified,true)
 assert.equal(inv.runs[0].commitAfter,undefined)
 assert.equal((await get('/emergency')).runs[0].commitAfter,run.commitAfter)
 assert.equal((await get('/batches')).batches[0].emergencyUpdates,1)
 // Replacement keeps the same number of receipts but changes the displayed total.
 assert(writeSidecar(state,batch,slot,{...run,runId:'2'.repeat(32),callsBefore:38,callsAfter:44}))
 assert.equal((await row()).calls,44)
 assert.deepEqual(readFileSync(join(dir,slot+'.final')),original)
})

test('live monitor accounts for all 32 reserved slots including older records',async t=>{
 const {state,port,close}=await start()
 t.after(close)
 const dir=join(state,'emergency')
 mkdirSync(dir)
 for(let i=0;i<34;i++){
   const runId=i.toString(16).padStart(32,'0')
   writeFileSync(join(dir,runId+'.json'),JSON.stringify({runId,phase:i<32?'reserved':'failed',createdAt:Date.now()+i,containerId:'placeholder'}))
 }
 const get=async path=>JSON.parse((await request(port,{path,headers:{'x-pirten-view':'1'}})).body)
 const info=await get('/batches')
 assert.equal(info.repairing,32)
 assert.equal(info.occupied,32)
 const compact=await get('/emergency-view')
 assert.equal(compact.runs.filter(r=>r.phase==='reserved').length,32)
 assert(compact.runs.every(r=>!Object.hasOwn(r,'containerId')))
})

test('events endpoint requires same-origin fetch metadata and streams retry header',async()=>{
 const app=await start()
 try{
  assert.equal((await request(app.port,{path:'/events'})).status,403)
  const result=await new Promise((resolve,reject)=>{
   const req=http.request({host:'127.0.0.1',port:app.port,path:'/events',headers:{host:`127.0.0.1:${app.port}`,'sec-fetch-site':'same-origin'}},res=>{
    let text=''
    res.setEncoding('utf8')
    res.on('data',chunk=>{
     text+=chunk
     if(text.includes('retry: 2500')){resolve({status:res.statusCode,headers:res.headers,text});req.destroy()}
    })
    res.on('error',()=>{})
   })
   req.on('error',error=>{if(error.code!=='ECONNRESET')reject(error)})
   req.end()
  })
  assert.equal(result.status,200)
  assert.match(result.headers['content-type'],/^text\/event-stream/)
  assert.match(result.text,/retry: 2500/)
 }finally{await app.close()}
})

async function waitFor(fn,timeout=3000){
 const deadline=Date.now()+timeout
 for(;;){
  const value=await fn()
  if(value)return value
  if(Date.now()>=deadline)return null
  await new Promise(resolve=>setTimeout(resolve,10))
 }
}
function openStream(port){
 return new Promise((resolve,reject)=>{
  const req=http.request({host:'127.0.0.1',port,path:'/events',headers:{host:`127.0.0.1:${port}`,'sec-fetch-site':'same-origin'}},res=>{
   const stream={req,res,status:res.statusCode,headers:res.headers,text:''}
   if(res.statusCode!==200){res.resume();res.on('end',()=>resolve(stream));return}
   res.setEncoding('utf8')
   res.on('data',chunk=>{stream.text+=chunk;if(stream.text.includes('retry: 2500'))resolve(stream)})
   res.on('error',()=>{})
  })
  req.on('error',error=>{if(error.code!=='ECONNRESET')reject(error)})
  req.end()
 })
}

test('health endpoint returns whitelisted diagnostics without leaking state',async()=>{
 const app=await start()
 try{
  const sentinel='SENTINEL-T07-SECRET-TOKEN'
  writeFileSync(join(app.state,'sentinel.txt'),`task prompt ${sentinel} credential ${sentinel}`)
  const limitsFile=join(app.state,'limits.json')
  const doc=JSON.parse(readFileSync(limitsFile,'utf8'))
  writeFileSync(limitsFile,JSON.stringify({...doc,note:sentinel}))
  assert.equal((await request(app.port,{path:'/health'})).status,403)
  assert.equal((await request(app.port,{path:'/health',headers:{'x-pirten-view':'1',host:'evil.example:80'}})).status,403)
  assert.equal((await request(app.port,{path:'/health',headers:{'x-pirten-view':'1',origin:'http://evil.example'}})).status,403)
  const res=await request(app.port,{path:'/health',headers:{'x-pirten-view':'1'}})
  assert.equal(res.status,200)
  assert.match(res.headers['content-type'],/^application\/json/)
  assert.equal(res.headers['x-content-type-options'],'nosniff')
  assert(!res.body.includes(sentinel),'health must not leak state sentinel')
  assert(!res.body.includes('sentinel.txt'))
  assert(!res.body.includes(app.state),'health must not leak filesystem paths')
  const body=JSON.parse(res.body)
  assert.deepEqual(Object.keys(body).sort(),
   ['account','counts','limit','name','ok','occupied','operatorPaused','operatorUntil','provider','transport','version'].sort())
  assert.equal(body.ok,true)
  assert.equal(body.name,'pirten-dashboard')
  assert.equal(body.version,'2.9.8')
  assert.equal(body.account,'original')
  assert.equal(body.provider,'free')
  assert.equal(body.limit,2)
  assert.equal(body.occupied,0)
  assert.equal(body.operatorPaused,false)
  assert.equal(body.operatorUntil,0)
  assert.deepEqual(Object.keys(body.transport).sort(),['paused'])
  assert.equal(body.transport.paused,false)
  assert.deepEqual(body.counts,{batches:0,active:0})
  assert(res.body.length<2000)
  // persisted operator pause is reflected without exposing anything else
  const paused=await request(app.port,{method:'POST',path:'/operator-pause',headers:guarded(app.port),body:JSON.stringify({rev:1,account:'original',paused:true})})
  assert.equal(paused.status,200)
  const after=JSON.parse((await request(app.port,{path:'/health',headers:{'x-pirten-view':'1'}})).body)
  assert.equal(after.operatorPaused,true)
  assert.equal(after.operatorUntil,JSON.parse(paused.body).operatorUntil)
 }finally{await app.close()}
 const missingState=join(tmpdir(),'pirten-dashboard-missing-'+process.pid+'-'+Date.now())
 const server=createDashboard({state:missingState,port:0})
 if(!server.listening)await once(server,'listening')
 try{
  const res=await request(server.address().port,{path:'/health',headers:{'x-pirten-view':'1'}})
  assert.equal(res.status,200)
  const body=JSON.parse(res.body)
  assert.equal(body.ok,true)
  assert.equal(body.name,'pirten-dashboard')
  assert.equal(body.occupied,0)
  assert.equal(body.operatorPaused,false)
  assert.equal(body.operatorUntil,0)
  assert(typeof body.transport.paused==='boolean')
  assert.deepEqual(body.counts,{batches:0,active:0})
 }finally{
  server.closeAllConnections?.()
  await new Promise(resolve=>server.close(()=>resolve()))
 }
})

test('connection cap rejects excess in-flight requests with 503 BUSY and recovers',async()=>{
 const app=await start({maxConcurrent:1})
 let held
 try{
  const payload=Buffer.from(JSON.stringify({rev:1,account:'original',paused:false}))
  const cut=Math.floor(payload.length/2)
  let settle
  const finished=new Promise((resolve,reject)=>{settle={resolve,reject}})
  const req=http.request({host:'127.0.0.1',port:app.port,method:'POST',path:'/operator-pause',headers:{
   host:`127.0.0.1:${app.port}`,origin:`http://127.0.0.1:${app.port}`,'x-pirten-view':'1','content-type':'application/json','content-length':String(payload.length)}},res=>{
   const chunks=[]
   res.on('data',chunk=>chunks.push(chunk))
   res.on('end',()=>settle.resolve({status:res.statusCode,body:Buffer.concat(chunks).toString('utf8')}))
  })
  req.on('error',settle.reject)
  req.write(payload.subarray(0,cut))
  held=req
  const busy=await waitFor(async()=>{
   const r=await request(app.port,{path:'/batches',headers:{'x-pirten-view':'1'}})
   return r.status===503?r:null
  },3000)
  assert.ok(busy,'expected 503 BUSY while one request is held open')
  assert.match(busy.headers['content-type'],/^application\/json/)
  assert.deepEqual(JSON.parse(busy.body),{ok:false,code:'BUSY'})
  const health=await request(app.port,{path:'/health',headers:{'x-pirten-view':'1'}})
  assert.equal(health.status,200)
  assert.equal(JSON.parse(health.body).ok,true)
  req.end(payload.subarray(cut))
  const done=await finished
  assert.equal(done.status,200)
  assert.equal(JSON.parse(done.body).ok,true)
  assert.equal((await request(app.port,{path:'/batches',headers:{'x-pirten-view':'1'}})).status,200)
 }finally{
  held?.destroy()
  await app.close()
 }
})

test('stream cap rejects excess SSE clients with 503 STREAM_LIMIT and frees slots',async()=>{
 const app=await start({maxStreams:1})
 const streams=[]
 try{
  const first=await openStream(app.port)
  streams.push(first)
  assert.equal(first.status,200)
  assert.match(first.headers['content-type'],/^text\/event-stream/)
  const second=await request(app.port,{path:'/events',headers:{'sec-fetch-site':'same-origin'}})
  assert.equal(second.status,503)
  assert.match(second.headers['content-type'],/^application\/json/)
  assert.deepEqual(JSON.parse(second.body),{ok:false,code:'STREAM_LIMIT'})
  first.req.destroy()
  first.res.destroy()
  const reopened=await waitFor(async()=>{
   const next=await openStream(app.port)
   streams.push(next)
   if(next.status!==200){next.req.destroy();return null}
   return next
  },3000)
  assert.ok(reopened,'expected /events to accept a client after the previous stream closed')
  assert.equal(reopened.status,200)
  assert.match(reopened.headers['content-type'],/^text\/event-stream/)
  assert.match(reopened.text,/retry: 2500/)
 }finally{
  for(const stream of streams){stream.req?.destroy();stream.res?.destroy?.()}
  await app.close()
 }
})

const linux={skip:process.platform!=='linux'}
async function codexPanel(t){
 const app=await start({codexAccounts:true})
 t.after(app.close)
 const {port,state}=app,headers=guarded(port)
 const post=(path,body)=>request(port,{method:'POST',path,headers,body:JSON.stringify(body)})
 const get=path=>request(port,{path,headers})
 const read=async path=>{const r=await get(path);assert.equal(r.status,200,path);return JSON.parse(r.body)}
 const account='p'+'1'.repeat(32),other='p'+'2'.repeat(32)
 const accounts=[account,other].map((id,i)=>({id,name:'test'+i,provider:'ws',limit:8,confirmed:8}))
 const write=(path,data)=>writeFileSync(path,JSON.stringify(data))
 write(join(state,'limits.json'),{account,accounts,rev:1})
 const workspace=join(state,'f'.repeat(64)),id='run-'+'a'.repeat(32),dir=join(workspace,id)
 mkdirSync(dir,{recursive:true})
 write(join(workspace,'latest.json'),id)
 const report={batch:id,mode:'docker',parallel:8,smoke:false,webAccount:account,base:'e'.repeat(40),webPid:process.pid,
   model:'gpt-6.3-astra',effort:'ultra',requestedParallel:16,accountLimit:8,repoLimit:12,remaining:2,peakRunning:8,
   tasks:Array.from({length:10},(_,i)=>({state:i<8?'running':'queued',task:'private-task-'+i,acceptance:'验证修改',files:['file'+i],
     ...(i<8?{calls:i+1,peak:3600,budget:{calls:i+1,peak:3600,usageHealthy:true,stage:'normal',pendingTools:1,unmatchedTools:0}}:{})}))}
 const save=()=>write(join(dir,'status.json'),report)
 save()
 return {...app,read,post,get,account,other,id,workspace,dir,report,save,write}
}

test('Codex Web reflects eight running slots, queue and independent CLI guards in JSON, health and SSE',linux,async t=>{
 const {port,read,post,state,account,other,report,save,write,id}=await codexPanel(t)
 write(join(state,'rate-limit.json'),{at:1234})
 write(join(state,'transport.json'),{paused:true,events:[{slot:'private-task'}],threshold:3,windowSeconds:60})
 const info=await read('/batches'),health=await read('/health')
 assert.deepEqual([info.limit,info.occupied,info.running,info.queued,info.batches.length],[8,8,8,2,1])
 assert.equal(info.batches[0].remaining,2)
 assert.equal(info.batches[0].repoLimit,12)
 assert.equal(info.batches[0].peakRunning,8)
 assert.equal(info.batches[0].requestedParallel,16)
 assert.deepEqual(health.counts,{batches:1,active:1})
 assert.equal(health.occupied,8)
 assert.equal(health.transport.paused,true)
 assert.equal(health.quotaPaused,true)
 assert(!JSON.stringify(health).includes(id))
 const r=await read('/batch/'+id)
 assert.equal(r.rows[7].calls,8)
 assert.equal(r.rows[7].usageHealthy,true)
 assert.equal(r.rows[8].calls,null)
 assert.equal((await post('/account-switch',{id:other,rev:1})).status,409)
 assert.equal((await post('/limit',{account:other,rev:1,limit:2})).status,409)
 assert.equal((await post('/limit',{account,rev:1,limit:4})).status,200)
 assert.equal((await post('/limit',{account,rev:1,limit:2})).status,409)
 assert.equal((await read('/batches')).batches[0].accountLimit,8)
 const pause=JSON.parse((await post('/operator-pause',{account,rev:2,paused:true})).body)
 assert(pause.operatorUntil>Date.now())
 assert.equal((await read('/health')).operatorPaused,true)
 assert.equal((await post('/operator-pause',{account,rev:2,until:pause.operatorUntil,paused:false})).status,200)
 assert.equal((await read('/health')).quotaPaused,true)
 for(const path of ['/transport-release','/remedy','/emergency','/apply','/run'])assert.equal((await post(path,{})).status,403)
 const stream=await openStream(port)
 try{
   assert(await waitFor(()=>stream.text.includes('"running":8')))
   report.tasks.forEach((r,i)=>r.state=i<8?'review':'held')
   report.pendingReview=false;save()
   assert(await waitFor(()=>stream.text.includes('"occupied":0')))
   assert(!JSON.stringify([stream.text,r,info,health]).includes('private-task'))
   assert(!stream.text.includes('webPid'))
 }finally{stream.req.destroy();stream.res.destroy()}
 assert.equal((await read('/batches')).batches[0].state,'blocked')
 assert.equal((await read('/recent')).recent.length,8)
 assert.equal((await post('/account-switch',{id:other,rev:2})).status,200)
 assert.equal((await read('/batches')).batches.length,0)
})

test('Codex history, tasks and digest-checked handoffs are account scoped and never acknowledge CLI review',linux,async t=>{
 const {get,read,report,id,other,save,dir,workspace,write}=await codexPanel(t)
 const body='仅显示在详情中的交接正文',note=createHash('sha256').update(body).digest('hex')
 Object.assign(report,{pendingReview:true,applied:true})
 report.tasks=report.tasks.slice(0,8).map(r=>({...r,state:'review',handoffExists:true,patch:'b'.repeat(64),note}))
 report.tasks[1].task='password=EXAMPLE_HIDDEN'
 delete report.peakRunning;delete report.requestedParallel;delete report.webPid
 save()
 writeFileSync(join(dir,'task1.md'),body)
 writeFileSync(join(dir,'task2.md'),'内容不一致')
 symlinkSync(join(dir,'task1.md'),join(dir,'task3.md'))
 for(const [i,overrides] of [{webAccount:other},{webAccount:null},{smoke:true},{mode:'local'},{batch:id}].entries()){
   const key='run-'+String(i).repeat(32),loc=join(workspace,key)
   mkdirSync(loc);write(join(loc,'status.json'),{...report,batch:key,...overrides})
   assert.equal((await get('/instruction/'+key+'/task1')).status,404)
 }
 write(join(workspace,'profile.json'),{mode:'docker',limit:3,image:'hidden'})
 const projects=(await read('/workspaces')).projects
 assert.deepEqual(projects,[{project:'仓库 ffffffff',id,revision:'eeeeeeeeeeee',count:1,repoLimit:3}])
 const info=await read('/batches'),recent=await read('/recent')
 assert.equal(info.batches.length,1)
 assert.equal(info.batches[0].state,'applied')
 assert.equal(info.batches[0].peakRunning,null)
 assert.equal(recent.recent.length,8)
 assert(!JSON.stringify([recent,info]).includes('private-task'))
 const ref=id+'/task1'
 assert.match((await read('/instruction/'+ref)).text,/private-task-0/)
 assert(!(await read('/instruction/'+id+'/task2')).text.includes('EXAMPLE_HIDDEN'))
 assert.equal((await read('/handoff/'+ref)).text,body)
 assert.equal(existsSync(join(dir,'read.json')),false)
 for(const path of ['/handoff/'+id+'/task2','/handoff/'+id+'/task3','/instruction/'+id+'/task0','/instruction/'+id+'/task9','/batch/'+id+'/task1','/past/'+id])assert.equal((await get(path)).status,404)
 report.webAccount=other;save()
 assert.equal((await get('/handoff/'+ref)).status,404)
 assert.equal((await get('/batch/'+id)).status,404)
})

test('Codex ignores broken and linked records and does not treat an interrupted process as occupied',linux,async t=>{
 const {read,report,save,id,workspace,dir}=await codexPanel(t)
 report.webPid=-1;save()
 const key='run-'+'b'.repeat(32)
 symlinkSync(dir,join(workspace,key))
 const bad=join(workspace,'run-'+'c'.repeat(32))
 mkdirSync(bad);writeFileSync(join(bad,'status.json'),'{')
 const info=await read('/batches')
 assert.equal(info.incomplete,true)
 assert.equal(info.batches.length,1)
 assert.equal(info.occupied,0)
 assert.equal(info.queued,0)
 assert.equal(info.batches[0].state,'interrupted')
 assert.equal((await read('/batch/'+id)).rows[0].state,'unknown')
})

test('DSH Web inventory and terminal collection responses omit private session IDs',async t=>{
 const {state,port,close}=await start()
 t.after(close)
 const dir=join(state,'emergency'),runId='7'.repeat(32),sid='11111111-2222-3333-4444-555555555555'
 mkdirSync(dir)
 const file=join(dir,runId+'.json')
 writeFileSync(file,JSON.stringify({runId,slot:'task7',phase:'done',createdAt:Date.now(),
   sessionId:sid,sessionIdAfter:sid,session:{id:sid,calls:27},sessionRecorded:true}))
 const original=readFileSync(file)
 for(const path of ['/emergency','/emergency-view']){
   const reply=await request(port,{path,headers:guarded(port)})
   assert.equal(reply.status,200)
   assert.equal(reply.body.includes(sid),false)
   assert.equal(JSON.parse(reply.body).runs[0].sessionId,undefined)
 }
 for(const action of ['collect','list']){
   const reply=await request(port,{method:'POST',path:'/emergency',headers:guarded(port),body:JSON.stringify({action,runId})})
   assert.equal(reply.status,200)
   assert.equal(reply.body.includes(sid),false)
   if(action==='collect')assert.deepEqual(JSON.parse(reply.body).session,{verified:true,calls:27})
 }
 assert.deepEqual(readFileSync(file),original)
})

test('Codex Web tracks 32 running workers through status, health and events',linux,async t=>{
 const {port,read,state,account,report,save,write,id}=await codexPanel(t)
 write(join(state,'limits.json'),{account,rev:1,accounts:[{id:account,name:'test',provider:'ws',limit:32,confirmed:32}]})
 Object.assign(report,{parallel:32,requestedParallel:32,accountLimit:32,repoLimit:32,peakRunning:32,remaining:0})
 report.tasks=Array.from({length:32},(_,i)=>({state:'running',calls:i+1,peak:3600,
   budget:{calls:i+1,peak:3600,usageHealthy:true,stage:'normal',pendingTools:0,unmatchedTools:0}}))
 save()
 const info=await read('/batches')
 assert.deepEqual([info.limit,info.confirmed,info.developerLimit,info.running,info.occupied,info.queued],[32,32,32,32,32,0])
 const batch=await read('/batch/'+id)
 assert.equal(batch.rows.length,32)
 assert.equal(batch.rows[31].slot,'task32')
 assert.equal(batch.rows[31].calls,32)
 assert.equal((await read('/health')).occupied,32)
 const stream=await openStream(port)
 try{
  const event=await waitFor(()=>stream.text.includes('"occupied":32')?stream.text:null,3000)
  assert.ok(event)
 }finally{stream.req.destroy();stream.res.destroy()}
})

test('DSH limit updates require the effective account and a current revision',async t=>{
 const {state,port,close}=await start()
 t.after(close)
 const file=join(state,'limits.json'),before=readFileSync(file)
 for(const input of [{rev:1,limit:4,confirmQuota:4},{account:'developer',rev:1,limit:4,confirmQuota:4},{account:'original',rev:0,limit:4,confirmQuota:4}]){
  const result=await request(port,{method:'POST',path:'/limit',headers:guarded(port),body:JSON.stringify(input)})
  assert.equal(result.status,409)
  assert.deepEqual(readFileSync(file),before)
 }
 const valid=await request(port,{method:'POST',path:'/limit',headers:guarded(port),body:JSON.stringify({account:'original',rev:1,limit:4,confirmQuota:4})})
 assert.equal(valid.status,200)
 assert.equal(JSON.parse(valid.body).limit,4)
 const doc=JSON.parse(readFileSync(file))
 assert.equal(doc.accounts.find(a=>a.id==='developer').limit,2)
})
