"""One host-authorized review of a clean first pass. Never look up the latest session."""
import hashlib,json,os,re,subprocess as sp,sys,time
from pathlib import Path

def require(ok):
    if not ok:
        raise ValueError("identity")

def sha(data):
    return hashlib.sha256(data).hexdigest()

def checked(path):
    require(path.resolve()==path and path.is_file() and path.stat().st_nlink==1)
    return path

def review(work,home,tmp,expected_commit,expected_config,calls):
    require(work==Path.cwd() and work.resolve()==work and home.resolve()==home and tmp.resolve()==tmp)
    require(1<=calls<18 and checked(tmp/'exit.code').read_text().strip()=='0')
    pinned=[home/'config.toml',home/'hooks.json',tmp/'budget.py',home/'AGENTS.md',home/'skills/session-handoff/SKILL.md',tmp/'assignment.txt']
    if (tmp/'content_safety.py').exists():pinned.append(tmp/'content_safety.py')
    if (tmp/'provider_error.py').exists():pinned.append(tmp/'provider_error.py')
    require(sha(b''.join(checked(f).read_bytes() for f in pinned))==expected_config)
    require(not (work/'.codex').exists() and not (work/'.agents').exists())
    def git(*args):
        return sp.check_output(['git','--no-optional-locks','-C',str(work),*args],stderr=sp.DEVNULL,text=True).strip()
    require(git('rev-parse','HEAD')==expected_commit and not git('status','--porcelain'))
    files=list((home/'sessions').rglob('*.jsonl'))
    require(len(files)==1)
    trace=checked(files[0])
    with trace.open(encoding='utf8') as stream:
        head=json.loads(stream.readline())
        require(head['type']=='session_meta')
        sid=head['payload']['id']
        require(head['payload']['cwd']==str(work) and re.fullmatch(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}',sid))
        require(trace.name.endswith('-'+sid+'.jsonl'))
        require(sum(json.loads(line).get('type')=='token_usage_record' for line in stream if line.strip())==calls)
    marker=tmp/'review.once'
    marker.mkdir(mode=0o700)
    prompt="""使用 $session-handoff。DSH 自动追加的独立验收环节，沿用原任务和独占文件范围。请基于刚才的真实提交复查交付质量。
对照原验收条件审查差异，找出最可能遗漏的一条边界或失败路径。用有区分力的新样例、可复现的独立对照或现有回归验证它。检查兼容性和相邻模块的影响。
在授权范围内修复证实的问题并补充必要测试。若为复核任务，只能复查证据并完善原报告。确有改动才提交，不改写已有提交。核实最终 Git 状态，并在本槽 HANDOFF 文件中更新本次新增证据、真实测试结果和剩余风险，保留原有结论的变更依据。
遵守原有预算与安全规则。没有新的有效工作就直接结束，禁止凑数、重复执行相同验证或再发起会话。"""
    old=checked(tmp/'exec.end')
    old.rename(marker/'first.end')
    try:
        with (marker/'stdout').open('xb') as out, checked(tmp/'agent.err').open('ab') as err:
            result=sp.run(['timeout','-k','15s','12m','python3','-I','-B',str(tmp/'budget.py'),'run','codex','exec','--no-subagents','--effort','high',
                        '--dangerously-bypass-approvals-and-sandbox','resume','-o',str(marker/'final.txt'),sid,'-'],
                       input=prompt.encode('utf8'),stdout=out,stderr=err)
        require(list((home/'sessions').rglob('*.jsonl'))==[trace])
        with checked(trace).open(encoding='utf8') as stream:
            require(json.loads(stream.readline())['payload']['id']==sid)
            count=sum(json.loads(line).get('type')=='token_usage_record' for line in stream if line.strip())
        require(result.returncode!=0 or count>calls)
        return result.returncode
    finally:
        with old.open('x') as out:
            out.write(str(time.time_ns()//1000000))

if __name__=='__main__':
    try:
        work,home,tmp,commit,config,calls=sys.argv[1:]
        rc=review(Path(work),Path(home),Path(tmp),commit,config,int(calls))
        print('REVIEW_EXIT='+str(rc if 0<=rc<=255 else 125))
    except Exception:
        print('REVIEW_EXIT=126')
