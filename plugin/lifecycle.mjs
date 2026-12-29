import {docker,location} from './isolation.mjs'
import fs from 'node:fs'
import {join} from 'node:path'
import {fail} from './safety.mjs'
export function hold(dir,account,seconds){
 const until=Date.now()+Math.max(60000,(Number(seconds)||300)*1000)
 fs.writeFileSync(join(dir,'hold-'+account+'-'+until),'')
}
export function cooldown(dir,account){
 const prefix='hold-'+account+'-'
 return Math.max(0,...fs.readdirSync(dir).filter(x=>x.startsWith(prefix)).map(x=>(Number(x.slice(prefix.length))||0)-Date.now()))
}
export {operatorPause,setOperatorPause} from './operators.mjs'
export async function removeVerified(cid,id,slot,run=docker){
 const expected=location(id,slot)
 if(!/^[0-9a-f]{64}$/.test(cid))fail('INVALID_CONTAINER','无有效对象')
 const proof=await run('inspect','--type','container','--format','{{.Id}}|{{.Name}}|{{index .Config.Labels "pirten.workspace.v2"}}|{{len .Mounts}}|{{.State.Status}}',cid)
 if(proof!==[cid,'/'+expected.name,id,0,'exited'].join('|'))fail('OWNER_MISMATCH','停止清理，归属或状态不匹配')
 await run('rm',cid)
}
