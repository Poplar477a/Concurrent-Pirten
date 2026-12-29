import http from 'node:http'
import fs from 'node:fs'

const POST_PATHS=['/limit','/account-import','/account-persist','/account-delete','/account-switch','/transport-release','/operator-pause','/remedy','/emergency','/workspace-export']
const EXTERNAL_POST=['/remedy','/operator-pause','/emergency']
const STATIC_FILES=new Map([['/','./dashboard.html'],['/view.js','./view.js'],['/error-view.mjs','./error-view.mjs']])

export function servePanel({data,health,post,version,external=false,codexAccounts=false,port=18732,listen=true,
 maxConcurrent,maxStreams,onListen,collectEmergencies}){
 const connectionCap=Number.isInteger(maxConcurrent)&&maxConcurrent>0?maxConcurrent:64
 const streamCap=Number.isInteger(maxStreams)&&maxStreams>0?maxStreams:16
 const clients=new Set()
 let inFlight=0
 let sampling=false
 let host='127.0.0.1:'+port
 async function publish(){
  if(!clients.size||sampling)return
  sampling=true
  try{
    const snapshot=await data('/batches')
    if(!codexAccounts){
     const active=snapshot.batches.filter(b=>b.active&&b.state==='pending')
     const states=await Promise.all(active.map(b=>data('/batch/'+b.id)))
     const rows=states.flatMap(r=>r.rows)
     snapshot.running=states.some(s=>s.telemetry)?null:rows.filter(r=>(r.executorRunning||r.running)&&!r.sealed).length
     snapshot.queued=rows.filter(r=>r.queued).length
    }
    const frame=JSON.stringify({...snapshot,at:Date.now()})
    for(const res of clients)if(!res.writableNeedDrain)res.write('data: '+frame+'\n\n')
  }catch{for(const res of clients)res.write('event: unavailable\ndata: {}\n\n')}
  finally{sampling=false}
 }
 const web=http.createServer(async(req,res)=>{
   res.setHeader('Cache-Control','no-store')
   res.setHeader('X-Content-Type-Options','nosniff')
   res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'")
   res.setHeader('Cross-Origin-Resource-Policy','same-origin')
   const end=(code,body='')=>{res.writeHead(code);res.end(body)}
   if(req.headers.host!==host||
      (req.headers.origin&&req.headers.origin!=='http://'+host))return end(403)
   try{
    // /health stays available (and read-only) even while connection slots are saturated.
    if(req.method==='GET'&&req.url==='/health'){
      if(req.headers['x-pirten-view']!=='1')return end(403)
      res.setHeader('Content-Type','application/json')
      let body
      try{body=JSON.stringify(health())}catch{body=JSON.stringify({ok:false,name:'pirten-dashboard',version})}
      return end(200,body)
    }
    if(inFlight>=connectionCap){
      res.setHeader('Content-Type','application/json')
      res.setHeader('Retry-After','1')
      return end(503,JSON.stringify({ok:false,code:'BUSY'}))
    }
    inFlight++
    let released=false
    const release=()=>{if(released)return;released=true;inFlight--}
    res.once('finish',release)
    res.once('close',release)
    res.once('error',release)
    if(codexAccounts&&req.method==='POST'&&!['/account-import','/account-persist','/account-delete','/account-switch','/limit','/operator-pause','/workspace-export'].includes(req.url))return end(403)
    if(external&&req.method==='POST'&&!EXTERNAL_POST.includes(req.url))return end(403)
    if(req.method==='POST'&&POST_PATHS.includes(req.url)){
      const max=req.url==='/account-import'?262144:req.url==='/emergency'?65536:req.url==='/remedy'?512:256
      if(req.headers.origin!=='http://'+host||req.headers['x-pirten-view']!=='1'||
         req.headers['content-type']!=='application/json')return end(403)
      if(req.headers['content-length']!==undefined&&!(Number(req.headers['content-length'])<=max))return end(413)
      req.setEncoding('utf8')
      const chunks=[]
      let bytes=0
      for await(const chunk of req){
        bytes+=Buffer.byteLength(chunk)
        if(bytes>max)return end(413)
        chunks.push(chunk)
      }
      const body=chunks.join('')
      let next
      try{
        const input=JSON.parse(body)
        if(req.url==='/limit'&&typeof input.account!=='string')return end(409,'{}')
        next=await post(req.url,input)
      }catch(error){
        if(req.url==='/workspace-export'){
          const code=/^EXPORT_[A-Z_]+$/.test(error.message)?error.message:'EXPORT_FAILED'
          res.setHeader('Content-Type','application/json')
          return end(400,JSON.stringify({ok:false,code}))
        }
        if(codexAccounts&&req.url==='/account-import'){
          const code=new Map([
            ['credential store unavailable','VAULT'],['dpapi unavailable','DPAPI'],['invalid','INVALID_FIELDS'],['unsupported endpoint','UNSUPPORTED_ENDPOINT'],
            ['unexpected actor','INVALID_SCRIPT'],['invalid profile','INVALID_SCRIPT'],['format','INVALID_SCRIPT'],
            ['nonliteral assignment','INVALID_SCRIPT'],['duplicate name','DUPLICATE_NAME'],['stale revision','STALE'],
            ['profile limit','PROFILE_LIMIT'],['keyring unavailable','KEYRING'],['invalid keyring response','KEYRING']
          ]).get(error.message)??'SAVE_FAILED'
          res.setHeader('Content-Type','application/json')
          return end(400,JSON.stringify({ok:false,code}))
        }
        return end(400)
      }
      res.setHeader('Content-Type','application/json')
      if(!next)return end(409,'{}')
      if(req.url==='/workspace-export'&&next.download){
        const {file,name,size,sha256}=next.download
        const fd=fs.openSync(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0)|(fs.constants.O_NONBLOCK??0))
        const info=fs.fstatSync(fd)
        if(!info.isFile()||info.nlink!==1||info.size!==size){fs.closeSync(fd);return end(409)}
        res.setHeader('Content-Type','application/gzip')
        res.setHeader('Content-Disposition','attachment; filename="'+name+'"')
        res.setHeader('Content-Length',size)
        res.setHeader('X-Pirten-SHA256',sha256)
        res.writeHead(200)
        const stream=fs.createReadStream(null,{fd,autoClose:true})
        stream.once('error',()=>res.destroy())
        res.once('close',()=>stream.destroy())
        stream.pipe(res)
        return
      }
      void publish()
      return end(200,JSON.stringify(next))
    }
    if(req.method!=='GET')return end(403)
    if(req.url==='/events'){
      if(req.headers['sec-fetch-site']!=='same-origin')return end(403)
      if(clients.size>=streamCap){
        res.setHeader('Content-Type','application/json')
        return end(503,JSON.stringify({ok:false,code:'STREAM_LIMIT'}))
      }
      res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Connection':'keep-alive'})
      res.write('retry: 2500\n\n')
      clients.add(res)
      res.once('close',()=>clients.delete(res))
      void publish()
      return
    }
    const file=STATIC_FILES.get(req.url)
    if(file){
      const js=req.url!=='/'
      res.setHeader('Content-Type',js?'text/javascript; charset=utf-8':'text/html; charset=utf-8')
      const content=fs.readFileSync(new URL(file,import.meta.url),'utf8')
      return end(200,codexAccounts&&!js?content.replace('<main>','<main class="codex-accounts">').replace('Windows · DeepSeek Harness','Codex CLI-Web'):content)
    }
    if(req.headers['x-pirten-view']!=='1')return end(403)
    res.setHeader('Content-Type','application/json')
    const payload=await data(req.url)
    return payload?end(200,JSON.stringify(payload)):end(404)
   }catch{return end(503)}
 })
 web.on('error',e=>{if(e.code!=='EADDRINUSE')console.error('Pirten dashboard unavailable')})
 web.headersTimeout=15000
 web.requestTimeout=30000
 web.keepAliveTimeout=5000
 let stopRetention
 web.once('listening',()=>{
   stopRetention=onListen?.()
   const address=web.address()
   if(address&&typeof address==='object')host='127.0.0.1:'+address.port
 })
 const tick=setInterval(publish,1000);tick.unref()
 const rescueTick=collectEmergencies?setInterval(collectEmergencies,5000):null;rescueTick?.unref()
 web.once('close',()=>{clearInterval(tick);clearInterval(rescueTick);stopRetention?.()})
 if(listen)web.listen(port,'127.0.0.1')
 return web
}
