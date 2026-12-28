import {createHash} from 'node:crypto'
import {inspect,vault,docker} from './isolation.mjs'

// A conservative classifier for the user turn, never the generated task text.
// MCP supplies no authenticated transcript. Unrecognized instructions grant nothing.
const readOnly=Object.freeze({mode:'read_only',maxTasks:0,allowed:['workspace','assess','status','history'],next:'仅核对已授权资料与版本，给出证据、最小方案、风险和验证步骤后停止。不得派发、写文件或运行测试。'})
const nameChar=/[a-z0-9_-]/
function mentions(s,project){
 if(!project)return false
 const i=s.indexOf(project)
 return i>=0&&!nameChar.test(s[i-1]||' ')&&!nameChar.test(s[i+project.length]||' ')
}
export function assess(request,project){
 const s=(request||'').normalize('NFKC').trim().toLowerCase()
 if(!s||s.length>2000||/[\p{Cf}\p{Cc}“”「」『』"'<>?？\x60]|例如|比如|举例|假设|如果|是否|能否|可否|可以吗|吗$|只读|只看|只(?:要|需|想)?(?:检查|分析|评估|讨论|给|看)|先别|暂停|取消|不要|不许|不允许|不用|不得|禁止|无需|别再|暂不|不再|不调用|不派发|不要执行|\b(?:if|example|don't|do not|never|read.only|no|without)\b/u.test(s))return readOnly
 if(!mentions(s,project))return readOnly
 // The service name in a project slug, a quota or a mention is not a dispatch.
 const text=s.replaceAll(project,' ')
 if(!/(?:请|让|用|通过|委托|交给|派给|派发到|派发给|授权|安排|^)\s*pirten(?![a-z0-9_-])|\b(?:use|run on|dispatch to)\s+pirten\b/.test(text))return readOnly
 if(/(?:新建|创建|初始化)(?:一个|空|新的?|\s)*(?:工作区|项目)/.test(text))return {mode:'create',maxTasks:0}
 if(/(?:派生|接续|分叉|fork)(?:一个|出|新的?|\s)*(?:项目|工作区)/.test(text))return {mode:'fork',maxTasks:0}
 const review=/检查|分析|评估|调研|审查|复核|研究|对比|调查|查看|如何|怎么|方案|路径|可行性|review|analy[sz]e|investigate/.test(text)
 const implement=/实现|开发|修改|修复|编写|重构|接入|添加|落地|修补|implement|fix|develop|refactor/.test(text)
 if(!review&&!implement)return readOnly
 const counts=Array.from(text.matchAll(/(\d+)\s*(?:个|条|项|次)?\s*(?:会话|任务|专题|代理|agents?\b|sessions?\b|tasks?\b)/g),m=>Number(m[1]))
 const maxTasks=counts.length?Math.min(...counts):1
 if(maxTasks<1||maxTasks>32)return readOnly
 return {mode:review?'review':'implement',maxTasks}
}
export function permit(request,w,Block){
 const {mode,maxTasks}=assess(request,w.project)
 if(!['review','implement'].includes(mode))throw new Block('只读模式。请核对现有资料并直接回答，禁止自行改写用户授权或再次尝试派发。')
 if(w.tasks.length>maxTasks)throw new Block('任务数超过本次授权。并发数不代表任务数，禁止拆批绕过。')
 if(mode==='review'&&w.tasks.some(t=>t.owned_files.some(p=>!/^audit\/(?:[a-z0-9_-]+\.md|test_[a-z0-9_-]+\.py)$/.test(p))))throw new Block('复核仅能新增 audit 下的报告与离线测试，禁止修改业务代码。')
 // Save only a fingerprint, never a duplicate of the user's input.
 const fingerprint=createHash('sha256').update(request.normalize('NFKC').toLowerCase().replace(/\s+/g,'')).digest('hex')
 return {mode,maxTasks,fingerprint}
}

// Only path, line number and requested symbol leave the offline vault.
// No shell, user regex, file contents, working-tree reads or arbitrary revisions.
export async function locate(project,head,symbols){
 const code=String.raw`
import re,sys,subprocess as sp,json
from pathlib import Path
repo=Path('/workspace')/sys.argv[1]
head=sys.argv[2]
assert repo.resolve()==repo and repo.is_dir()
def git(*args):
    return sp.check_output(['git','--no-optional-locks','-C',str(repo),*args],stderr=sp.DEVNULL,timeout=5)
assert git('rev-parse','HEAD').decode().strip()==head
assert git('rev-parse','--show-toplevel').decode().strip()==str(repo)
out={}
for term in sys.argv[3:]:
    rows=[]
    p=sp.Popen(['git','--no-optional-locks','-C',str(repo),'grep','--no-textconv','-I','-n','-i','-F','-e',term,head,'--','*.cpp','*.cc','*.hpp','*.h','*.cs','*.rs','*.py','*.ts','*.java','*.cmake','CMakeLists.txt','*.go'],stdout=sp.PIPE,stderr=sp.DEVNULL)
    try:
        for line in p.stdout:
            path,sep,rest=line[len(head)+1:].partition(b':')
            n=rest.partition(b':')[0]
            if not sep or not n.isdigit() or not re.fullmatch(rb'[A-Za-z0-9_][A-Za-z0-9_./-]{0,179}',path):continue
            if re.search(rb'(?i)credential|secret|password|token|private.key|/\.|[a-zA-Z0-9_-]{45,}',path):continue
            rows.append([path.decode(),int(n)])
            if len(rows)>8:break
    finally:
        p.stdout.close()
        if len(rows)>8:p.kill()
        rc=p.wait(timeout=5)
    if len(rows)<=8 and rc not in (0,1):sys.exit(2)
    out[term]=dict(hits=rows[:8],truncated=len(rows)>8)
print(json.dumps(dict(project=repo.name,head=head,localSnapshotOnly=True,symbols=out)))
`
 return JSON.parse(await docker('exec',await inspect(vault),'timeout','15','python3','-I','-B','-c',code,project,head,...symbols))
}
