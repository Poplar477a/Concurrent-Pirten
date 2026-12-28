import {execFile,spawn} from 'node:child_process'
import {promisify} from 'node:util'
import {pipeline} from 'node:stream/promises'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {homedir} from 'node:os'
const exec=promisify(execFile)
const image='sha256:c661e45652267576b373c3af91daa5a28dfec5fd7c9d3b503e50c42383b15717'
export const vault='pirten-vault-v2'
const label='pirten.workspace.v2'
const options={windowsHide:true,timeout:120000,maxBuffer:2e6}
export async function docker(...args){return (await exec('docker.exe',args,options)).stdout.trim()}
async function input(args,data){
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
export function verify(info,owner,network){
 if(info.owner!==owner||info.image!==image||info.mounts!==0||info.privileged||info.pid||info.network!==network||
 info.add?.some(x=>!['CHOWN','FOWNER','DAC_OVERRIDE','SETGID','SETUID','FSETID'].includes(x.replace(/^CAP_/,'')))||
 !info.drop?.includes('ALL')||!info.opts?.includes('no-new-privileges')||!info.running||!(/^[0-9a-f]{64}$/.test(info.id)))throw Error('isolation check failed')
 return info.id
}
export async function inspect(name,owner='vault',network='none'){
 const raw=await docker('inspect','--type','container','--format',
  '{{.Id}}|{{.Image}}|{{index .Config.Labels "pirten.workspace.v2"}}|{{len .Mounts}}|{{.HostConfig.Privileged}}|{{.HostConfig.PidMode}}|{{.HostConfig.NetworkMode}}|{{json .HostConfig.CapDrop}}|{{json .HostConfig.SecurityOpt}}|{{.State.Running}}|{{json .HostConfig.CapAdd}}',name)
 const [id,img,o,n,priv,pid,net,drop,opts,run,add]=raw.split('|')
 return verify({id,image:img,owner:o,mounts:Number(n),privileged:priv!=='false',pid,network:net,add:JSON.parse(add),drop:JSON.parse(drop),opts:JSON.parse(opts),running:run==='true'},owner,network)
}
export async function create(name,owner,net){

 const id=await docker('run','-d','--name',name,'--label',label+'='+owner,'--user','0:0','--network',net,
 '--cap-drop','ALL',...(owner.startsWith('source-')?['--memory','1g']:net==='bridge'?['CHOWN','FOWNER','DAC_OVERRIDE','SETGID','SETUID','FSETID'].flatMap(c=>['--cap-add',c]):[]),'--security-opt','no-new-privileges','--pids-limit','512','--init',
 '--entrypoint','sleep',image,'infinity')
 try{
   await inspect(id,owner,net)
   await docker('exec','-w','/',id,'sh','-ec','rmdir /workspace; mkdir -m 700 /workspace')
 }catch(e){await docker('stop','-t','2',id).catch(()=>{});throw e}
 return id
}
async function pipe(from,to){
 const child=args=>spawn('docker.exe',args,{windowsHide:true,stdio:['pipe','pipe','ignore'],timeout:120000})
 const a=child(from),b=child(to)
 a.stdin.end();b.stdout.resume()
 const done=p=>new Promise((yes,no)=>{p.on('error',no);p.on('close',code=>code===0?yes():no(Error('copy failed')))})
 await Promise.all([done(a),done(b),pipeline(a.stdout,b.stdin)])
}
export function checkProject(project,branch,head){
 if(!/^[a-z][a-z0-9-]{0,39}$/.test(project)||!['main','v4-archive-pilot'].includes(branch)||!(/^[a-f0-9]{40}$/.test(head)))throw Error('invalid workspace')
}
// Transfer only the pinned commit, tree and blobs, without remotes, Git config or prior history.
export async function snapshot(source,dest,project,branch,head,output){
 checkProject(project,branch,head)
 const repo='/workspace/'+project,target=output||repo
 await docker('exec',dest,'mkdir',target)
 await docker('exec',dest,'git','init','-q','-b',branch,target)
 await pipe(['exec',source,'sh','-ec','cd "$1"; { echo "$2"; git ls-tree -r -t --full-tree --format="%(objectname)" "$2"; git rev-parse "$2^{tree}"; } | git pack-objects --stdout','sh',repo,head],
 ['exec','-i',dest,'git','-C',target,'index-pack','--stdin'])
 await docker('exec',dest,'sh','-ec','cd "$1"; echo "$2" >.git/shallow; git update-ref HEAD "$2"; git restore --source=HEAD --staged --worktree .; git config user.name Pirten; git config user.email local@example.invalid; git fsck --no-dangling; test -z "$(git status --porcelain)"','sh',target,head)
}
const runtime=['codex-AGENTS.md','check_calls.py','skills/session-handoff/SKILL.md']
async function rules(source,dest){
 await pipe(['exec',source,'tar','-C','/opt/pirten-runtime','-cf','-',...runtime],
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
 const cid=await create(loc.name,id,network)
 try{
   await rules(v,cid)
   await snapshot(v,cid,project,branch,head)
   const payload={...loc,project,head,provider:task.provider||"free",owned_files:task.owned_files,reviewOnly:!!task.reviewOnly,runner:readFileSync(new URL("./slot.sh",import.meta.url),"utf8"),handoff:task.handoff,prompt:task.prompt}
   await input(['exec','-i',cid,'python3','-c',readFileSync(new URL('./prepare.py',import.meta.url),'utf8')],JSON.stringify(payload))
   return {...loc,cid}
 }catch(e){await docker('stop','-t','2',cid).catch(()=>{});throw e}
}
export async function execute(loc,id,account,provider,io={}){
 const inspectSlot=io.inspect||inspect,launch=io.launch||exec,wait=io.wait||waitForExit
 try{await inspectSlot(loc.cid,id,'bridge')}
 catch{return {exit:125,timedOut:false,error:'isolation_check_failed'}}
 const pwsh=join(homedir(),'.cache/codex-runtimes/codex-primary-runtime/dependencies/native/powershell/pwsh.exe')
 try{await launch(pwsh,['-NoProfile','-NonInteractive','-File',join(import.meta.dirname,'isolated-run.ps1'),loc.cid,loc.key,loc.slot,account,provider],{...options,timeout:2160000})}
 catch{return {exit:125,timedOut:false,error:'launch_failed'}}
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
