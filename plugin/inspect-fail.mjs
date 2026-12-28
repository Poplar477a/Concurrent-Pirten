import {docker,location} from './isolation.mjs'
import {redact} from './safety.mjs'
import {execFileSync} from 'node:child_process'
import {join} from 'node:path'
import fs from 'node:fs'
import {homedir} from 'node:os'
const root=join(homedir(),'.dsh/state/pirten')
const listing=await (await fetch('http://127.0.0.1:18732/batches',{headers:{'X-Pirten-View':'1'}})).json()
const {id,slots}=listing.batches.find(x=>x.account==='commandcode'&&x.slots.length===32)
for(const slot of slots){
 const dir=join(root,id)
 if(!fs.existsSync(join(dir,slot+'.final')))continue
 const {metrics}=JSON.parse(fs.readFileSync(join(dir,slot+'.final')))
 if(!metrics.sealed||metrics.gitAudit!=='review')continue
 const {cid}=JSON.parse(fs.readFileSync(join(dir,slot+'.prepared')))
 const loc=location(id,slot)
 const proof=await docker('inspect','--type','container','--format','{{.Id}}|{{.Name}}|{{index .Config.Labels "pirten.workspace.v2"}}|{{len .Mounts}}|{{.State.Status}}',cid)
 if(proof!==[cid,'/'+loc.name,id,0,'exited'].join('|'))throw Error('owner mismatch')
 const stdout=execFileSync('docker.exe',['cp',cid+':'+loc.tmp+'/agent.err','-'],{windowsHide:true,maxBuffer:2e6})
 const size=parseInt(stdout.toString('ascii',124,136),8)
 if(![0,48].includes(stdout[156])||!Number.isSafeInteger(size)||size<=0||size>1900000||stdout.length<512+size)throw Error('invalid error record')
 const log=stdout.toString('utf8',512,512+size)
 const errors=log.split(/\r?\n/).filter(x=>/^(ERROR:|Reconnecting|error:|WARN:)/.test(x)).slice(-4)
 if(process.argv.includes('--record')&&errors.some(x=>x.startsWith('ERROR: stream disconnected before completion'))){
   const reason=errors.some(x=>x.includes('decoding response body'))?'DECODE':'DISCONNECTED'
   const path=join(dir,slot+'.diagnosis.json')
   if(!fs.existsSync(path))fs.writeFileSync(path,JSON.stringify({id,slot,commit:metrics.commit,reason}),{flag:'wx'})
 }
 console.log(JSON.stringify({slot,errors:errors.map(x=>redact(x).slice(0,245))}))
}
