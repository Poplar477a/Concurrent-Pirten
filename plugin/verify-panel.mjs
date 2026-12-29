import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {homedir} from 'node:os'
import {createHash} from 'node:crypto'
import http from 'node:http'
const base='http://127.0.0.1:18732'
const get=async path=>{
 const res=await fetch(base+path,{headers:{'x-pirten-view':'1'},signal:AbortSignal.timeout(10000)})
 assert.equal(res.status,200)
 return res.json()
}
const hash=s=>createHash('sha256').update(s).digest('hex')
const {id}=JSON.parse(readFileSync(join(homedir(),'.dsh/state/pirten/native',hash('dsh-pirten-native/regression/v2'),hash('dsh-pirten-native/regression/v2/1')+'.json')))
const state=await get('/batches')
assert.deepEqual(state.levels,[1,2,4,8,16,32])
const batch=await get('/batch/'+id)
assert.ok(batch.rows.length===2&&batch.rows.every(x=>x.gitAudit==='verified'&&(x.released||x.sealed&&x.sealedAt>0)&&x.highEffort&&x.testModelMatched))
for(const row of batch.rows){
 const p=await get('/instruction/'+id+'/'+row.slot)
 assert.ok(p.text.includes('node --test'))
}
const frames=await new Promise((resolve,reject)=>{
 const times=new Set()
 const req=http.get(base+'/events',{headers:{'Sec-Fetch-Site':'same-origin'},signal:AbortSignal.timeout(6500)},res=>{
   assert.equal(res.statusCode,200)
   let body=''
   res.setEncoding('utf8').on('data',s=>{
    body+=s
    const lines=body.split('\n')
    body=lines.pop()
    for(const line of lines)if(line.startsWith('data: '))times.add(JSON.parse(line.slice(6)).at)
    if(times.size>=2){resolve([...times]);req.destroy()}
   })
 })
 req.on('error',reject)
})
console.log(JSON.stringify({slots:batch.rows.length,git:'verified',instructions:2,limit:state.limit,occupied:state.occupied,sseFrames:frames.length,intervalMs:frames[1]-frames[0]}))
