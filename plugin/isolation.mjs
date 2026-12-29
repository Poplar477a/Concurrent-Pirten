import {fault} from './safety.mjs'
import {execFile,spawn} from 'node:child_process'
import {promisify} from 'node:util'
import {pipeline} from 'node:stream/promises'
import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {homedir} from 'node:os'
const exec=promisify(execFile)
const image='sha256:c661e45652267576b373c3af91daa5a28dfec5fd7c9d3b503e50c42383b15717'
// Locally prepared, verified compiler layer. Never resolve a tag or a caller-supplied image.
const rustImage='sha256:7dcc8c155befb805b46a4f73a6410796230e53ae15813ea2c16ed110083d17a8'
export const images=Object.freeze({base:image,rust:rustImage})
const rustKit='0e2a1001604c1095554db2e552cd1514715bcad132cb840d4e4b052a7815a887'
export async function hasRustImage(kit){
 if(kit!==rustKit)return false
 try{return (await docker('image','inspect','--format','{{.Id}}|{{index .Config.Labels "pirten.rust.kit"}}',rustImage))===rustImage+'|'+rustKit}
 catch{return false}
}
export const vault='pirten-vault-v2'
const label='pirten.workspace.v2'
const options={windowsHide:true,timeout:120000,maxBuffer:2e6}
export async function docker(...args){return (await exec('docker.exe',args,options)).stdout.trim()}
export async function input(args,data){
 const p=exec('docker.exe',args,options)
 p.child.stdin.on('error',()=>{})
 p.child.stdin.end(data)
 return (await p).stdout.trim()
}
export function location(id,slot){
 if(!/^[a-f0-9]{64}$/.test(id)||!/^[a-z][a-z0-9_-]{0,31}$/.test(slot))throw Error('invalid slot')
 const key='p'+id.slice(0,15)
 return {name:'pirten-'+key+'-'+slot,key,slot,dir:'/workspace-wt/'+key+'/'+slot,
 branch:'wt/'+key+'/'+slot,home:'/root/.codex-wt/'+key+'-'+slot,tmp:'/tmp/wt-'+key+'-'+slot}
}
export function verify(info,owner,network,useRust){
 // Existing workers can be inspected without their plan. Creation always pins one image.
 const rust=info.image===rustImage&&/^[a-f0-9]{64}$/.test(owner)&&
   (network==='bridge'||network==='none'&&useRust===true)
 const expected=useRust===true?rust:info.image===image||(useRust===undefined&&rust)
 if(info.owner!==owner||!expected||info.mounts!==0||info.privileged||info.pid||info.network!==network||
 info.add?.some(x=>network!=='bridge'||!['CHOWN','FOWNER','DAC_OVERRIDE','SETGID','SETUID','FSETID'].includes(x.replace(/^CAP_/,'')))||
 !info.drop?.includes('ALL')||!info.opts?.includes('no-new-privileges')||!info.running||!(/^[0-9a-f]{64}$/.test(info.id)))throw Error('isolation check failed')
 return info.id
}
export async function inspect(name,owner='vault',network='none',useRust){
 const raw=await docker('inspect','--type','container','--format',
  '{{.Id}}|{{.Image}}|{{index .Config.Labels "pirten.workspace.v2"}}|{{len .Mounts}}|{{.HostConfig.Privileged}}|{{.HostConfig.PidMode}}|{{.HostConfig.NetworkMode}}|{{json .HostConfig.CapDrop}}|{{json .HostConfig.SecurityOpt}}|{{.State.Running}}|{{json .HostConfig.CapAdd}}',name)
 const [id,img,o,n,priv,pid,net,drop,opts,run,add]=raw.split('|')
 return verify({id,image:img,owner:o,mounts:Number(n),privileged:priv!=='false',pid,network:net,add:JSON.parse(add),drop:JSON.parse(drop),opts:JSON.parse(opts),running:run==='true'},owner,network,useRust)
}
export async function create(name,owner,net,useRust=false){
 if(useRust&&(!/^[a-f0-9]{64}$/.test(owner)||
   !(net==='bridge'||net==='none'&&name===location(owner,'rusttest').name)))throw Error('invalid compiler target')

 const id=await docker('run','-d','--name',name,'--label',label+'='+owner,'--user','0:0','--network',net,
 '--cap-drop','ALL',...(owner.startsWith('source-')?['--memory','1g']:net==='bridge'?['CHOWN','FOWNER','DAC_OVERRIDE','SETGID','SETUID','FSETID'].flatMap(c=>['--cap-add',c]):[]),'--security-opt','no-new-privileges','--pids-limit','512','--init',
 '--entrypoint','sleep',useRust?rustImage:image,'infinity')
 try{
   await inspect(id,owner,net,useRust)
   await docker('exec','-w','/',id,'sh','-ec','rmdir /workspace; mkdir -m 700 /workspace')
 }catch(e){await docker('stop','-t','2',id).catch(()=>{});throw e}
 return id
}
// A reader such as tar may exit after the end marker, before Docker has
// finished forwarding stdin. Drain the entire stream in the destination
// container and only run the receiver after a successful, intact export.
const receive=String.raw`import hashlib,sys,subprocess,tempfile
with tempfile.TemporaryFile(dir='/tmp') as f:
    digest=hashlib.sha256()
    tail=b''
    while True:
        chunk=sys.stdin.buffer.read(131072)
        if not chunk: break
        data=tail+chunk
        payload,tail=data[:-80],data[-80:]
        f.write(payload)
        digest.update(payload)
    if f.tell()==0 or tail!=('%016x'%f.tell()+digest.hexdigest()).encode('ascii'):
        sys.exit(78)
    f.seek(0)
    result=subprocess.run(sys.argv[1:],stdin=f,stdout=subprocess.DEVNULL)
    sys.exit(result.returncode)
`
function transferError(stage,side,report,other){
 const reason=report.reason||'exit'
 const e=new Error(stage+' '+side+' transfer failed')
 e.code='TRANSFER_'+side.toUpperCase()
 e.exit=report.exit??null
 e.signal=report.signal
 e.detail='stage='+stage+' side='+side+' reason='+reason+' peerExit='+(other.exit??'unknown')
 e.retryable=false
 return e
}
function watchTransfer(p){
 let hint='',reason
 p.stderr.on('data',bytes=>{if(hint.length<2048)hint+=bytes.toString('utf8',0,2048-hint.length)})
 return new Promise(resolve=>{
  p.once('error',e=>{reason=e.code||'start_failed'})
  p.once('close',(exit,signal)=>{
   // Only return known categories. Docker stderr can contain paths and input.
   if(!reason&&signal)reason='interrupted'
   if(!reason&&exit===78)reason='incomplete_payload'
   if(!reason&&exit)reason=/no space left/i.test(hint)?'disk_full':
    /permission denied/i.test(hint)?'permission_denied':
    /no such container|not running/i.test(hint)?'container_unavailable':
    /daemon|connect/i.test(hint)?'docker_unavailable':'exit'
   resolve({exit,signal,reason})
  })
 })
}
export async function pipe(from,to,launch=spawn){
 const [kind,interactive,cid,...command]=to
 if(kind!=='exec'||interactive!=='-i'||!['git','tar'].includes(command[0]))throw Error('invalid destination')
 return transfer(from,cid,command,command[0]==='tar'?'runtime_rules':'git_snapshot',launch)
}
const retentionScript=()=>readFileSync(new URL('./retention-store.py',import.meta.url),'utf8')
export async function preserveWork(cid,id,slot,project){
 const loc=location(id,slot),v=await inspect(vault)
 if(!/^[a-f0-9]{64}$/.test(cid)||!/^[a-z][a-z0-9-]{0,39}$/.test(project))throw Error('Invalid archive identity')
 const hashes={}
 for(const [kind,source] of [['work',loc.dir],['git','/workspace/'+project+'/.git']]){
   const command=['python3','-I','-B','-c',retentionScript()]
   await transfer(['cp',cid+':'+source,'-'],v,[...command,'save',id,slot,kind],'sealed_work',spawn)
   hashes[kind]=await docker('exec',v,...command,'digest',id,slot,kind)
   if(!/^[a-f0-9]{64}$/.test(hashes[kind]))throw Error('Invalid work archive')
 }
 return hashes
}
export async function preservedDraft(id,slot,file,proof){
 location(id,slot)
 if(!/^[a-f0-9]{64}$/.test(proof))throw Error('Missing work archive receipt')
 const v=await inspect(vault)
 return JSON.parse(await docker('exec',v,'python3','-I','-B','-c',retentionScript(),'read',id,slot,'work',file,proof))
}
async function transfer(from,cid,command,stage,launch){
 const child=(args,stdio)=>launch('docker.exe',args,{windowsHide:true,stdio,timeout:120000})
 const source=child(from,['ignore','pipe','pipe'])
 const sent=watchTransfer(source)
 let target
 try{target=child(['exec','-i',cid,'python3','-I','-B','-c',receive,...command],['pipe','ignore','pipe'])}
 catch(e){
  source.kill()
  await sent
  throw transferError(stage,'destination',{reason:e.code||'start_failed'},{})
 }
 const received=watchTransfer(target)
 async function* exportBytes(){
  const digest=createHash('sha256')
  let count=0
  for await(const bytes of source.stdout){
   count+=bytes.length
   digest.update(bytes)
   yield bytes
  }
  if((await sent).exit===0)yield Buffer.from(count.toString(16).padStart(16,'0')+digest.digest('hex'))
 }
 // Settle all three channels. The first rejected write alone cannot tell
 // whether the Docker producer or the receiver actually failed.
 const link=pipeline(exportBytes(),target.stdin).catch(e=>e.code||'stream_error')
 const [a,b,error]=await Promise.all([sent,received,link])
 if(b.exit!==0&&b.exit!==78)throw transferError(stage,'destination',b,a)
 if(a.exit!==0)throw transferError(stage,'source',a,b)
 if(b.exit!==0)throw transferError(stage,'destination',b,a)
 if(error)throw transferError(stage,'stream',{reason:error},b)
}
export function checkProject(project,branch,head){
 if(!/^[a-z][a-z0-9-]{0,39}$/.test(project)||!['main','v4-archive-pilot'].includes(branch)||!(/^[a-f0-9]{40}$/.test(head)))throw Error('invalid workspace')
}
// Transfer only the pinned commit, tree and blobs, without remotes, Git config or prior history.
export async function snapshot(source,dest,project,branch,head,output,prior){
 checkProject(project,branch,head)
 const target=output||'/workspace/'+project
 let repo='/workspace/'+project
 if(prior){
  if(!/^[a-f0-9]{64}$/.test(prior.batch)||!/^task[1-9][0-9]?$/.test(prior.slot)||prior.head!==head||prior.source!==(prior.kind==='draft'?'recovered-':'')+prior.slot)throw Error('source mismatch')
  repo='/audit/'+prior.batch+'/'+prior.source
 }
 await docker('exec',dest,'mkdir',target)
 await docker('exec',dest,'git','init','-q','-b',branch,target)
 await pipe(['exec',source,'sh','-ec','cd "$1"; { echo "$2"; git ls-tree -r -t --full-tree --format="%(objectname)" "$2"; git rev-parse "$2^{tree}"; } | git pack-objects --stdout','sh',repo,head],
 ['exec','-i',dest,'git','-C',target,'index-pack','--stdin'])
 await docker('exec',dest,'sh','-ec','cd "$1"; echo "$2" >.git/shallow; git update-ref HEAD "$2"; git restore --source=HEAD --staged --worktree .; git config user.name Pirten; git config user.email local@example.invalid; git fsck --no-dangling; test -z "$(git status --porcelain)"','sh',target,head)
}
const runtime=['codex-AGENTS.md','check_calls.py','skills/session-handoff/SKILL.md']
export function workerRules(slot){
 if(!/^[a-z][a-z0-9_-]{0,31}$/.test(slot))throw Error('invalid rule slot')
 const template=file=>readFileSync(new URL(file,import.meta.url),'utf8').replaceAll('\r\n','\n').replaceAll('{{SLOT}}',slot)
 const agents=template('./worker-AGENTS.md'),skill=template('./worker-SKILL.md')
 if(![agents,skill].every(s=>s.includes('HANDOFF-'+slot+'.md')&&s.includes('每轮'))||
    !skill.startsWith('---\nname: session-handoff\n'))throw Error('invalid worker rules')
 return {agents,skill,rulesHash:createHash('sha256').update(agents).update(skill).digest('hex')}
}
async function rules(source,dest,files=runtime){
 await pipe(['exec',source,'tar','-C','/opt/pirten-runtime','-cf','-',...files],
 ['exec','-i',dest,'tar','-C','/opt/pirten-runtime','--no-same-owner','-xf','-'])
}
export async function bootstrap(projects){
 const v=await create(vault,'vault','none')
 await docker('update','--restart','unless-stopped',v)
 await rules('pirten-devbox',v)
 await docker('exec',v,'mkdir','-p','-m','700','/plans')
 for(const [project,branch,head] of projects){
   await snapshot('pirten-devbox',v,project,branch,head)
   console.log(project,head)
 }
}
export async function initProject(project){
 checkProject(project,'main','0'.repeat(40))
 const v=await inspect(vault)
 const repo='/workspace/'+project
 await docker('exec',v,'sh','-ec','umask 077; mkdir "$1"; cd "$1"; git init -q -b main; printf "%s\\n" "HANDOFF*.md" ".env" ".env.*" "__pycache__/" ".pytest_cache/" "*.db" > .gitignore; git add .gitignore; git -c user.name=Pirten -c user.email=local@example.invalid commit -qm "Initialize isolated workspace"','sh',repo)
}
export async function savePlan(id,plan){
 if(!/^[a-f0-9]{64}$/.test(id))throw Error()
 await input(['exec','-i',await inspect(vault),'python3','-c',
 'import sys,os,tempfile;f=tempfile.NamedTemporaryFile(dir="/plans",delete=False); f.write(sys.stdin.buffer.read());f.close();os.replace(f.name,"/plans/"+sys.argv[1])',id],JSON.stringify(plan))
}
export async function loadPlan(id){
 if(!/^[a-f0-9]{64}$/.test(id))throw Error()
 return JSON.parse(await docker('exec',await inspect(vault),'cat','/plans/'+id))
}
export async function prepare(id,project,branch,head,task,network='bridge'){
 const v=await inspect(vault),loc=location(id,task.slot)
 const cached=task.cachedRust===true&&task.kit===rustKit
 const cid=await create(loc.name,id,network,cached)
 try{
   if(cached){
     if(!(await docker('exec',cid,'rustc','--version')).startsWith('rustc 1.63.0'))throw Error('compiler mismatch')
   }else if(task.kit)await (await import('./toolchain.mjs')).installToolchain(cid,task.kit)
   await rules(v,cid,['check_calls.py'])
   await snapshot(v,cid,project,branch,head,undefined,task.prior)
   const templates=workerRules(task.slot)
   const payload={...loc,...templates,project,head,prior:task.prior,provider:task.provider||"free",owned_files:task.owned_files,reviewOnly:!!task.reviewOnly,providerError:readFileSync(new URL('./provider_error.py',import.meta.url),'utf8'),budget:readFileSync(new URL('./budget.py',import.meta.url),'utf8'),contentSafety:readFileSync(new URL('./content_safety.py',import.meta.url),'utf8'),runner:readFileSync(new URL("./slot.sh",import.meta.url),"utf8"),handoff:task.handoff,prompt:task.prompt}
   const configDigest=await input(['exec','-i',cid,'python3','-c',readFileSync(new URL('./prepare.py',import.meta.url),'utf8')],JSON.stringify(payload))
   if(!/^[a-f0-9]{64}$/.test(configDigest))throw Error('invalid config receipt')
   if(task.draft){
     const {restoreDraft}=await import('./draft.mjs')
     const {unsafe}=await import('./core.mjs')
     await restoreDraft(task.draft,task.owned_files,cid,loc.dir,unsafe)
   }
   return {...loc,cid,configDigest,rulesHash:templates.rulesHash}
 }catch(e){await docker('stop','-t','2',cid).catch(()=>{});throw e}
}
export async function execute(loc,id,account,provider,io={}){
 const inspectSlot=io.inspect||inspect,launch=io.launch||exec,wait=io.wait||waitForExit
 try{await inspectSlot(loc.cid,id,'bridge')}
 catch(e){return {exit:125,timedOut:false,error:fault(e,'isolation')}}
 const pwsh=join(homedir(),'.cache/codex-runtimes/codex-primary-runtime/dependencies/native/powershell/pwsh.exe')
 try{
   const args=['-NoProfile','-NonInteractive','-File',join(import.meta.dirname,'isolated-run.ps1'),loc.cid,loc.key,loc.slot,account,provider]
   if(io.secondPass){
     const {commit,calls}=io.secondPass
     if(!/^[a-f0-9]{40}$/.test(commit)||!/^[a-f0-9]{64}$/.test(loc.configDigest)||!Number.isSafeInteger(calls)||calls<1||calls>=18)throw Error('review metadata')
     const result=await launch(pwsh,[...args,'-ReviewCommit',commit,'-ExpectedConfig',loc.configDigest,'-FirstCalls',String(calls)],{...options,timeout:780000})
     const exit=String(result.stdout).trim().match(/^REVIEW_EXIT=(\d{1,3})$/)
     if(!exit)throw Error('review receipt')
     return {exit:Number(exit[1]),timedOut:exit[1]==='124',error:exit[1]==='126'?'review_unverified':null}
   }
   await launch(pwsh,args,{...options,timeout:2160000})
 }
 catch(e){return {exit:125,timedOut:false,error:fault(e,'launch')}}
 return wait(loc.cid,loc.tmp,io)
}
export async function waitForExit(cid,tmp,io={}){
 const timeoutMs=io.exitTimeoutMs??2160000
 const seconds=Math.max(1,Math.ceil(timeoutMs/1000))
 const args=['exec',cid,'sh','-ec','for i in $(seq 1 '+seconds+'); do if test -s "$1/exit.code"; then cat "$1/exit.code"; exit 0; fi; sleep 1; done; exit 124','sh',tmp]
 const run=io.docker||(async(...args)=>(await exec('docker.exe',args,{...options,timeout:timeoutMs+5000})).stdout.trim())
 let code
 try{code=String(await run(...args)).trim()}
 catch(error){
   if(error?.code===124)return {exit:125,timedOut:true,error:'exit_wait_timeout'}
   return {exit:125,timedOut:false,error:'exit_wait_failed'}
 }
 return /^\d{1,3}$/.test(code)?{exit:Number(code),timedOut:false,error:null}:{exit:125,timedOut:false,error:'invalid_exit_record'}
}

export async function catalog(){
 const v=await inspect(vault)
 const code=`from pathlib import Path
import subprocess,json,re
rows=[]
for path in sorted(Path('/workspace').iterdir()):
 if not re.fullmatch('[a-z][a-z0-9-]{0,39}',path.name):continue
 def git(*args):
  return subprocess.check_output(['git','--no-optional-locks','-C',str(path),*args],stderr=subprocess.DEVNULL).decode().strip()
 try:
  branch=git('branch','--show-current')
  head=git('rev-parse','HEAD')
  clean=not git('status','--porcelain')
  rows.append(dict(project=path.name,branch=branch,head=head,clean=clean,valid=git('rev-parse','--show-toplevel')==str(path)))
 except Exception:
  rows.append(dict(project=path.name,valid=False))
print(json.dumps(rows))`
 return JSON.parse(await docker('exec',v,'python3','-c',code))
}

export async function archiveSlot(cid,id,slot,project,commit){
 const v=await inspect(vault)
 const loc=location(id,slot)
 const parent='/audit/'+id
 await docker('exec',v,'mkdir','-p','-m','700',parent)
 await snapshot(cid,v,project,'main',commit,parent+'/'+loc.slot)
}
export async function forkSlot(project,id,slot,commit){
 checkProject(project,'main',commit)
 const v=await inspect(vault),loc=location(id,slot)
 const origin='/audit/'+id+'/'+loc.slot
 const dest='/workspace/'+project
 if(await docker('exec',v,'git','-C',origin,'rev-parse','HEAD')!==commit)throw Error('audit mismatch')
 await docker('exec',v,'mkdir',dest)
 await docker('exec',v,'git','clone','--no-local','--depth','1','--no-tags',origin,dest)
 await docker('exec',v,'git','-C',dest,'remote','remove','origin')
 if(await docker('exec',v,'git','-C',dest,'rev-parse','HEAD')!==commit)throw Error('fork mismatch')
}
