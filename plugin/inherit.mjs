import {completionOf} from './handoff.mjs'
import fs from 'node:fs'
import {join} from 'node:path'
import {homedir} from 'node:os'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {preservedDraft,input,location,docker,vault,inspect,loadPlan} from './isolation.mjs'
import {stress} from './stress.mjs'
import {fail} from './safety.mjs'
const state=join(homedir(),'.dsh/state/pirten')
const read=f=>JSON.parse(fs.readFileSync(f,'utf8'))
const expect=(ok,why)=>{if(!ok)fail('INHERIT_MISMATCH',why)}
export function fromTar(bytes,file){
 const size=parseInt(bytes.toString('ascii',124,136),8)
 const name=bytes.toString('utf8',0,100).split('\0')[0]
 expect(name===file&&[0,48].includes(bytes[156])&&Number.isSafeInteger(size)&&size>0&&size<=100000&&bytes.length>=512+size,'草稿非预期普通文件')
 return checkedDraft(file,new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes.subarray(512,512+size)))
}
function checkedDraft(file,value){
 // Keep credentials out of the restored worktree, including local HTTP fixtures.
 // Only transform matching request/assertion pairs in Python tests, before scanning.
 if(/^test_[\w]+\.py$/.test(file)){
   const pattern=/headers=\{"Authorization": "(Bearer [^"\r\n\\]+)"\}/g
   const pairs=[...value.matchAll(pattern)]
   if(pairs.length===1){
     const match=pairs[0],assertion='request_headers["Authorization"], "'+match[1]+'"'
     if(value.includes(assertion)&&value.split(match[1]).length===3){
       value=value.replace(match[0],'headers={"X-Example": "placeholder"}')
         .replace(assertion,'request_headers["X-Example"], "placeholder"')
     }
   }
 }
 expect(!/\0|(?:\bsk-|\bghp_|AKIA|AIza)[\w-]{6,}|-----BEGIN [^\n]*PRIVATE KEY|bearer\s+\S{10,}/i.test(value),'草稿需要人工复核')
 return value
}
export async function draftOf(id,slot,file,dir){
 const loc=location(id,slot)
 const {cid}=read(join(dir,slot+'.prepared'))
 expect(/^[a-f0-9]{64}$/.test(cid)&&read(join(dir,slot+'.live')).cid===cid,'历史执行身份不匹配')
 const archive=()=>read(join(dir,slot+'.final')).metrics?.workArchive
 const saved=archive()
 if(saved?.work)return checkedDraft(file.split('/').at(-1),await preservedDraft(id,slot,file,saved.work))
 const proof=await docker('inspect','--type','container','--format','{{.Id}}|{{.Name}}|{{index .Config.Labels "pirten.workspace.v2"}}|{{len .Mounts}}|{{.State.Status}}',cid)
 expect(proof===[cid,'/'+loc.name,id,0,'exited'].join('|'),'只能恢复归属明确的已停止容器')
 const {stdout}=await promisify(execFile)('docker.exe',['cp',cid+':'+loc.dir+'/'+file,'-'],{windowsHide:true,encoding:'buffer',timeout:10000,maxBuffer:130000})
 return fromTar(stdout,file.split('/').at(-1))
}
export async function sourcesFor(r,digest){
 expect(r.test&&r.count===32&&/^[0-9a-f]{64}$/.test(r.id)&&!r.recycled,'缺少本会话的压测批次')
 const dir=join(state,r.id)
 expect(fs.existsSync(join(dir,'outcome.json')),'上一批仍在运行')
 const p=await loadPlan(r.id)
 expect(p.scope.channel==='pirten'&&p.scope.native&&p.scope.test&&p.w.project===r.project&&p.head===r.head&&p.w.tasks.length===32&&digest(p.w,p.head,p.scope)===r.id,'原始派发计划不匹配')
 const entries=[]
 for(const [i,t] of p.w.tasks.entries()){
  const slot=t.slot,file=stress[i].files[0]
  expect(slot==='task'+(i+1)&&t.owned_files.length===1&&file===t.owned_files[0],'独占文件不一致')
  const {result,metrics:m}=read(join(dir,slot+'.final'))
  expect(result.slot===slot&&m.sealed&&m.gitVerified&&m.sessions===1&&m.outside===0&&m.highEffort&&m.pirtenModelMatched,'历史会话归属或审计异常')
  const assessment=completionOf(dir,r.id,slot,m,result.exit)
  expect(['complete','continue'].includes(assessment.state),'先阅读并判定上一轮的交接正文，不能按调用长度接续')
  const row={slot,file,head:m.commit}
  if(m.gitAudit!=='verified'||!m.archived||m.uncommitted||result.exit!==0){
   const diag=join(dir,slot+'.diagnosis.json')
   const detail=fs.existsSync(diag)?read(diag):null
   const interrupted=m.streamFailure||detail?.id===r.id&&detail.slot===slot&&detail.commit===m.commit&&detail.reason
   expect(interrupted&&m.commit===r.head&&m.dirtyCount===1&&!m.changed&&m.uncommitted&&(!m.released||m.workArchive?.work),'仅支持恢复原基线上单文件传输中断的现场')
   row.draft=await draftOf(r.id,slot,file,dir)
  }
  entries.push(row)
 }
 const code=fs.readFileSync(new URL('./inherit.py',import.meta.url),'utf8')
 return JSON.parse(await input(['exec','-i',await inspect(vault),'python3','-I','-B','-c',code,r.id,r.project,r.head],JSON.stringify(entries)))
}
export function nextJobs(sources){
 return stress.map((job,i)=>{
  const slot='task'+(i+1),src=sources[slot]
  expect(src?.slot===slot&&src.file===job.files[0],'禁止跨槽接续')
  const origin=src.kind==='draft'?'这是上次传输中断后保存的未完成草稿，先复核并补全草稿。':'本文件来自上一轮已审计提交。'
  return {...job,task:origin+'请在已有的 '+src.file+' 上接续真实开发。先阅读并运行已有测试，再查找尚未覆盖的实际边界或回归风险，追加至少一个有价值且不重复的测试用例。保留原有测试和断言，尽量只在文件末尾追加，禁止整文件重写或弱化检查。运行该文件并提交本次增量，完成即可结束。不要引入新依赖。原专题说明如下。'+job.task}
 })
}
