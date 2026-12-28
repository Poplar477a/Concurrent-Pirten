"""Per-worker context governor. Never copy prompts, tool arguments or output to the receipt."""
import json,os,re,signal,subprocess as sp,sys,time
from pathlib import Path

def phase(calls,peak):
    for name,n,t in [('stop',86,225000),('commit',75,210000),('handoff',68,180000),
                     ('finish',60,160000),('warn',52,140000)]:
        if calls>=n or peak>=t:return name
    return 'normal'

class Meter:
    def __init__(self,home):
        self.base=home/'sessions'
        self.calls=self.peak=self.offset=0
        self.path=None
    def read(self):
        if not self.path:
            paths=list(self.base.rglob('*.jsonl'))
            if not paths:return 'normal'
            if len(paths)!=1:raise ValueError()
            self.path=paths[0]
        if self.path.resolve()!=self.path or self.path.stat().st_size<self.offset:raise ValueError()
        with self.path.open('rb') as f:
            f.seek(self.offset)
            while True:
                line=f.readline()
                if not line.endswith(b'\n'):break
                self.offset=f.tell()
                if b'"token_usage_record"' not in line:continue
                record=json.loads(line)
                if record.get('type')!='token_usage_record':continue
                self.calls+=1
                value=record['payload']['usage']['input_tokens']
                if type(value)!=int or value<0:raise ValueError()
                self.peak=max(self.peak,value)
        return phase(self.calls,self.peak)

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
        if line=='python3 /opt/pirten-runtime/check_calls.py':continue
        if stage=='finish' and re.match(r'^(?:rustc |cargo test\b|node --test\b|python3 -m (?:pytest|unittest)\b|ctest\b)',line):continue
        return False
    return True

def notify(m,stage):
    return ('DSH 预算 '+str(m.calls)+' 次，输入峰值 '+str(m.peak)+'。'+{
      'warn':'停止长输出，压缩检索范围，立即准备可提交的最小成果。',
      'finish':'停止扩读，限现有范围内补丁、短测试和 Git 收尾。用 apply_patch 写文件。',
      'handoff':'立即交接。只允许 apply_patch 保存现有工作和本槽交接、Git 核验与提交，随后直接回复结束。',
      'commit':'仅允许 Git 收尾，提交已验证文件后立即结束，不再执行其他工具。',
      'stop':'已到保护线。保留现场并立即退出。'}[stage])

def hook(home):
    event=json.load(sys.stdin)
    m=Meter(home)
    stage=m.read()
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

def save(tmp,m,stage):
    target=tmp/'budget.json'
    f=target.with_suffix('.'+str(os.getpid())+'.tmp')
    with f.open('x') as out:
        json.dump(dict(stage=stage,calls=m.calls,peak=m.peak),out)
    f.replace(target)
    if stage in ('handoff','commit','stop'):checkpoint(tmp,m)

def run(home,tmp,cmd):
    # Only the freshly provisioned user hook is allowed. Reject project hook sources.
    if any(os.path.lexists(p/'.codex') or os.path.lexists(p/'.agents') for p in (Path.cwd(),*Path.cwd().parents)):
        return 44
    if (home/'hooks.json').read_text()!=hooks(tmp):return 44
    if cmd[:2]!=['codex','exec']:return 44
    m=Meter(home)
    last=None
    p=sp.Popen(cmd[:2]+['--dangerously-bypass-hook-trust']+cmd[2:],start_new_session=True)
    def halt(*_):
        if p.poll() is None:
            try:os.killpg(p.pid,signal.SIGINT)
            except ProcessLookupError:pass
            try:p.wait(timeout=8)
            except sp.TimeoutExpired:
                try:os.killpg(p.pid,signal.SIGKILL)
                except ProcessLookupError:pass
                p.wait()
    signal.signal(signal.SIGTERM,halt)
    try:
        while p.poll() is None:
            stage=m.read()
            if stage!=last:
                save(tmp,m,stage)
                last=stage
            if stage=='stop':
                halt()
                return 78
            time.sleep(0.45)
        save(tmp,m,m.read())
        return p.returncode
    except Exception:
        halt()
        save(tmp,m,'invalid')
        return 79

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

def hooks(tmp):
    def command(action):
        return [{'hooks':[{'type':'command','command':'python3 -I -B '+str(tmp/'budget.py')+' '+action,'timeout':8}]}]
    return json.dumps({'hooks':{'PreToolUse':command('hook'),'Stop':command('closeout')}})

if __name__=='__main__':
    try:
        home=Path(os.environ['CODEX_HOME'])
        tmp=Path(__file__).resolve().parent
        if sys.argv[1]=='closeout':
            try:sys.exit(closeout(home,tmp))
            except (OSError,ValueError,KeyError,TypeError):sys.exit(0)
        if sys.argv[1]=='hook':sys.exit(hook(home))
        if sys.argv[1]=='run':sys.exit(run(home,tmp,sys.argv[2:]))
        sys.exit(44)
    except Exception:
        print('DSH budget check failed. Stop and preserve work.',file=sys.stderr)
        sys.exit(2)
