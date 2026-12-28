import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {docker,location} from './isolation.mjs'
const run=promisify(execFile)

export function safeText(value){
 const text=String(value||'').slice(0,50000)
 if(/-----BEGIN [^\n]*PRIVATE KEY|(?:api[_-]?key|authorization|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passphrase|cookie)["']?\s*[:=]|(?:bearer|basic)\s+[a-z0-9+/_.=-]{5,}|(?:\bsk-|\bghp_|\bgithub_pat_|\bAKIA|\bAIza)[\w-]{8,}|:\/\/[^\/\s]+:[^\/\s]+@/i.test(text))return '检测到可能的敏感字段，已隐藏整条指令。'
 return text.replace(/[A-Za-z0-9+_/-]{48,}={0,2}/g,'[长标识已隐藏]').trim()
}
export async function sentPrompt(batch,slot){
 if(!batch.slots.includes(slot))return null
 const loc=location(batch.id,slot)
 const name=batch.legacy?'pirten-devbox':loc.name
 const path=loc.tmp+(batch.legacy?'/prompt_t1.txt':'/prompt')
 // Fixed name only, no extraction to disk. Reject links, directories and extended tar headers.
 const {stdout}=await run('docker.exe',['cp',name+':'+path,'-'],{encoding:'buffer',windowsHide:true,timeout:9000,maxBuffer:131072})
 const size=parseInt(stdout.toString('ascii',124,136),8)
 if(![0,48].includes(stdout[156])||!Number.isSafeInteger(size)||size<=0||size>50000||stdout.length<512+size)return null
 const text=safeText(stdout.toString('utf8',512,512+size))
 if(!text.startsWith('工作节奏约定'))return null
 return text
}
export async function historicPrompt(ref){
 if(!/^[a-f0-9]{64}$/.test(ref))return null
 const code=String.raw`from pathlib import Path
import hashlib,sys,json
root=Path('/root/.codex-wt')
for f in root.glob('*/sessions/*/*/*/*.jsonl'):
 if hashlib.sha256(str(f).encode()).hexdigest()!=sys.argv[1] or not f.resolve().is_relative_to(root):continue
 with f.open(errors='replace') as log:
  for line in log:
   try:r=json.loads(line)
   except ValueError:continue
   p=r.get('payload') or {}
   if r.get('type')!='response_item' or p.get('role')!='user':continue
   parts=p.get('content',[])
   text=parts if isinstance(parts,str) else '\n'.join(x.get('text','') for x in parts if isinstance(x,dict) and x.get('type')=='input_text')
   if not text.strip() or text.lstrip().startswith(('# AGENTS.md','<INSTRUCTIONS>','<environment_context>','<system-reminder>','<permissions instructions>','<skills_instructions>')):continue
   print(text[:50000]);break
 break`
 return safeText(await docker('exec','pirten-devbox','python3','-c',code,ref))
}
