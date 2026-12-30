"""Per-worker context governor. Never copy prompts, tool arguments or output to the receipt."""
import json,os,re,signal,subprocess as sp,sys,time
from pathlib import Path

def phase(calls,peak):
    for name,n,t in [('stop',86,225000),('commit',75,210000),('handoff',68,180000),
                     ('finish',60,160000),('warn',52,140000)]:
        if calls>=n or peak>=t:return name
    return 'normal'

class Meter:
    """Read complete ledger lines only. Keep aggregate counts, never save tool payloads."""
    def __init__(self,home,*,effort='high'):
        self.effort=effort
        self.timeout=None
        self.base=home/'sessions'
        self.calls=self.peak=self.offset=self.last=0
        self.path=None
        self.pending={}
        self.tools=self.results=self.unmatched=0
        self.last_progress=self.last_usage=time.monotonic()
        self.partial=False
        self.samples=[]
        self.early=False

    def record(self,record):
        kind=record.get('type')
        data=record.get('payload',{})
        if kind=='token_usage_record':
            value=data['usage']['input_tokens']
            if type(value)!=int or value<0:raise ValueError()
            self.calls+=1
            self.last=value
            self.peak=max(self.peak,value)
            self.last_progress=self.last_usage=time.monotonic()
            self.samples=(self.samples+[value])[-6:]
            # A sustained rise can warn earlier, never postpone a fixed limit.
            if len(self.samples)==6 and value>=120000 and all(
                b>a for a,b in zip(self.samples,self.samples[1:])) and 2*value-self.samples[0]>=180000:
                self.early=True
        elif kind=='response_item':
            typ=data.get('type')
            if typ not in ('function_call','custom_tool_call','local_shell_call',
                           'function_call_output','custom_tool_call_output','local_shell_call_output'):return
            key=data.get('call_id') or data.get('id')
            if not isinstance(key,str) or not key:
                self.unmatched+=1
                return
            if typ.endswith('_output'):
                self.results+=1
                if self.pending.get(key)!=typ[:-7]:self.unmatched+=1
                else:
                    del self.pending[key]
                    if not self.pending:self.last_progress=time.monotonic()
            else:
                self.tools+=1
                if key in self.pending:self.unmatched+=1
                self.pending[key]=typ

    def read(self):
        paths=list(self.base.rglob('*.jsonl'))
        if not paths and not self.path:return 'normal'
        if len(paths)!=1 or self.path and paths[0]!=self.path:raise ValueError()
        self.path=paths[0]
        if self.path.resolve()!=self.path or self.path.stat().st_size<self.offset:raise ValueError()
        with self.path.open('rb') as f:
            f.seek(self.offset)
            while True:
                line=f.readline()
                self.partial=bool(line and not line.endswith(b'\n'))
                if not line or self.partial:break
                if line.strip() and (b'"token_usage_record"' in line or b'"response_item"' in line):
                    self.record(json.loads(line))
                self.offset=f.tell()
        stage=phase(self.calls,self.peak)
        return 'warn' if self.early and stage=='normal' else stage

    def poll(self,final=False):
        self.timeout=None
        try:stage=self.read()
        except (ValueError,TypeError,OSError,KeyError,AttributeError):return 'invalid'
        if stage=='stop':return stage
        if self.unmatched:return 'invalid'
        if final:
            if self.partial or self.pending or not self.calls:return 'invalid'
        else:
            now=time.monotonic()
            # Ultra can spend more than three minutes on one response. Grant extra
            # time only after verified usage, never for startup or malformed input.
            idle=360 if self.effort=='ultra' and self.calls and self.peak and not self.partial else 180
            if now-self.last_usage>=600:self.timeout='USAGE_TIMEOUT'
            elif not self.pending and now-self.last_progress>=idle:self.timeout='PROGRESS_TIMEOUT'
            if self.timeout:return 'invalid'
        return stage

    def receipt(self,stage):
        return dict(stage=stage,calls=self.calls,peak=self.peak,lastInput=self.last,
                    pendingTools=len(self.pending),unmatchedTools=self.unmatched,
                    usageHealthy=bool(self.calls and stage!='invalid'),earlyWarning=self.early,
                    callsToStop=max(0,86-self.calls),inputToStop=max(0,225000-self.peak))

def counter_meter(home):
    # This cache serves the explicit display command only. Hooks, watchdogs and
    # final acceptance always parse their own ledger and never trust this file.
    meter=Meter(home)
    cache=home/'.pirten-counter.json'
    lock=home/'.pirten-counter.lock'
    try:
        paths=list(meter.base.rglob('*.jsonl'))
        if len(paths)!=1:return meter
        path=paths[0]
        st=path.stat()
        if path.resolve()!=path:return meter
        if lock.exists() and time.time()-lock.stat().st_mtime>30:lock.unlink()
        fd=os.open(lock,os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600)
    except (OSError,ValueError):return meter
    try:
        try:
            flags=os.O_RDONLY|getattr(os,'O_NOFOLLOW',0)|getattr(os,'O_NONBLOCK',0)
            with os.fdopen(os.open(cache,flags),'rb') as source:
                info=os.fstat(source.fileno())
                if not __import__('stat').S_ISREG(info.st_mode) or info.st_nlink!=1 or info.st_size>262144:raise ValueError()
                saved=json.load(source)
            values=saved['values']
            nums=('calls','peak','last','tools','results','unmatched','offset')
            valid=(saved['version']==1 and saved['ledger']==str(path) and saved['identity']==[st.st_dev,st.st_ino]
                   and type(saved['size']) is int and 0<=saved['size']<=st.st_size
                   and all(type(values[k]) is int and 0<=values[k]<=2**53-1 for k in nums)
                   and values['offset']<=saved['size'] and values['calls']<=values['offset']
                   and type(values['early']) is bool and type(values['partial']) is bool
                   and isinstance(values['samples'],list) and len(values['samples'])<=6
                   and all(type(n) is int and n>=0 for n in values['samples'])
                   and isinstance(values['pending'],dict) and len(values['pending'])<=10000
                   and all(isinstance(k,str) and 0<len(k)<=1024 and v in
                           ('function_call','custom_tool_call','local_shell_call') for k,v in values['pending'].items()))
            if st.st_size==saved['size']:
                valid=valid and saved['modified']==st.st_mtime_ns and saved['changed']==st.st_ctime_ns
            if valid:
                for k in (*nums,'early','partial','samples','pending'):setattr(meter,k,values[k])
                meter.path=path
        except (OSError,ValueError,KeyError,TypeError,AttributeError):pass
        try:
            meter.read()
            after=path.stat()
            if [after.st_dev,after.st_ino]!=[st.st_dev,st.st_ino] or meter.offset>after.st_size:return Meter(home)
            fields=('calls','peak','last','tools','results','unmatched','offset','early','partial','samples','pending')
            saved=dict(version=1,ledger=str(path),identity=[after.st_dev,after.st_ino],size=after.st_size,
                       modified=after.st_mtime_ns,changed=after.st_ctime_ns,values={k:getattr(meter,k) for k in fields})
            temp=cache.with_suffix('.'+str(os.getpid())+'.tmp')
            try:
                with os.fdopen(os.open(temp,os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600),'w') as out:
                    json.dump(saved,out)
                if not cache.is_symlink():temp.replace(cache)
            finally:temp.unlink(missing_ok=True)
        except (OSError,ValueError,KeyError,TypeError,AttributeError):return Meter(home)
        return meter
    finally:
        os.close(fd)
        try:lock.unlink()
        except FileNotFoundError:pass

def report(home):
    m=counter_meter(home)
    stage=m.poll()
    if stage=='invalid' or not m.calls:
        print('API_CALLS=UNKNOWN STATUS=TELEMETRY_UNAVAILABLE')
        return 2
    status={'normal':'OK','warn':'WARN','finish':'WRAP_UP_SOON','handoff':'HANDOFF_NOW',
            'commit':'COMMIT_ONLY','stop':'STOP'}[stage]
    print(f'API_CALLS={m.calls}/100 STATUS={status} PEAK_INPUT={m.peak}/250000 PENDING_TOOLS={len(m.pending)}')
    return 0

def allowed(stage,tool,args):
    if stage in ('normal','warn'):return True
    if stage=='stop':return False
    if tool in ('apply_patch','ApplyPatch','Write','Edit','MultiEdit'):return stage!='commit'
    if tool not in ('Bash','exec_command','shell','shell_command'):return False
    command=args.get('command',args.get('cmd',''))
    if not isinstance(command,str) or not command:return False
    # No pipelines, nested commands, pagers or unrestricted source reads in closeout.
    for line in re.split(r'&&|;|\n',command.strip()):
        line=line.strip()
        if not line:continue
        if stage=='finish':
            line=re.sub(r'\$TMPDIR(?=/[A-Za-z0-9_.-]+)', '/tmp',line)
            if re.fullmatch(r'"/tmp/[A-Za-z0-9_.-]+"(?: --test-threads=1)?',line):continue
        if re.search(r'[|&<>$()' + chr(96) + ']',line):return False
        if re.fullmatch(r'git (?:--no-pager )?(?:status(?: --(?:short|porcelain)| -sb)?|diff(?: --(?:cached|staged))? --(?:stat|check|name-only)|rev-parse (?:--short )?HEAD|log -1 --oneline)',line):continue
        if re.fullmatch(r'git (?:add|commit) [^\r\n]{1,900}',line) and not re.search(r'--(?:amend|interactive|edit|patch|verbose)| -[ipve]\b',line):continue
        if line in ('python3 /opt/pirten-runtime/check_calls.py','python ../check_calls.py','python3 ../check_calls.py'):continue
        if stage=='finish' and re.match(r'^(?:rustc |cargo test\b|node --test\b|python3 -m (?:pytest|unittest)\b|ctest\b)',line):continue
        return False
    return True

def notify(m,stage):
    return ('工作槽预算 '+str(m.calls)+' 次，输入峰值 '+str(m.peak)+'。'+{
      'warn':'停止长输出，压缩检索范围，立即准备可提交的最小成果。',
      'finish':'停止扩读，限现有范围内补丁、短测试和 Git 收尾。用 apply_patch 写文件。',
      'handoff':'立即交接。只允许 apply_patch 保存现有工作和本槽交接、Git 核验与提交，随后直接回复结束。',
      'commit':'仅允许 Git 收尾，提交已验证文件后立即结束，不再执行其他工具。',
      'stop':'已到保护线。保留现场并立即退出。'}[stage])

def hook(home):
    event=json.load(sys.stdin)
    m=Meter(home)
    stage=m.poll()
    if stage=='invalid':
        print('预算记录异常，暂停工具调用。',file=sys.stderr)
        return 2
    if stage=='normal':return 0
    message=notify(m,stage)
    if not allowed(stage,event.get('tool_name'),event.get('tool_input') or {}):
        print(message,file=sys.stderr)
        return 2
    print(json.dumps({'hookSpecificOutput':{'hookEventName':'PreToolUse','additionalContext':message}},ensure_ascii=False))
    return 0

def checkpoint(tmp,m):
    # Preserve the initial assignment and any human/agent notes. Record facts only.
    slot=os.environ.get('PIRTEN_SLOT','')
    if not re.fullmatch(r'[a-z][a-z0-9_-]{0,31}',slot):return
    note=Path.cwd()/('HANDOFF-'+slot+'.md')
    if note.is_symlink() or not note.is_file() or note.stat().st_nlink!=1:return
    marker=tmp/'budget.checkpoint'
    try:marker.touch(exist_ok=False)
    except FileExistsError:return
    info=('\n\n## DSH 预算交接记录\n'
          '### 当前目标与验收标准\n沿用本槽原始任务书和独占清单。\n'
          '### 已完成改动\n以本槽 Git 提交和未提交差异为准，自动记录不判定实现完成。\n'
          '### 已运行验证\n已记录 '+str(m.calls)+' 次调用，峰值输入 '+str(m.peak)+'。测试结果需以实际退出码和归档为准。\n'
          '### 下一步\n先执行 git status --short 和 git diff --stat，再检查最近一次提交、补齐未验证项。\n'
          '### 边界\n禁止扩大文件范围、重复派发、重置工作树或推送。\n')
    with note.open('a',encoding='utf8') as f:f.write(info)

def save(tmp,m,stage,retry_after=None):
    target=tmp/'budget.json'
    f=target.with_suffix('.'+str(os.getpid())+'.tmp')
    with f.open('x') as out:
        receipt=m.receipt(stage)
        if retry_after is not None:receipt['retryAfter']=retry_after
        json.dump(receipt,out)
    f.replace(target)
    if stage in ('handoff','commit','stop'):checkpoint(tmp,m)

def run(home,tmp,cmd):
    # Only the freshly provisioned user hook is allowed. Reject project hook sources.
    if any(os.path.lexists(p/'.codex') or os.path.lexists(p/'.agents') for p in (Path.cwd(),*Path.cwd().parents)):
        return 44
    if (home/'hooks.json').read_text()!=hooks(tmp):return 44
    if cmd[:2]!=['codex','exec']:return 44
    import tempfile
    namespace={'__name__':'pirten_provider_error'}
    helper=Path(__file__).resolve().with_name('provider_error.py')
    exec(compile(helper.read_bytes(),str(helper),'exec'),namespace)
    RetryPolicy=namespace['RetryPolicy']
    m=Meter(home)
    retry=RetryPolicy()
    pinned=[home/'config.toml',home/'hooks.json',Path(__file__).resolve(),helper,
            home/'AGENTS.md',home/'skills/session-handoff/SKILL.md',tmp/'assignment.txt',tmp/'content_safety.py']
    proof=namespace['rules_fingerprint'](pinned)
    p=None
    cancelled=False
    def publish():
        target=tmp/'retry.json'
        staging=target.with_suffix('.'+str(os.getpid())+'.tmp')
        try:
            with staging.open('x',encoding='utf8') as out:json.dump(retry.snapshot(),out)
            staging.replace(target)
        finally:staging.unlink(missing_ok=True)
    def halt(*_):
        nonlocal cancelled
        cancelled=True
        if p is not None and p.poll() is None:
            try:os.killpg(p.pid,signal.SIGINT)
            except ProcessLookupError:pass
            try:p.wait(timeout=8)
            except sp.TimeoutExpired:
                try:os.killpg(p.pid,signal.SIGKILL)
                except ProcessLookupError:pass
                p.wait()
    previous_handler=signal.signal(signal.SIGTERM,halt)
    try:
        with tempfile.TemporaryFile() as prompt:
            source=getattr(sys.stdin,'buffer',sys.stdin)
            body=source.read(1048577)
            if isinstance(body,str):body=body.encode()
            if len(body)>1048576:return 44
            prompt.write(body)
            argv=cmd[:2]+['--dangerously-bypass-hook-trust']+cmd[2:]
            while True:
                stage=m.poll()
                if cancelled or stage in ('invalid','stop') or (retry.row['state']=='waiting' and
                        (proof is None or namespace['rules_fingerprint'](pinned)!=proof)):
                    retry.finish(False);publish();save(tmp,m,stage)
                    return 78 if stage=='stop' else 79
                calls_before=m.calls
                prompt.seek(0)
                checkpoint=namespace['terminal_checkpoint'](home)
                with tempfile.TemporaryFile() as log:
                    p=sp.Popen(argv,start_new_session=True,stdin=prompt,stderr=log)
                    if retry.row['state']=='waiting':retry.started()
                    publish()
                    last=None
                    while p.poll() is None:
                        stage=m.poll()
                        stamp=(stage,m.calls,len(m.pending))
                        if stamp!=last:
                            save(tmp,m,stage)
                            last=stamp
                        if cancelled or stage in ('stop','invalid'):
                            halt()
                            retry.finish(False);publish()
                            return 78 if stage=='stop' else 79
                        time.sleep(0.45)
                    log.seek(0,2)
                    log.seek(max(0,log.tell()-262144))
                    tail=log.read()
                    sys.stderr.write(tail.decode('utf8','replace'))
                    failure,delay=retry.observe(home,checkpoint,tail)
                stage=m.poll(final=True)
                save(tmp,m,stage,delay if failure and failure['code']=='RATE_LIMIT' else None)
                healthy=m.poll() not in ('invalid','stop','handoff','commit') and not (m.partial or m.pending or m.unmatched)
                if p.returncode==0 and not failure and m.calls<=calls_before:
                    retry.row.update(error='NO_NEW_USAGE',status=None)
                    retry.finish(False);publish();save(tmp,m,'invalid')
                    return 79
                if (p.returncode==0 and not failure) or cancelled or not healthy:
                    retry.finish(p.returncode==0 and not failure and stage not in ('stop','invalid'));publish()
                    return 79 if cancelled else p.returncode or {'stop':78,'invalid':79}.get(stage,1 if failure else 0)
                sid=namespace['resume_identity'](home,Path.cwd())
                if not sid or proof is None or namespace['rules_fingerprint'](pinned)!=proof:
                    retry.finish(False);publish()
                    return p.returncode or 1
                code=failure['code'] if failure else 'CODEX_EXIT_'+str(abs(p.returncode))
                if not retry.failure(code,(failure or {}).get('status'),delay):
                    publish()
                    return p.returncode or 1
                publish()
                while time.time()*1000 < retry.row['nextRetryAt']:
                    if cancelled or m.poll() in ('invalid','stop') or namespace['rules_fingerprint'](pinned)!=proof:
                        retry.finish(False);publish()
                        return 79
                    time.sleep(0.25)
                argv=namespace['resume_command'](cmd,sid)
                prompt.seek(0);prompt.truncate()
                prompt.write('继续原任务。先核对原会话已有成果及工具结果，避免重复操作，完成剩余工作和五节交接。\n'.encode()+body)
    except Exception:
        halt()
        retry.finish(False);publish()
        save(tmp,m,'invalid')
        return 79
    finally:
        signal.signal(signal.SIGTERM,previous_handler)

def closeout(home,tmp):
    event=json.load(sys.stdin)
    slot=os.environ.get('PIRTEN_SLOT','')
    work=Path.cwd()
    if (event.get('stop_hook_active') or not re.fullmatch('[a-z][a-z0-9_-]{0,31}',slot)
        or work.name!=slot or work.parent.parent!=Path('/workspace-wt') or work.resolve()!=work
        or tmp!=Path('/tmp')/('wt-'+work.parent.name+'-'+slot)
        or home!=Path('/root/.codex-wt')/(work.parent.name+'-'+slot)):
        return 0
    meter=Meter(home)
    stage=meter.read()
    if stage in ('handoff','commit','stop','invalid') or meter.calls>=67:return 0
    if (tmp/'review.once').exists():return 0
    name='HANDOFF-'+slot+'.md'
    import stat
    def read(path):
        with os.fdopen(os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK),'rb') as f:
            info=os.fstat(f.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_nlink!=1:raise ValueError()
            return f.read(65537).decode('utf8').strip()
    initial=read(tmp/'assignment.txt')
    try:body=read(work/name)
    except FileNotFoundError:body=''
    if body.startswith(initial):body=body[len(initial):].strip()
    body=re.sub(r'(?:^|\n)## DSH 预算交接记录\n[\s\S]*?禁止扩大文件范围、重复派发、重置工作树或推送。(?=\n|$)','',body).strip()
    if body and len(body)<=4096 and max(map(len,body.splitlines()))<=1500:return 0
    try:(tmp/'handoff-reminded').touch(exist_ok=False)
    except FileExistsError:return 0
    print(json.dumps(dict(decision='block',reason='本槽还缺少可用交接正文。只用 apply_patch 将 '+name+' 改写为实际五节交接，正文不超过 3000 字。按已有证据如实写明验证和剩余项，不扩展任务、不提交交接文件，随后结束。')))
    return 0

def hooks(tmp,standalone=False):
    def command(action,filename="budget.py"):
        import shlex
        argv=[sys.executable if standalone else 'python3','-I','-B',str(tmp/filename),action]
        if os.name=='nt':
            if any(re.search(r'[&|<>^%!$"\x60\r\n]',s) for s in argv):raise ValueError('UNSAFE_HOOK_PATH')
            cmd=sp.list2cmdline(argv)
        else:cmd=' '.join(shlex.quote(s) for s in argv)
        return [{'hooks':[{'type':'command','command':cmd,'timeout':8}]}]
    events={'PreToolUse':command('hook'),'PostToolUse':command('hook','content_safety.py')}
    if not standalone:events['Stop']=command('closeout')
    return json.dumps({'hooks':events})

if __name__=='__main__':
    try:
        home=Path(os.environ['CODEX_HOME']).resolve()
        if len(sys.argv)==1:sys.exit(report(home))
        tmp=Path(__file__).resolve().parent
        if sys.argv[1]=='closeout':
            try:sys.exit(closeout(home,tmp))
            except (OSError,ValueError,KeyError,TypeError):sys.exit(0)
        if sys.argv[1]=='hook':sys.exit(hook(home))
        if sys.argv[1]=='run':sys.exit(run(home,tmp,sys.argv[2:]))
        sys.exit(44)
    except Exception:
        print('Worker budget check failed. Stop and preserve work.',file=sys.stderr)
        sys.exit(2)
