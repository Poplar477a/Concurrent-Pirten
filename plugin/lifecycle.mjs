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
// The legacy host also recognises hold-<account>-<until>. Unlike a provider
// cooldown this one has an owner marker. Only the matching marker is releasable.
const manualMarker='pirten:operator:no-new-sessions:v1'
function operatorFile(dir,account,until){
 if(!/^(?:original|developer|p[a-f0-9]{32})$/.test(account)||!Number.isSafeInteger(until)||until<=0)throw Error('invalid pause')
 return join(dir,'hold-'+account+'-'+until)
}
export function operatorPause(dir,account){
 const prefix='hold-'+account+'-'
 let until=0
 for(const name of fs.readdirSync(dir)){
   if(!name.startsWith(prefix))continue
   const stamp=Number(name.slice(prefix.length))
   if(!Number.isSafeInteger(stamp)||stamp<=Date.now()||stamp<=until)continue
   const path=operatorFile(dir,account,stamp)
   try{
     const st=fs.lstatSync(path)
     if(st.isFile()&&st.nlink===1&&st.size===manualMarker.length&&fs.readFileSync(path,'utf8')===manualMarker)until=stamp
   }catch(e){if(e.code!=='ENOENT')throw e}
 }
 return until
}
export function setOperatorPause(dir,account,previous,paused){
 if(typeof paused!=='boolean'||previous!==operatorPause(dir,account))throw Error('stale pause')
 if(paused&&!previous){
   const until=Date.now()+86400000
   fs.writeFileSync(operatorFile(dir,account,until),manualMarker,{flag:'wx'})
 }else if(!paused&&previous){
   const file=operatorFile(dir,account,previous)
   if(!fs.lstatSync(file).isFile()||fs.readFileSync(file,'utf8')!==manualMarker)throw Error('invalid pause')
   fs.unlinkSync(file)
 }
 return operatorPause(dir,account)
}
export async function removeVerified(cid,id,slot,run=docker){
 const expected=location(id,slot)
 if(!/^[0-9a-f]{64}$/.test(cid))fail('INVALID_CONTAINER','无有效对象')
 const proof=await run('inspect','--type','container','--format','{{.Id}}|{{.Name}}|{{index .Config.Labels "pirten.workspace.v2"}}|{{len .Mounts}}|{{.State.Status}}',cid)
 if(proof!==[cid,'/'+expected.name,id,0,'exited'].join('|'))fail('OWNER_MISMATCH','停止清理，归属或状态不匹配')
 await run('rm',cid)
}
