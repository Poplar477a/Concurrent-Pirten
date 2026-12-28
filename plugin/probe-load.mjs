import {status} from './core.mjs'
import fs from 'node:fs'
const res=await fetch('http://127.0.0.1:18732/batches',{headers:{'X-Pirten-View':'1'}})
const target=(await res.json()).batches.find(b=>b.account==='commandcode'&&b.slots.length===32)
if(!target?.active)throw Error('no live test batch')
const results=[]
for(const width of [4,8,16,16,8,4]){
 const start=performance.now()
 const r=await status(target.id,width)
 const rows=Object.values(r.slots)
 results.push({width,ms:Math.round(performance.now()-start),errors:rows.filter(x=>x.error).length,executing:rows.filter(x=>x.running).length,committed:rows.filter(x=>x.commitCount).length})
 fs.writeFileSync('white-egret-probe.json',JSON.stringify(results))
}
console.log(JSON.stringify(results))
