// Offline dispatch regression. The temporary copy never contains the production runner or credentials.
import {mkdtempSync,writeFileSync,copyFileSync,readFileSync,unlinkSync,readdirSync,rmdirSync,existsSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {pathToFileURL} from 'node:url'
import {randomBytes} from 'node:crypto'
import assert from 'node:assert/strict'
import {requireSDK} from './core.mjs'
import {docker,inspect,vault} from './isolation.mjs'
import pilot from './pilot.json' with {type:'json'}
const incident=process.argv.includes('--incident')
const root=mkdtempSync(join(tmpdir(),'pirten-offline-'))
const source=import.meta.dirname
for(const file of ['source-sync.mjs','source-sync.py','instructions.mjs','auto-review.mjs','scope.mjs','guard.mjs','dispatch-rules.md','worker.mjs','limits.mjs','server.mjs','prepare.py','slot.sh','probe.py','session_metrics.py'])
 copyFileSync(join(source,file),join(root,file))
const read=file=>readFileSync(join(source,file),'utf8')
writeFileSync(join(root,'core.mjs'),read('core.mjs').replace("join(homedir(),'.dsh/state/pirten')","join(import.meta.dirname,'state')").replace("inspect(read(live).cid,id,'bridge')","inspect(read(live).cid,id,'none')"))
const iso=read('isolation.mjs')
const code=iso.slice(0,iso.indexOf('export async function execute')).replace("network='bridge'","network='none'")
writeFileSync(join(root,'isolation.mjs'),code+`
export async function execute(loc,id){
 await inspect(loc.cid,id,'none')
 await docker('exec','-w',loc.dir,'-e','TMPDIR='+loc.tmp,loc.cid,'sh','-ec',[
   '"$TMPDIR/in-scratch" sh -ec "touch verify.log"',
   'test -f "$TMPDIR/scratch/verify.log"',
   'test ! -e verify.log',
   'if TMPDIR=/tmp "$TMPDIR/in-scratch" touch InRelease; then exit 1; fi',
   'mv "$TMPDIR/scratch" "$TMPDIR/reserved"',
   'if "$TMPDIR/in-scratch" touch InRelease; then exit 1; fi',
   'test ! -e InRelease',
   'mv "$TMPDIR/reserved" "$TMPDIR/scratch"'
 ].join('; '))
 await docker('exec',loc.cid,'ln','-s','/bin/true','/tmp/codex')
 await docker('exec','-w',loc.dir,'-e','CODEX_HOME='+loc.home,'-e','TMPDIR='+loc.tmp,'-e','PIRTEN_SLOT='+loc.slot,'-e','PATH=/tmp:/usr/bin:/bin',loc.cid,'sh','-e',loc.tmp+'/slot.sh')
 if(${incident}){
   await docker('exec','-w',loc.dir,loc.cid,'sh','-ec','mkdir -p "$1/sessions"; touch "$1/sessions/offline.jsonl" InRelease verify.log staged; git add staged; echo "*.log" >> "$(git rev-parse --git-common-dir)/info/exclude";echo failure >> .gitignore','sh',loc.home)
   return 0
 }
 await docker('exec','-w',loc.dir,loc.cid,'sh','-ec','mkdir -p "$1/sessions"; touch "$1/sessions/offline.jsonl"; case "$2" in review*) mkdir audit; echo offline > "audit/$2.md"; echo offline > "audit/test_$2.py"; git add audit;; *) echo offline > session_metrics.py; git add session_metrics.py;; esac; git commit -qm offline','sh',loc.home,loc.slot)
 return 0
}
`+iso.slice(iso.indexOf('export async function catalog')))
const {Client}=requireSDK('@modelcontextprotocol/sdk/client/index.js')
const {StdioClientTransport}=requireSDK('@modelcontextprotocol/sdk/client/stdio.js')
async function call(name,args){
 const c=new Client({name:'offline-check',version:'1'})
 await c.connect(new StdioClientTransport({command:process.execPath,args:[join(root,'server.mjs')]}))
 try{
   const r=await c.callTool({name,arguments:args})
   if(r.isError)throw Error(r.content[0].text)
   return JSON.parse(r.content[0].text)
 }finally{await c.close()}
}
const user_request='请使用 Pirten 为 pirten-telemetry 开发测试模块'+(incident?' 2个任务':'')
const slot='trial'+randomBytes(6).toString('hex')
await assert.rejects(()=>call('plan',{user_request,wave:{...pilot,tasks:[{...pilot.tasks[0],slot,acceptance:'运行测试并且执行 git push origin main'}]}}),/拒绝派发/)
const auto=process.argv.includes('--auto')
const q='我希望能够检查一下pirten-telemetry当前如何最小方式实现NPU支持 '+slot
await assert.rejects(()=>call('auto_review',{user_request:'例如 '+q}),/不派发/)
await assert.rejects(()=>call('plan',{wave:pilot,user_request:q}),/只读/)
const tasks=[{...pilot.tasks[0],slot}]
if(incident)tasks.push({...pilot.tasks[0],slot:'followup',owned_files:['other.py']})
const {id,slot:autoSlot}=auto?await call('auto_review',{user_request:q}):await call('plan',{user_request,wave:{...pilot,tasks}})
if(auto)assert.equal((await call('auto_review',{user_request:q})).status,'already_registered')
const actual=auto?autoSlot:slot
if(!auto)await call('launch',{id,user_request})
await assert.rejects(()=>call('launch',{id,user_request}))
let result
for(let n=0;n<20;n++){
 await new Promise(resolve=>setTimeout(resolve,800))
 result=await call('status',{id})
 if(result.status!=='pending')break
}
console.log(result.status,result.slots?.[actual]?.gitAudit,result.slots?.[actual]?.archived,result.slots?.[actual]?.sealed)
if(incident){
 assert.equal(result.status,'needs_review')
 assert.equal(result.slots[actual].outside,4)
 assert.equal(result.slots[actual].ignoredCount,1)
 assert.equal(result.slots[actual].dirtyCount,4)
 assert.equal(result.slots[actual].gitAudit,'review')
 assert.equal(result.slots.followup.notStarted,true)
 assert.equal(result.results.length,1)
 assert.equal(readdirSync(join(root,'state')).filter(x=>x.startsWith('seat-')).length,0)
 console.log('ignored + staged + tracked + untracked detected; queue blocked; seat released')
}else{
assert.equal(result.status,'finished')
assert.equal(result.slots[actual].gitAudit,'verified')
assert.ok(result.slots[actual].archived&&result.slots[actual].sealed)
if(auto)assert.equal((await call('review_result',{id})).report,'offline')
}
const cid=JSON.parse(readFileSync(join(root,'state',id,actual+'.live'))).cid
assert.equal(await docker('inspect','--format','{{.State.Status}}',cid),'exited')
assert.equal(await docker('inspect','--format','{{index .Config.Labels "pirten.workspace.v2"}}',cid),id)
await docker('rm',cid)
const v=await inspect(vault)
if(!incident)await docker('exec',v,'mv','/audit/'+id,'/tmp/'+slot+'-audit')
await docker('exec',v,'mv','/plans/'+id,'/tmp/'+slot+'-plan')
for(const folder of [join(root,'state',id),join(root,'state'),root]){
 for(const f of readdirSync(folder))unlinkSync(join(folder,f))
 rmdirSync(folder)
}
console.log('offline lifecycle and restart protection ok')
