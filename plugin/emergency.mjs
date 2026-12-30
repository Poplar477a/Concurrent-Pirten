import fs from 'node:fs'
import {join} from 'node:path'
import {homedir} from 'node:os'
import {randomBytes,createHash} from 'node:crypto'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {location,docker,input,loadPlan,images} from './isolation.mjs'
import {cooldown} from './lifecycle.mjs'
import {policy,seats,validId} from './limits.mjs'
import {fail,redact} from './safety.mjs'
import {digest,rememberSession} from './core.mjs'
import {readJsonState} from './state.mjs'
import {sealedExpiry} from './session-policy.mjs'
import {readSidecar,writeSidecar,validBatch,validSlot} from './sidecar.mjs'

const exec=promisify(execFile)
const defaultState=join(homedir(),'.dsh/state/pirten')
const terminal=new Set(['done','failed','interrupted'])
const activePhase=phase=>phase==='reserved'||phase==='launched'
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))
const sha256=text=>createHash('sha256').update(text).digest('hex')
const safeJson=path=>{try{return JSON.parse(fs.readFileSync(path,'utf8'))}catch{return null}}

function packagedBudgetHash(){
 try{return sha256(fs.readFileSync(new URL('./budget.py',import.meta.url)))}catch{return null}
}
const budgetHash=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value)?value:null
function governorInfo(packaged,container){
 const packagedBudgetSha256=budgetHash(packaged),containerBudgetSha256=budgetHash(container)
 const governorMatches=packagedBudgetSha256!==null&&packagedBudgetSha256===containerBudgetSha256
 const governorNote=governorMatches?null:
  (packagedBudgetSha256&&containerBudgetSha256?'容器预算脚本与插件不同，可能是旧版。':'预算脚本摘要不全，无法核对版本。')+
  '阶段阈值以容器内脚本为准，不自动替换。'
 return {packagedBudgetSha256,containerBudgetSha256,governorMatches,governorNote}
}

// ---------------------------------------------------------------------------
// Sealed problem inventory (state snapshot; container verification is separate)
// ---------------------------------------------------------------------------
export function sealedIssues(metrics,exit){
 const m=metrics||{},issues=[]
 if(m.sealed!==true)issues.push('not_sealed')
 if(m.released===true)issues.push('released')
 if(!m.archived)issues.push('not_archived')
 if(m.gitAudit==='review')issues.push('audit_review')
 else if(m.gitAudit!=='verified')issues.push('git_unverified')
 if(exit!==0)issues.push('nonzero_exit')
 if(m.error?.code)issues.push('error:'+m.error.code)
 if(m.streamFailure)issues.push('stream:'+m.streamFailure)
 if(!Number.isInteger(m.calls)||m.calls<18)issues.push('below_18')
 if(m.uncommitted===true||(m.dirtyCount||0)>0)issues.push('dirty')
 if(m.outside>0)issues.push('outside_ownership')
 if(m.flags?.includes('stream_interrupted')&&!m.streamFailure)issues.push('stream_interrupted')
 return [...new Set(issues)]
}
export function resolveBatch(state,prefix){
 if(typeof prefix!=='string'||!/^[a-f0-9]{6,64}$/.test(prefix))fail('INVALID_BATCH','请输入 6 至 64 位十六进制批次前缀')
 if(!fs.existsSync(state))fail('BATCH_NOT_FOUND','状态目录不存在')
 const ids=fs.readdirSync(state).filter(name=>/^[a-f0-9]{64}$/.test(name)&&name.startsWith(prefix))
 if(ids.length!==1)fail(ids.length?'AMBIGUOUS_BATCH':'BATCH_NOT_FOUND',ids.length?'请输入更长的唯一批次前缀':'没有匹配的已登记批次')
 return ids[0]
}
export function listEmergency({state=defaultState,batch,includeReleased=false}={}){
 const ids=batch?[resolveBatch(state,batch)]:fs.existsSync(state)?fs.readdirSync(state).filter(name=>/^[a-f0-9]{64}$/.test(name)):[]
 const latest=new Map()
 for(const record of listRecords(state)){const key=record.batch+'|'+record.slot;if(!latest.has(key))latest.set(key,record)}
 const items=[]
 for(const id of ids){
   const dir=join(state,id),plan=safeJson(join(dir,'plan.json')),outcome=safeJson(join(dir,'outcome.json'))
   if(!plan||plan.version!==2||!plan.w||!Array.isArray(plan.w.tasks))continue
   const updated=fs.statSync(join(dir,'plan.json')).mtimeMs
   for(const task of plan.w.tasks){
     const slot=task.slot
     if(!/^[a-z][a-z0-9_-]{0,31}$/.test(slot))continue
     const final=safeJson(join(dir,slot+'.final'))
     if(!final?.metrics||final.metrics.sealed!==true)continue
     const issues=sealedIssues(final.metrics,final.result?.exit)
     if(!issues.some(issue=>issue!=='released'))continue
     if(final.metrics.released===true&&!includeReleased)continue
     const loc=location(id,slot),last=latest.get(id+'|'+slot)
     items.push({batch:id.slice(0,12),batchId:id,slot,state:outcome?.status??'unknown',pause:outcome?.pause?.reason??null,
       lastEmergency:last?{runId:last.runId,phase:last.phase,exit:last.exit??null,callsBefore:last.callsBefore??null,
         callsAfter:last.callsAfter??null,commitAfter:last.commitAfter??null,outside:last.outsideFiles?.length??0,
         sessionPreserved:last.sessionPreserved??null,updatedAt:last.updatedAt??last.finishedAt??null}:null,
       account:plan.account??null,supported:validId(plan.account),exit:final.result?.exit??null,calls:final.metrics.calls??null,peakInput:final.metrics.peakInput??null,
       commit:(final.metrics.commit||'').slice(0,12)||null,gitAudit:final.metrics.gitAudit??null,archived:!!final.metrics.archived,
       released:!!final.metrics.released,flags:final.metrics.flags||[],issues,container:loc.name,workdir:loc.dir,updated})
   }
 }
 items.sort((a,b)=>b.updated-a.updated||a.batch.localeCompare(b.batch)||a.slot.localeCompare(b.slot,undefined,{numeric:true}))
 return {ok:true,count:items.length,items,batch:batch?items[0]?.batchId??null:null}
}
// Keep the legacy name used by earlier notes.
export const emergencyList=listEmergency

// ---------------------------------------------------------------------------
// Prompt and pure validation helpers
// ---------------------------------------------------------------------------
export function validatePrompt(prompt){
 if(typeof prompt!=='string')fail('INVALID_PROMPT','续问必须是文本')
 const text=prompt.replace(/\r\n/g,'\n').trim()
 if(text.length<8)fail('INVALID_PROMPT','续问过短')
 if(text.length>8000)fail('INVALID_PROMPT','续问不能超过 8000 字')
 if(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text))fail('INVALID_PROMPT','续问包含控制字符')
 return text
}
export function buildEmergencyPrompt({slot,task,acceptance,files,calls,peak,issues=[],governorNote}){
 if(!/^[a-z][a-z0-9_-]{0,31}$/.test(slot))fail('INVALID_SLOT','无效槽位')
 const issueText=issues.filter(x=>!['below_18','not_sealed'].includes(x)).join('、')||'响应流中断或审计未通过'
 const goal=String(task||'').split('\n请先核对现有源码、测试入口与实际依赖')[0].trim().slice(0,1200)
 return [
  '【封存会话紧急修复 · 同一会话续问】',
  '上一轮执行在累计 '+calls+' 次调用'+(Number.isInteger(peak)?'、输入峰值 '+peak:'')+'后异常结束（'+issueText+'），原任务尚未完成。请直接在本会话内继续，不新建会话，不改写会话身份。',
  '',
  '原任务目标：'+(goal||'按 HANDOFF-'+slot+'.md 与 assignment.txt 中的原任务书执行。'),
  '独占文件范围：'+(files||[]).join(', '),
  '验收标准：'+acceptance,
  '',
  '推进步骤：',
  '1. 先读 HANDOFF-'+slot+'.md 与 "$TMPDIR/assignment.txt" 核对原任务书和验收标准，再运行 git status --short、git diff --stat、git log -5 --oneline 核对当前工作树与已有成果。',
  '2. 说明上轮中断时进行到哪一步，然后继续完成原任务：只在上述独占文件清单内新增或修改文件，不触碰其他文件，不联网安装依赖，不创建未列入清单的共享文件。',
  '3. 为正常路径、边界输入和异常输入补齐离线测试，在仓库根运行原任务书指定的验收命令，记录真实命令与结果。每轮修改后及大型测试前运行 python3 /opt/pirten-runtime/check_calls.py 核对真实调用次数。',
  '4. 清理 __pycache__ 等临时产物，只对通过验证的独占文件执行 scoped git commit（不改写已有提交、不操作远程仓库），并核对 git status 与提交内容。',
  '5. 将 HANDOFF-'+slot+'.md 改写为真实的五节交接（当前目标与验收标准、具体文件与符号、测试命令与真实结果、未完成事项与下一步、关键约束与已排雷结论），写明本会话累计调用次数。',
  '',
  '节奏与边界：本会话累计调用目标 18 至 67 次真实调用（当前 '+calls+' 次）。'+
  (governorNote||'52 次或 140K 限制输出，60 次或 160K 开始收尾，68 次或 180K 立即交接，75 次或 210K 只做 Git 收尾，86 次或 225K 保护停机。')+
  '不要空调用、拆命令刷数、重复读文件或虚构结果；确有余下的验收缺口就在授权范围内继续补齐，完成且无缺口时如实汇报并结束。'
 ].join('\n')
}
export function parseDirty(text){
 return String(text||'').split(/\r?\n/).filter(Boolean).map(line=>{
  let path=line.length>3?line.slice(3):line
  const arrow=path.indexOf(' -> ')
  if(arrow!==-1)path=path.slice(arrow+4)
  if(path.startsWith('"')&&path.endsWith('"')){try{path=JSON.parse(path)}catch{}}
  return path
 })
}
export function allowedFile(owned,path){
 const b=String(path).normalize('NFKC').toLowerCase().replace(/^\.\//,'')
 return owned.some(item=>{
  const a=String(item).normalize('NFKC').toLowerCase().replace(/^\.\//,'').replace(/\/+$/,'')
  return a===b||b.startsWith(a+'/')
 })
}
function checkRecovery(state,account,metrics){
 if(cooldown(state,account)>0)fail('RATE_LIMITED','账号仍在暂停或限流等待期')
 if(['REVIEW_REQUIRED','SESSION_LIMIT','MODEL_MISMATCH'].includes(metrics.providerFailure?.code))
  fail('REPAIR_NOT_ALLOWED','当前会话需要复核或交接，不能原地补发')
}

export function validateSlotRead(read,{metrics,loc,owned,base,expectedHead,range}){
 if(!read||read.ok!==true)fail('SLOT_READ_FAILED','无法读取封存槽位现场')
 if(!read.runtime?.budget||!read.runtime?.assignment||!read.hooks||!read.config)fail('RUNTIME_INCONSISTENT','封存槽位运行文件缺失或被替换')
 if(read.sessionFiles!==1)fail('SESSION_COUNT','封存会话文件数量不是 1')
 const session=read.session
 if(!session||session.metaType!=='session_meta'||session.metaId!==session.id||session.cwd!==loc.dir)
  fail('SESSION_MISMATCH','封存会话归属与工作槽不一致')
 if(!Number.isInteger(session.calls)||session.calls<(metrics.calls??0))
  fail('SESSION_MISMATCH','会话记录中的调用数低于封存记录，无法确认是同一会话')
 if(session.calls>=68||read.budget?.peak>=180000||metrics.peakInput>=180000)
  fail('REPAIR_NOT_ALLOWED','已到交接阈值，请在新会话继续')
 if(!/^[a-f0-9]{40}$/.test(read.head||''))fail('GIT_INVALID','封存工作树 HEAD 无法读取')
 if(!range||!Number.isInteger(range.count))fail('BASE_MISMATCH','封存工作树与基线提交无法关联')
 const dirtyFiles=parseDirty(read.dirty)
 const changedFromBase=range.names
 const outside=[...new Set([...changedFromBase,...dirtyFiles])].filter(file=>!allowedFile(owned,file))
 if(outside.length)fail('OUTSIDE_OWNERSHIP','封存会话存在独占范围外改动：'+outside.slice(0,5).join(', '))
 return {sessionId:session.id,calls:session.calls,head:read.head,dirtyFiles,changedFromBase,outside,
  recordStale:read.head!==expectedHead,handoff:read.handoff||null,budget:read.budget??null}
}

// ---------------------------------------------------------------------------
// Container and slot evidence
// ---------------------------------------------------------------------------
export async function sealedContainer(id,slot,{run=docker,state=defaultState}={}){
 const loc=location(id,slot)
 let raw
 try{
  raw=await run('inspect','--type','container','--format',
   '{{.Id}}|{{.Name}}|{{.State.Status}}|{{.Config.Image}}|{{index .Config.Labels "pirten.workspace.v2"}}|{{len .Mounts}}|{{.HostConfig.Privileged}}|{{.HostConfig.NetworkMode}}|{{json .HostConfig.CapDrop}}|{{json .HostConfig.SecurityOpt}}|{{json .HostConfig.CapAdd}}',loc.name)
 }catch{fail('SEALED_CONTAINER_MISSING','封存容器不存在或不可读')}
 const parts=String(raw).split('|')
 if(parts.length!==11)fail('CONTAINER_MISMATCH','容器元数据格式异常')
 const [cid,name,status,image,owner,mounts,privileged,network,dropRaw,optsRaw,addRaw]=parts
 if(!/^[a-f0-9]{64}$/.test(cid)||name!=='/'+loc.name||owner!==id||mounts!=='0'||privileged!=='false'||network!=='bridge')
  fail('CONTAINER_MISMATCH','容器归属或隔离参数不一致')
 if(image!==images.base&&image!==images.rust)fail('CONTAINER_MISMATCH','容器镜像不在隔离白名单')
 let drop,opts,add
 try{drop=JSON.parse(dropRaw);opts=JSON.parse(optsRaw);add=JSON.parse(addRaw)}catch{fail('CONTAINER_MISMATCH','容器安全参数不可解析')}
 if(!Array.isArray(drop)||!drop.includes('ALL')||!Array.isArray(opts)||!opts.includes('no-new-privileges')||
    !Array.isArray(add)||add.some(item=>!['CHOWN','FOWNER','DAC_OVERRIDE','SETGID','SETUID','FSETID'].includes(String(item).replace(/^CAP_/,''))))
  fail('CONTAINER_MISMATCH','容器安全参数不一致')
 const prepared=safeJson(join(state,id,slot+'.prepared'))
 if(!prepared||prepared.cid!==cid)fail('EVIDENCE_MISSING','缺少工作槽容器凭据或容器身份不一致')
 const live=safeJson(join(state,id,slot+'.live'))
 if(live?.cid&&live.cid!==cid)fail('CONTAINER_MISMATCH','运行记录中的容器身份不一致')
 if(!['exited','created'].includes(status))fail(status==='running'?'CONTAINER_RUNNING':'CONTAINER_STATE','封存容器当前状态不允许启动')
 return {cid,loc,status,name:loc.name,image}
}
const slotReader=String.raw`import json,re,sys,subprocess,hashlib,os,stat
from pathlib import Path
home=Path(sys.argv[1]); work=Path(sys.argv[2]); tmp=Path(sys.argv[3]); rid=sys.argv[4] or ''; slot=sys.argv[5]
out={'ok':True}
def git(*args):
    p=subprocess.run(['git','--no-optional-locks','-C',str(work),*args],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True)
    return p.stdout.strip() if p.returncode==0 else ''
files=sorted((home/'sessions').rglob('*.jsonl')) if (home/'sessions').is_dir() else []
out['sessionFiles']=len(files)
if len(files)==1:
    f=files[0]
    m=re.fullmatch(r'rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl', f.name)
    if m:
        sid=m.group(1); calls=0; bad=0; first=''
        with f.open(encoding='utf-8',errors='replace') as stream:
            for i,line in enumerate(stream):
                if i==0: first=line[:200000]
                if '"token_usage_record"' in line:
                    try:
                        if json.loads(line).get('type')=='token_usage_record': calls+=1
                    except Exception: bad+=1
        try:
            meta=json.loads(first); payload=meta.get('payload') or {}
            out['session']={'id':sid,'metaId':payload.get('id'),'cwd':payload.get('cwd'),'metaType':meta.get('type'),'calls':calls,'malformed':bad}
        except Exception:
            out['session']={'id':sid,'metaId':None,'cwd':None,'metaType':None,'calls':calls,'malformed':bad}
if rid:
    out['markers']={}
    for name in ('start','exit','end'):
        q=tmp/('emergency-'+rid+'.'+name)
        try:
            if q.is_symlink() or not q.is_file(): continue
            out['markers'][name]=q.read_text(encoding='utf-8',errors='replace').strip()[:64]
        except Exception: pass
    alive=False
    for proc in Path('/proc').iterdir():
        if not proc.name.isdigit(): continue
        try:
            cmd=(proc/'cmdline').read_bytes().decode('utf-8','replace').replace('\0',' ')
        except Exception: continue
        if ('/emergency-'+rid+'.sh') in cmd:
            alive=True; break
        if 'budget.py run codex' in cmd:
            try:
                env=(proc/'environ').read_bytes().decode('utf-8','replace')
                if ('TMPDIR='+str(tmp)) in env:
                    alive=True; break
            except Exception: pass
    out['runnerAlive']=alive
b=tmp/'budget.json'
if b.is_file() and not b.is_symlink():
    try: out['budget']=json.loads(b.read_text(encoding='utf-8'))
    except Exception: out['budget']='invalid'
out['head']=git('rev-parse','HEAD')
out['dirty']=git('status','--porcelain=v1','--untracked-files=all')[:65536]
runtime=out['runtime']={'budget':False,'budgetSha256':None,'assignment':(tmp/'assignment.txt').is_file() and not (tmp/'assignment.txt').is_symlink()}
try:
    governor=tmp/'budget.py'
    info=governor.lstat()
    runtime['budget']=stat.S_ISREG(info.st_mode)
    limit=1024*1024
    if runtime['budget'] and info.st_size<=limit:
        with open(governor,'rb',opener=lambda path,flags: os.open(path,flags|os.O_NOFOLLOW|os.O_NONBLOCK)) as stream:
            current=os.fstat(stream.fileno())
            if os.path.samestat(info,current) and stat.S_ISREG(current.st_mode) and current.st_size<=limit:
                data=stream.read(limit+1)
                if len(data)==current.st_size:
                    runtime['budgetSha256']=hashlib.sha256(data).hexdigest()
except OSError:
    pass
out['hooks']=(home/'hooks.json').is_file() and not (home/'hooks.json').is_symlink()
out['config']=(home/'config.toml').is_file() and not (home/'config.toml').is_symlink()
h=work/('HANDOFF-'+slot+'.md')
try:
    if h.is_file() and not h.is_symlink() and h.stat().st_size<=262144:
        data=h.read_bytes()
        out['handoff']={'exists':True,'bytes':len(data),'sha256':hashlib.sha256(data).hexdigest(),'sections':sum(1 for line in data.decode('utf-8','replace').splitlines() if line.startswith('## '))}
    else:
        out['handoff']={'exists':False,'bytes':0,'sha256':None,'sections':0}
except Exception:
    out['handoff']={'exists':False,'bytes':0,'sha256':None,'sections':0}
print(json.dumps(out))`
async function readSlot(cid,loc,slot,runId,run=docker){
 try{return JSON.parse(await run('exec',cid,'python3','-I','-B','-c',slotReader,loc.home,loc.dir,loc.tmp,runId||'',slot))}
 catch(failure){fail('SLOT_READ_FAILED','无法读取封存槽位现场')}
}
export async function gitRange(cid,loc,from,to='HEAD',run=docker){
 if(!/^[a-f0-9]{40}$/.test(from||'')||!(to==='HEAD'||/^[a-f0-9]{7,40}$/.test(to||'')))fail('INVALID_REF','提交范围无效')
 if(from===to)return {count:0,names:[]}
 let raw
 try{raw=await run('exec',cid,'git','-C',loc.dir,'rev-list','--count',from+'..'+to)}
 catch{fail('BASE_MISMATCH','封存工作树与基线提交无法关联')}
 const count=Number(raw)
 if(!Number.isInteger(count)||count<0)fail('BASE_MISMATCH','封存工作树与基线提交无法关联')
 const namesRaw=await run('exec',cid,'git','-C',loc.dir,'diff','--name-only',from+'..'+to)
 return {count,names:namesRaw?String(namesRaw).split(/\r?\n/).filter(Boolean):[]}
}
export async function verifiedPlan(id,loader){
 let info
 try{info=await loader(id)}catch{fail('PLAN_UNAVAILABLE','无法读取隔离计划，确认隔离库可用')}
 if(!info||digest(info.w,info.head,info.scope)!==id)fail('PLAN_MISMATCH','隔离计划校验失败')
 return info
}
function recoveryExpiry(state,id,slot,metrics){
 let until
 try{
  const repairs=listRecords(state).filter(record=>record.batch===id&&record.slot===slot)
  until=sealedExpiry(metrics,repairs,Math.ceil(fs.lstatSync(join(state,id,slot+'.final')).mtimeMs))
 }catch{fail('RETENTION_EVIDENCE','无法核验封存期限，保留现场')}
 if(until===null)fail('EMERGENCY_BUSY','该槽位尚在运行或有未结束的修复记录')
 if(Date.now()>=until)fail('SESSION_EXPIRED','封存会话已超过 6 小时保留期，无法原地续跑')
 return until
}
async function loadTarget(state,batch,slot,deps={}){
 if(!/^[a-z][a-z0-9_-]{0,31}$/.test(slot||''))fail('INVALID_SLOT','无效槽位')
 const id=resolveBatch(state,batch)
 const planFile=safeJson(join(state,id,'plan.json'))
 if(!planFile||planFile.version!==2)fail('UNSUPPORTED_BATCH','仅支持隔离版本 2 的封存批次')
 const final=safeJson(join(state,id,slot+'.final'))
 if(!final?.metrics)fail('TARGET_NOT_FOUND','该槽位没有封存记录')
 const metrics=final.metrics
 if(metrics.sealed!==true)fail('NOT_SEALED','该槽位尚未封存')
 if(metrics.released===true||metrics.retiring)fail('SEALED_RELEASED','该槽位容器已释放或正在清理，无法原地续跑')
 const expiresAt=recoveryExpiry(state,id,slot,metrics)
 const plan=await verifiedPlan(id,deps.loadPlan||loadPlan)
 if(plan.head!==planFile.head)fail('PLAN_MISMATCH','批次基线与隔离计划不一致')
 const task=plan.w?.tasks?.find(item=>item.slot===slot)
 if(!task||!Array.isArray(task.owned_files)||!task.owned_files.length)fail('SLOT_NOT_FOUND','隔离计划中没有该槽位')
 const scope=plan.scope||{}
 const account=scope.account??planFile.account
 const provider=scope.provider??planFile.provider??({original:'free',developer:'ws'}[account])
 if(!validId(account)||!['free','ws'].includes(provider))fail('ACCOUNT_UNSUPPORTED','该批次的账户类型不支持原地续跑')
 if(scope.native!==true||scope.channel!=='pirten')fail('UNSUPPORTED_BATCH','仅支持原生隔离槽位')
 return {id,planFile,final,metrics,plan,task,account,provider,expiresAt,loc:location(id,slot),outcome:safeJson(join(state,id,'outcome.json'))}
}
function makeBackend(deps={}){
 const run=deps.docker||docker
 return {
  docker:run,
  input:deps.input||input,
  inspect:deps.inspectContainer||((id,slot,state)=>sealedContainer(id,slot,{run,state})),
  start:deps.start||(async name=>{await run('start',name)}),
  stop:deps.stop||(async name=>{try{await run('stop','-t','3',name)}catch{}}),
  status:deps.status||(async name=>{try{return await run('inspect','--type','container','--format','{{.State.Status}}',name)}catch{return 'missing'}}),
  readSlot:deps.readSlot||((cid,loc,slot,runId)=>readSlot(cid,loc,slot,runId,run)),
  gitRange:deps.gitRange||((cid,loc,from,to)=>gitRange(cid,loc,from,to,run)),
  launch:deps.launch||launchEmergency
 }
}
async function launchEmergency({cid,loc,slot,account,provider,runId,deps={}}){
 const pwsh=deps.pwsh||join(homedir(),'.cache/codex-runtimes/codex-primary-runtime/dependencies/native/powershell/pwsh.exe')
 const helper=join(import.meta.dirname,'emergency-run.ps1')
 try{
  await (deps.execFile||exec)(pwsh,['-NoProfile','-NonInteractive','-File',helper,
   '-ContainerId',cid,'-WorkspaceKey',loc.key,'-Slot',slot,'-Account',account,'-Provider',provider,'-RunId',runId],
   {windowsHide:true,timeout:45000})
 }catch(error){fail('LAUNCH_FAILED','无法启动封存会话续跑：'+redact(error.stderr||error.message).split('\n')[0])}
}
function runnerScript(loc,sid,runId){
 const tmp=loc.tmp,base='"$TMPDIR/emergency-'+runId+'"'
 return [
  '#!/bin/sh','umask 0077',
  'test "$TMPDIR" = "'+tmp+'" || exit 44',
  'cd "'+loc.dir+'" || exit 44',
  'test -s '+base+'.prompt || exit 44',
  'date +%s%3N > '+base+'.start',
  'timeout -k 15s 35m python3 -I -B "$TMPDIR/budget.py" run codex exec --effort high --dangerously-bypass-approvals-and-sandbox resume -o '+base+'.last_message '+sid+' - < '+base+'.prompt > '+base+'.out 2> '+base+'.err',
  'rc=$?',
  'printf \'%s\\n\' "$rc" > '+base+'.exit.tmp && mv '+base+'.exit.tmp '+base+'.exit',
  'date +%s%3N > '+base+'.end',
  'exit 0'
 ].join('\n')+'\n'
}

// ---------------------------------------------------------------------------
// Emergency record store and concurrency lock
// ---------------------------------------------------------------------------
const recordDir=state=>join(state,'emergency')
const recordPath=(state,runId)=>join(recordDir(state),runId+'.json')
function saveRecord(state,record){
 const dir=recordDir(state)
 fs.mkdirSync(dir,{recursive:true})
 const file=recordPath(state,record.runId),tmp=file+'.'+randomBytes(4).toString('hex')
 fs.writeFileSync(tmp,JSON.stringify(record),{flag:'wx'})
 fs.renameSync(tmp,file)
}
function loadRecord(state,runId){
 if(!/^[a-f0-9]{32}$/.test(runId||''))fail('INVALID_RUN','无效的修复记录编号')
 const record=safeJson(recordPath(state,runId))
 if(!record)fail('RUN_NOT_FOUND','没有找到对应的紧急修复记录')
 return record
}
export function listRecords(state=defaultState){
 const dir=recordDir(state)
 if(!fs.lstatSync(dir,{throwIfNoEntry:false})?.isDirectory())return []
 const rows=[]
 for(const entry of fs.readdirSync(dir,{withFileTypes:true})){
  if(!entry.isFile()||!/^[a-f0-9]{32}\.json$/.test(entry.name))continue
  const record=safeJson(join(dir,entry.name))
  if(record)rows.push(record)
 }
 return rows.sort((a,b)=>(b.createdAt||0)-(a.createdAt||0))
}
function activeRecords(state,now=Date.now()){
 return listRecords(state).filter(record=>activePhase(record.phase)&&now-(record.createdAt||0)<45*60*1000)
}
export async function withLock(state,fn){
 const dir=recordDir(state)
 fs.mkdirSync(dir,{recursive:true})
 const lock=join(dir,'.lock'),token=randomBytes(8).toString('hex'),start=Date.now()
 for(;;){
  try{
   const fd=fs.openSync(lock,'wx')
   try{fs.writeFileSync(fd,JSON.stringify({token,pid:process.pid,at:Date.now()}))}finally{fs.closeSync(fd)}
   break
  }catch(error){
   if(error.code!=='EEXIST')throw error
   try{if(Date.now()-fs.statSync(lock).mtimeMs>60000){fs.unlinkSync(lock);continue}}catch{}
   if(Date.now()-start>8000)fail('EMERGENCY_BUSY','紧急修复入口忙碌，请稍后重试')
   await sleep(60)
  }
 }
 try{return await fn()}
 finally{try{if(JSON.parse(fs.readFileSync(lock,'utf8')).token===token)fs.unlinkSync(lock)}catch{}}
}
export function occupied(state=defaultState,now=Date.now()){
 return seats(state).length+activeRecords(state,now).length
}
export function publicRecord(record){
 if(!record)return null
 const {ownedFiles,watcherPid,...view}=record
 return view
}
// ---------------------------------------------------------------------------
// Inspect and run entry points
// ---------------------------------------------------------------------------
export async function inspectEmergency(batch,slot,{state=defaultState,deps={}}={}){
 const target=await loadTarget(state,batch,slot,deps)
 const backend=makeBackend(deps)
 const {id,plan,metrics,final,task,account,provider,loc}=target
 const report={ok:true,action:'emergency-inspect',batch:id.slice(0,12),batchId:id,slot,account,provider,
  stateStatus:target.outcome?.status??'unknown',expiresAt:target.expiresAt,
  issues:sealedIssues(metrics,final.result?.exit),
  record:{calls:metrics.calls??null,peakInput:metrics.peakInput??null,exit:final.result?.exit??null,commit:metrics.commit??null,
   gitAudit:metrics.gitAudit??null,archived:!!metrics.archived,released:!!metrics.released,flags:metrics.flags||[],
   error:metrics.error?.code??null,streamFailure:metrics.streamFailure??null},
  container:{name:loc.name,status:'missing'},eligible:false}
 let containerBudgetSha256=null
 try{
  const container=await backend.inspect(id,slot,state)
  report.container={name:container.name,id:container.cid,status:container.status}
  if(container.status==='running')fail('CONTAINER_RUNNING','封存容器仍在运行')
  recoveryExpiry(state,id,slot,metrics)
  await backend.start(container.name)
  try{
   const read=await backend.readSlot(container.cid,container.loc,slot,'')
   containerBudgetSha256=read?.runtime?.budgetSha256
   const expectedHead=metrics.archived?metrics.commit:plan.head
   const range=await backend.gitRange(container.cid,container.loc,plan.head,read.head||'HEAD')
   const checked=validateSlotRead(read,{metrics,loc:container.loc,owned:task.owned_files,base:plan.head,expectedHead,range})
   report.session={id:checked.sessionId,calls:checked.calls}
   report.git={head:checked.head,expectedHead,recordStale:checked.recordStale,commitsFromBase:range.count,changedFromBase:checked.changedFromBase,dirtyFiles:checked.dirtyFiles}
   report.handoff=checked.handoff
   report.budgetStage=checked.budget?.stage??null
   checkRecovery(state,account,metrics)
   report.eligible=true
   report.blocked=null
  }finally{await backend.stop(container.name)}
 }catch(error){
  report.eligible=false
  report.blocked=error.code||'EMERGENCY_BLOCKED'
  report.detail=redact(error.message)
 }
 return {...report,...governorInfo(packagedBudgetHash(),containerBudgetSha256)}
}
export async function runEmergency({batch,slot,prompt,state=defaultState,deps={}}={}){
 const now=Date.now()
 const target=await loadTarget(state,batch,slot,deps)
 const backend=makeBackend(deps)
 const {id,plan,metrics,final,task,account,provider,loc}=target
 const defaultPrompt=governorNote=>buildEmergencyPrompt({slot,task:task.task,acceptance:task.acceptance,files:task.owned_files,
  calls:metrics.calls,peak:metrics.peakInput,issues:sealedIssues(metrics,final.result?.exit),governorNote})
 let text=prompt!=null?validatePrompt(prompt):defaultPrompt()
 const runId=randomBytes(16).toString('hex')
 let record,occupiedCount=0
 await withLock(state,async()=>{
  const latest=safeJson(join(state,id,slot+'.final'))?.metrics
  if(!latest?.sealed||latest.released||latest.retiring)fail('SEALED_RELEASED','封存会话已清理或正在清理')
  recoveryExpiry(state,id,slot,latest)
  checkRecovery(state,account,latest)
  const current=policy(state)
  const occupiedNow=seats(state).length+activeRecords(state,now).length
  if(occupiedNow>=current.limit)
   fail('EMERGENCY_BUSY','紧急修复并发已满（上限 '+current.limit+'，占用 '+occupiedNow+'），等待已有任务完成后再试')
  occupiedCount=occupiedNow+1
  record={runId,batch:id,batchShort:id.slice(0,12),slot,container:loc.name,workdir:loc.dir,account,provider,
   baseHead:plan.head,ownedFiles:task.owned_files,promptSha256:sha256(text),promptBytes:Buffer.byteLength(text),
   promptSource:prompt!=null?'operator':'default',phase:'reserved',createdAt:now,updatedAt:now,
   policy:{rev:current.rev,account:current.account,limit:current.limit,occupiedBefore:occupiedNow}}
  saveRecord(state,record)
 })
 let started=false,container
 try{
  container=await backend.inspect(id,slot,state)
  if(container.status==='running')fail('CONTAINER_RUNNING','封存容器仍在运行，等待其退出后再修复')
  await backend.start(container.name);started=true
  const read=await backend.readSlot(container.cid,container.loc,slot,runId)
  Object.assign(record,governorInfo(packagedBudgetHash(),read?.runtime?.budgetSha256))
  const expectedHead=metrics.archived?metrics.commit:plan.head
  const range=await backend.gitRange(container.cid,container.loc,plan.head,read.head||'HEAD')
  const checked=validateSlotRead(read,{metrics,loc:container.loc,owned:task.owned_files,base:plan.head,expectedHead,range})
  if(!await rememberSession(state,id,slot,checked.sessionId))fail('SESSION_ID_MISSING','会话 ID 未登记')
  record.sessionRecorded=true
  if(record.promptSource==='default'&&record.governorNote){
   text=defaultPrompt(record.governorNote)
   record.promptSha256=sha256(text)
   record.promptBytes=Buffer.byteLength(text)
  }
  const promptPath=loc.tmp+'/emergency-'+runId+'.prompt',runnerPath=loc.tmp+'/emergency-'+runId+'.sh'
  await backend.input(['exec','-i',container.cid,'sh','-ec','umask 077; set -C; cat > "$1"','sh',promptPath],text)
  await backend.input(['exec','-i',container.cid,'sh','-ec','umask 077; set -C; cat > "$1"','sh',runnerPath],runnerScript(loc,checked.sessionId,runId))
  await backend.launch({cid:container.cid,loc:container.loc,slot,account,provider,runId,deps})
  const launched={...record,phase:'launched',containerId:container.cid,startedAt:Date.now(),updatedAt:Date.now(),
   sessionId:checked.sessionId,callsBefore:checked.calls,peakBefore:Number.isInteger(read.budget?.peak)?read.budget.peak:metrics.peakInput??null,
   commitBefore:checked.head,headBefore:checked.head,dirtyBefore:checked.dirtyFiles.length,handoffBefore:checked.handoff,
   recordStale:checked.recordStale}
  saveRecord(state,launched)
  record=launched
  return {ok:true,action:'emergency-run',runId,...publicRecord(record),occupied:occupiedCount,busy:occupiedCount>=record.policy.limit}
 }catch(error){
  const failed={...record,phase:'failed',updatedAt:Date.now(),finishedAt:Date.now(),
   error:{code:error.code||'EMERGENCY_FAILED',message:redact(error.message)}}
  try{saveRecord(state,failed)}catch{}
  if(started&&container)await backend.stop(container.name).catch(()=>{})
  throw error
 }
}
export async function collectEmergency(runId,{state=defaultState,deps={}}={}){
 const backend=makeBackend(deps)
 return withLock(state,async()=>{
  let record=loadRecord(state,runId)
  if(terminal.has(record.phase))return record
  if(record.phase==='reserved')return record
  const status=await backend.status(record.container)
  if(status==='missing'){
   record={...record,phase:'interrupted',updatedAt:Date.now(),finishedAt:Date.now(),note:'container_missing'}
   saveRecord(state,record);return record
  }
  let started=false
  const wasRunning=status==='running'
  const loc=location(record.batch,record.slot),cid=record.containerId
  try{
   if(!wasRunning){await backend.start(record.container);started=true}
   const read=await backend.readSlot(cid,loc,record.slot,runId)
   const markers=read.markers||{}
   if(markers.end!==undefined&&markers.exit!==undefined&&/^\d{1,3}$/.test(markers.exit)){
    const exit=Number(markers.exit),afterHead=read.head
    const beforeHead=record.headBefore||record.baseHead
    const rangeBefore=await backend.gitRange(cid,loc,beforeHead,afterHead)
    const rangeBase=await backend.gitRange(cid,loc,record.baseHead,afterHead)
    const dirtyAfter=parseDirty(read.dirty)
    const owned=record.ownedFiles||[]
    const outside=[...new Set([...rangeBase.names,...dirtyAfter])].filter(file=>!allowedFile(owned,file))
    const callsAfter=Number.isInteger(read.session?.calls)?read.session.calls:(Number.isInteger(read.budget?.calls)?read.budget.calls:null)
    const peakAfter=Number.isInteger(read.budget?.peak)?read.budget.peak:null
    record={...record,phase:'done',updatedAt:Date.now(),finishedAt:Date.now(),exit,sessionIdAfter:read.session?.id??null,
     sessionFilesAfter:read.sessionFiles??null,sessionPreserved:read.sessionFiles===1&&read.session?.id===record.sessionId,
     callsAfter,peakAfter,budgetStage:read.budget?.stage??null,
     commitsAdded:rangeBefore.count,changedSinceBefore:rangeBefore.names,changedFromBase:rangeBase.names,
     dirtyAfter,outsideFiles:outside,commitAfter:afterHead,handoffAfter:read.handoff||null,
     handoffUpdated:record.handoffBefore?.sha256&&read.handoff?.sha256?record.handoffBefore.sha256!==read.handoff.sha256:null,
     startedAtMs:Number(markers.start)||null,endedAtMs:Number(markers.end)||null}
    await backend.stop(record.container);started=false
    saveRecord(state,record)
    if(record.exit===0&&record.sessionPreserved===true&&record.sessionFilesAfter===1&&
       Array.isArray(record.outsideFiles)&&record.outsideFiles.length===0){
     writeSidecar(state,record.batch,record.slot,{...record,peakBefore:record.peakBefore??undefined,
      handoffSha256:record.handoffAfter?.sha256??undefined,budgetStage:record.budgetStage??undefined})
    }
    return record
   }
   if(!wasRunning||read.runnerAlive===false){
    record={...record,phase:'interrupted',updatedAt:Date.now(),finishedAt:Date.now(),observedAt:Date.now(),
     callsObserved:Number.isInteger(read.session?.calls)?read.session.calls:(Number.isInteger(read.budget?.calls)?read.budget.calls:record.callsObserved??null),
     commitObserved:read.head||record.commitObserved||null,
     note:wasRunning?'runner_exited_without_receipt':'container_stopped_without_receipt'}
    await backend.stop(record.container);started=false
    saveRecord(state,record);return record
   }
   record={...record,updatedAt:Date.now(),observedAt:Date.now(),
    callsObserved:Number.isInteger(read.session?.calls)?read.session.calls:(Number.isInteger(read.budget?.calls)?read.budget.calls:null),
    peakObserved:Number.isInteger(read.budget?.peak)?read.budget.peak:null,commitObserved:read.head||null}
   saveRecord(state,record);return record
  }catch(error){
   if(started)await backend.stop(record.container).catch(()=>{})
   throw error
  }
 })
}
export async function watchEmergency(runId,{state=defaultState,intervalMs=5000,timeoutMs=2400000,deps={}}={}){
 const end=Date.now()+timeoutMs
 for(;;){
  let record
  try{record=await collectEmergency(runId,{state,deps})}
  catch(error){
   const current=safeJson(recordPath(state,runId))||{runId}
   record={...current,phase:'interrupted',updatedAt:Date.now(),finishedAt:Date.now(),note:error.code||'WATCH_FAILED'}
   try{saveRecord(state,record)}catch{}
   return record
  }
  if(terminal.has(record.phase))return record
  if(Date.now()>=end){
   const current=safeJson(recordPath(state,runId))||record
   const next={...current,phase:'interrupted',updatedAt:Date.now(),finishedAt:Date.now(),note:'watch_timeout'}
   try{saveRecord(state,next)}catch{}
   return next
  }
  await sleep(intervalMs)
 }
}
export function statusEmergency({runId,batch,slot,state=defaultState}={}){
 if(runId)return publicRecord(loadRecord(state,runId))
 let rows=listRecords(state)
 if(batch){const id=resolveBatch(state,batch);rows=rows.filter(record=>record.batch===id)}
 if(slot)rows=rows.filter(record=>record.slot===slot)
 return {ok:true,count:rows.length,runs:rows.slice(0,30).map(publicRecord),policy:policy(state),occupied:occupied(state)}
}

// Compare saved evidence only. In particular, do not collect a launched run
// or take the emergency lock (which would create files in the state tree).
export function reconcileEmergency({state=defaultState,batch,slot}={}){
 if(slot!=null&&!validSlot(slot))fail('INVALID_SLOT','无效槽位')
 const id=batch==null?null:resolveBatch(state,batch)
 const groups=new Map()
 function runsFor(batch,slot){
  const key=batch+'|'+slot
  if(!groups.has(key))groups.set(key,{batch,slot,runs:[]})
  return groups.get(key).runs
 }
 for(const run of listRecords(state)){
  if(!terminal.has(run.phase)||!validBatch(run.batch)||!validSlot(run.slot)||
     typeof run.runId!=='string'||!/^[a-f0-9]{32}$/.test(run.runId))continue
  if((id&&run.batch!==id)||(slot&&run.slot!==slot))continue
  runsFor(run.batch,run.slot).push(run)
 }
 // Sidecars can outlive the corresponding emergency records.
 const ids=id?[id]:fs.existsSync(state)?fs.readdirSync(state).filter(validBatch):[]
 for(const batch of ids){
  const dir=join(state,batch)
  if(!fs.lstatSync(dir,{throwIfNoEntry:false})?.isDirectory())continue
  for(const file of fs.readdirSync(dir)){
   if(!file.endsWith('.emergency.json'))continue
   const name=file.slice(0,-'.emergency.json'.length)
   if(validSlot(name)&&(!slot||name===slot))runsFor(batch,name)
  }
 }
 const rows=[]
 for(const {batch,slot,runs} of groups.values()){
  const sidecar=readSidecar(state,batch,slot)
  if(sidecar&&!runs.some(run=>run.runId===sidecar.runId))runs.push({...sidecar,phase:'done'})
  let sealed
  const dir=join(state,batch)
  try{
   if(fs.lstatSync(dir).isDirectory())sealed=readJsonState(join(dir,slot+'.final'),'final').metrics
  }catch{} // A missing or damaged final leaves the sealed columns unknown.
  for(const run of runs){
   // Compare the scripts observed at launch, even if the plugin has since changed.
   rows.push({batch,slot,runId:run.runId,phase:run.phase,...governorInfo(run.packagedBudgetSha256,run.containerBudgetSha256),
    sealedCalls:sealed?.calls??null,emergencyCalls:run.callsAfter??run.callsObserved??null,
    sealedCommit:sealed?.commit??null,emergencyCommit:run.commitAfter??run.commitObserved??null,
    sidecarPresent:sidecar?.runId===run.runId,updatedAt:run.updatedAt??run.finishedAt??null})
  }
 }
 rows.sort((a,b)=>b.updatedAt-a.updatedAt)
 return {ok:true,count:rows.length,rows}
}

// ---------------------------------------------------------------------------
// Operator CLI: list | inspect | run | status | reconcile (internal --watch)
// ---------------------------------------------------------------------------
async function waitFor(state,runId,timeoutMs=2400000){
 const end=Date.now()+timeoutMs
 for(;;){
  const record=await collectEmergency(runId,{state})
  if(terminal.has(record.phase))return record
  if(Date.now()>=end)return record
  await sleep(3000)
 }
}
if(process.argv[1]&&import.meta.filename===process.argv[1]){
 const argv=process.argv.slice(2)
 const cut=(name)=>{const index=argv.indexOf(name);if(index===-1)return null;if(index+1>=argv.length)throw Object.assign(Error('missing value for '+name),{code:'USAGE'});const [value]=argv.splice(index,2).slice(1);return value}
 const flag=name=>{const index=argv.indexOf(name);if(index===-1)return false;argv.splice(index,1);return true}
 try{
  const state=cut('--state')||defaultState
  const batchOpt=cut('--batch'),slotOpt=cut('--slot'),promptFile=cut('--prompt-file'),inlinePrompt=cut('--prompt')
  const noWait=flag('--no-wait'),wait=flag('--wait')
  const [command,...rest]=argv
  if(command==='--watch'){
   if(rest.length!==1)throw Object.assign(Error('missing run id'),{code:'INVALID_RUN'})
   const record=await watchEmergency(rest[0],{state})
   process.exitCode=terminal.has(record.phase)&&record.phase==='done'?0:1
  }else if(command==='list'){
   console.log(JSON.stringify(listEmergency({state,batch:batchOpt,includeReleased:flag('--all')}),null,2))
  }else if(command==='reconcile'&&!rest.length){
   console.log(JSON.stringify(reconcileEmergency({state,batch:batchOpt,slot:slotOpt}),null,2))
  }else if(command==='inspect'&&rest.length===2){
   const report=await inspectEmergency(rest[0],rest[1],{state})
   console.log(JSON.stringify(report,null,2))
   process.exitCode=report.eligible?0:1
  }else if(command==='run'&&rest.length===2){
   if(promptFile&&inlinePrompt!==null)throw Object.assign(Error('use one prompt source'),{code:'INVALID_PROMPT'})
   const prompt=promptFile?fs.readFileSync(promptFile,'utf8').replace(/^\uFEFF/,''):inlinePrompt??undefined
   const result=await runEmergency({batch:rest[0],slot:rest[1],prompt,state})
   console.log(JSON.stringify(result,null,2))
   if(!noWait||wait){
    const final=await waitFor(state,result.runId)
    console.log(JSON.stringify({ok:final.phase==='done',action:'emergency-status',...publicRecord(final)},null,2))
    process.exitCode=final.phase==='done'&&final.exit===0?0:1
   }
  }else if(command==='status'){
   const runId=rest[0]
   if(runId){
    if(!/^[a-f0-9]{32}$/.test(runId))throw Object.assign(Error('invalid run id'),{code:'INVALID_RUN'})
    const record=wait?await waitFor(state,runId):await collectEmergency(runId,{state})
    console.log(JSON.stringify({ok:true,action:'emergency-status',...publicRecord(record)},null,2))
   }else{
    console.log(JSON.stringify(statusEmergency({batch:batchOpt,slot:slotOpt,state}),null,2))
   }
  }else{
   console.log(JSON.stringify({ok:false,code:'USAGE',usage:'node emergency.mjs list [--batch 前缀] | inspect 批次 槽位 | run 批次 槽位 [--prompt-file 文件] [--wait] | status [runId] [--wait] | reconcile [--batch 前缀] [--slot 槽位]'},null,2))
   process.exitCode=2
  }
 }catch(error){
  console.log(JSON.stringify({ok:false,code:error.code||'EMERGENCY_FAILED',message:redact(error.message),next:error.next?redact(error.next):undefined},null,2))
  process.exitCode=1
 }
}
