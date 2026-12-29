import {test} from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import {once} from 'node:events'
import {mkdtempSync,rmSync,mkdirSync,writeFileSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createDashboard} from './dashboard.mjs'
import {writeSidecar} from './sidecar.mjs'

async function start(options={}){
 const state=mkdtempSync(join(tmpdir(),'pirten-dashboard-'))
 mkdirSync(join(state,'native'),{recursive:true})
 writeFileSync(join(state,'limits.json'),JSON.stringify({account:'original',rev:1,limit:2,confirmed:2,
  accounts:[{id:'original',name:'原账户',provider:'free',limit:2,confirmed:2},{id:'developer',name:'开发者计划',provider:'ws',limit:2,confirmed:2}]}))
 const server=createDashboard({state,port:0,...options})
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
  assert.equal(body.version,'2.9.7')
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
   commitsAdded:1,outsideFiles:[],sessionPreserved:true,handoffUpdated:true}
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
  assert.equal(body.version,'2.9.7')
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
