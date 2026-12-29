import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {createWorkspaceExport} from './workspace-export.mjs'

test('workspace packaging preserves source and rejects unsafe paths with local fixtures',()=>{
 const r=spawnSync(process.platform==='win32'?'python':'python3',['-B','workspace_export_test.py'],{
  cwd:import.meta.dirname,encoding:'utf8',timeout:30000,windowsHide:true})
 assert.equal(r.status,0,r.stderr)
 assert.match(r.stderr,/Ran 6 tests/)
})
test('export validates confirmation and account revision before launching a process',async()=>{
 let launches=0
 const run=createWorkspaceExport({root:'/unused',mode:'codex',accounts:()=>({account:'original',rev:2}),launch(){launches++}})
 const input={account:'original',rev:2,batch:'run-example',slot:'task1',confirm:true}
 for(const delta of [{confirm:false},{rev:1},{account:'other'},{path:'/outside'}])
  await assert.rejects(run({...input,...delta}),/EXPORT_SCOPE/)
 assert.equal(launches,0)
})

test('Web export requires the local origin and returns an attachment without a file path',async t=>{
 const fs=await import('node:fs'),os=await import('node:os'),path=await import('node:path')
 const http=await import('node:http'),{once}=await import('node:events')
 const {servePanel}=await import('./panel-http.mjs')
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pirten-export-http-'))
 const file=path.join(root,'archive.tar.gz'),bytes=Buffer.from('offline archive')
 fs.writeFileSync(file,bytes,{mode:0o600})
 let calls=0
 const web=servePanel({data:()=>({}),health:()=>({ok:true}),post:async()=>{
  calls++;return {download:{file,name:'Pirten-blocked-task1-'+ 'a'.repeat(32)+'.tar.gz',size:bytes.length,sha256:'b'.repeat(64)}}
 },codexAccounts:true,version:'test',port:0})
 if(!web.listening)await once(web,'listening')
 const port=web.address().port
 t.after(()=>new Promise(resolve=>{web.closeAllConnections();web.close(()=>{fs.rmSync(root,{recursive:true,force:true});resolve()})}))
 function send(headers={}){return new Promise((resolve,reject)=>{
  const req=http.request({hostname:'127.0.0.1',port,path:'/workspace-export',method:'POST',headers},res=>{
   const chunks=[];res.on('data',data=>chunks.push(data));res.once('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks)}))
  });req.once('error',reject);req.end('{}')
 })}
 assert.equal((await send()).status,403)
 assert.equal((await send({origin:'http://other.invalid','x-pirten-view':'1','content-type':'application/json'})).status,403)
 assert.equal(calls,0)
 const result=await send({origin:'http://127.0.0.1:'+port,'x-pirten-view':'1','content-type':'application/json'})
 assert.equal(result.status,200)
 assert.equal(result.headers['content-type'],'application/gzip')
 assert.match(result.headers['content-disposition'],/^attachment;/)
 assert.equal(result.headers['x-pirten-sha256'],'b'.repeat(64))
 assert.deepEqual(result.body,bytes)
 assert.doesNotMatch(JSON.stringify(result.headers),new RegExp(root))
 assert.equal(calls,1)
})
