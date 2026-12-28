import {test} from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import {once} from 'node:events'
import {mkdtempSync,rmSync,mkdirSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createDashboard} from './dashboard.mjs'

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
  assert.equal(body.version,'2.9.5')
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
