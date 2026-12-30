import sys, json, subprocess, hashlib, re
from pathlib import Path
from session_metrics import usage
from provider_error import classify_stderr, terminal_error, read_retry, valid_failure, select_failure, retry_after

def git(root,*args):
    return subprocess.check_output(["git","--no-optional-locks","-C",str(root),*args],
                                   stderr=subprocess.DEVNULL).decode().rstrip('\n')

def git_raw(root,*args):
    p=subprocess.run(["git","--no-optional-locks","-C",str(root),*args],
                     stdout=subprocess.PIPE,stderr=subprocess.DEVNULL)
    return p.stdout if p.returncode==0 else b''

# High-confidence secret patterns for changed lines. Only rule names leave the
# container; matched material is never returned in metrics or logs.
SECRET_RULES=[
    ("private_key",re.compile(rb"-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----")),
    ("provider_token",re.compile(rb"(?<![A-Za-z0-9])(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{20,})")),
    ("jwt",re.compile(rb"eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}")),
    ("credential_assignment",re.compile(rb"(?i)\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret[_-]?key|private[_-]?key|password|passwd)\b\s*[:=]\s*['\"]?[A-Za-z0-9_./+=-]{12,}['\"]?")),
    ("authorization_literal",re.compile(rb"(?i)\bauthorization\b\s*[:=]\s*['\"]?(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}")),
    ("signed_url",re.compile(rb"(?i)[?&](?:sig|signature|token|access_token|api_key)=[A-Za-z0-9%._-]{16,}")),
]

def scan_patch(diff_parts, extra_lines=()):
    rules=set(); digest=hashlib.sha256()
    for part in diff_parts:
        digest.update(part); digest.update(b'\0')
        for raw in part.splitlines():
            if raw.startswith((b'+++ ',b'--- ',b'@@',b'diff --git ',b'index ')):continue
            if not raw.startswith(b'+'):continue
            line=raw[1:]
            for name,pattern in SECRET_RULES:
                if pattern.search(line):rules.add(name)
    for line in extra_lines:
        digest.update(line); digest.update(b'\n')
        for name,pattern in SECRET_RULES:
            if pattern.search(line):rules.add(name)
    return dict(sha256=digest.hexdigest(),findings=sorted(rules))

def secret_scan(wt,base,row):
    parts=[git_raw(wt,"diff","--no-ext-diff","--no-color","--unified=0",base+"..HEAD","--"),
           git_raw(wt,"diff","--no-ext-diff","--no-color","--unified=0","HEAD","--")]
    extra=[]; budget=512*1024
    for raw in git_raw(wt,"ls-files","--others","--exclude-standard","-z").split(b"\0"):
        if not raw:continue
        try:
            path=wt/raw.decode("utf-8","strict")
            if path.is_symlink() or not path.is_file() or path.stat().st_size>262144:continue
            data=path.read_bytes()
            if b"\0" in data or len(data)>budget:continue
            budget-=len(data)
            extra.extend(data.splitlines())
        except (OSError,UnicodeError):continue
    scanned=scan_patch(parts,extra)
    row["patchSha256"]=scanned["sha256"]
    row["secretFindings"]=scanned["findings"]

def handoff_text(wt,slot):
    import os,stat
    if not re.fullmatch('[a-z][a-z0-9_-]{0,31}',slot) or wt.resolve()!=wt:
        return dict(noteError='unsafe')
    try:
        fd=os.open(wt/('HANDOFF-'+slot+'.md'),os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
        with os.fdopen(fd,'rb') as stream:
            info=os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_nlink!=1 or info.st_size>24576:
                return dict(noteError='unsafe')
            raw=stream.read(24577)
            if len(raw)!=info.st_size or b'\0' in raw:return dict(noteError='unsafe')
            return dict(noteText=raw.decode('utf-8','strict'))
    except FileNotFoundError:return dict(noteError='missing')
    except (OSError,ValueError,UnicodeError):return dict(noteError='unsafe')

def session_id(path,work):
    try:
        if path.resolve()!=path or path.stat().st_nlink!=1:return None
        with path.open('rb') as stream:line=stream.readline(2097153)
        if not line.endswith(b'\n') or len(line)>2097152:return None
        event=json.loads(line)
        payload=event.get('payload') or {}
        sid=payload.get('id')
        if (event.get('type')=='session_meta' and payload.get('cwd')==str(work) and isinstance(sid,str)
                and re.fullmatch(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}',sid)
                and path.name.endswith('-'+sid+'.jsonl')):return sid
    except (ValueError,TypeError,OSError,AttributeError,RuntimeError):pass
    return None

def rules_digest(home):
    import os,stat
    digest=hashlib.sha256()
    try:
        for name in ('AGENTS.md','skills/session-handoff/SKILL.md'):
            path=home/name
            if path.resolve()!=path:return None
            fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
            with os.fdopen(fd,'rb') as stream:
                info=os.fstat(fd)
                if not stat.S_ISREG(info.st_mode) or info.st_nlink!=1 or not 0<info.st_size<=32768:return None
                data=stream.read(32769)
                if len(data)!=info.st_size:return None
                digest.update(data)
        return digest.hexdigest()
    except (OSError,ValueError,RuntimeError):return None

def apply_budget(row,gov,capture):
    stage=gov.get('stage')
    if stage in ('normal','warn','finish','handoff','commit','stop','invalid'):
        row['governor']=stage
    for name in ('pendingTools','unmatchedTools'):
        if type(gov.get(name))==int and gov[name]>=0:row[name]=gov[name]
    for name in ('earlyWarning','usageHealthy'):
        if type(gov.get(name))==bool:row[name]=gov[name]
    delay=gov.get('retryAfter')
    if (row.get('retry') or {}).get('error')=='RATE_LIMIT' and type(delay) is int and 0<=delay<=99999999:
        row['retryAfter']=delay
    if capture:
        complete=(row.get('governor') and all(type(gov.get(k))==int and gov[k]>=0
                   for k in ('calls','peak','pendingTools','unmatchedTools'))
                   and gov['calls']>0 and gov['calls']==row.get('calls')
                   and gov['peak']>0 and gov['peak']==row.get('peakInput'))
        row['usageHealthy']=bool(complete and gov.get('usageHealthy') is True)

def classify_error(line,row):
    # Preserve transport diagnostics and Retry-After without returning raw text.
    failure=classify_stderr(line)
    if not failure:return
    if select_failure(failure,row.get('providerFailure')) is not failure:return
    row['providerFailure']=failure
    status=failure.get('status')
    if status:row['providerDenied']=status
    delay=retry_after(line)
    if delay is not None:row['retryAfter']=delay
    stream={'STREAM_DECODE':'DECODE','STREAM_SEND':'SEND','STREAM_DISCONNECTED':'DISCONNECTED'}.get(failure['code'])
    if stream:row['streamFailure']=stream

def main():
    project,branch,key,base,*slots=sys.argv[1:]
    capture=slots[-1:]==['--handoff']
    if capture:slots.pop()
    root=Path("/workspace")/project
    head=git(root,"rev-parse","refs/heads/"+branch)
    dirty=bool(git(root,"status","--porcelain"))
    result=dict(head=head,clean=not dirty,branchMatches=git(root,"branch","--show-current")==branch)
    home=Path("/root/.codex-wt")
    if key=="history":
        files=sorted(home.glob("*/sessions/*/*/*/*.jsonl"),key=lambda f:f.stat().st_mtime,reverse=True)[:20]
        result["recent"]=[dict(usage(f),ref=hashlib.sha256(str(f).encode()).hexdigest(),at=int(f.stat().st_mtime*1000)) for f in files]
    elif key:
        result["slots"]={}
        for slot in slots:
            wt=Path("/workspace-wt")/key/slot
            files=list((home/(key+"-"+slot)/"sessions").rglob("*.jsonl"))
            row=usage(max(files,key=lambda f:f.stat().st_mtime)) if files else dict(budget="unknown")
            row["sessions"]=len(files)
            if len(files)==1 and files[0].is_file() and not files[0].is_symlink():
                if capture:row["sessionId"]=session_id(files[0],wt)
                with files[0].open(encoding="utf8",errors="ignore") as stream:
                    for entry in stream:
                        if '"turn_context"' not in entry: continue
                        try: event=json.loads(entry)
                        except ValueError: continue
                        if event.get("type")!="turn_context": continue
                        ctx=event["payload"]
                        row["pirtenModelMatched"]=row.get("pirtenModelMatched", True) and ctx.get("model")=="gpt-6.3-astra"
                        row["highEffort"]=row.get("highEffort", True) and ctx.get("effort")=="high"
            retry=read_retry(Path("/tmp")/("wt-"+key+"-"+slot)/"retry.json")
            if retry is not None:row["retry"]=retry
            row["running"]=False
            for proc in Path('/proc').glob('[0-9]*/comm'):
                try:
                    if proc.read_text().strip()=='codex' and (proc.parent/'cwd').resolve()==wt:
                        row["running"]=True
                        break
                except OSError:
                    continue
            err=Path("/tmp")/("wt-"+key+"-"+slot)/"agent.err"
            if capture:
                row['rulesHash']=rules_digest(home/(key+'-'+slot))
                row['handoffReminded']=(err.parent/'handoff-reminded').is_file()
            if capture:row['usageHealthy']=False
            receipt=err.parent/'budget.json'
            if receipt.is_file() and not receipt.is_symlink() and receipt.stat().st_size<1024:
                try:
                    gov=json.loads(receipt.read_text())
                    apply_budget(row,gov,capture)
                    row['checkpointSaved']=(err.parent/'budget.checkpoint').is_file()
                except (OSError,ValueError,AttributeError): pass
            for stamp in ("start","end"):
                marker=err.parent/("exec."+stamp)
                if marker.is_file() and not marker.is_symlink() and marker.stat().st_size<18:
                    value=marker.read_text().strip()
                    if value.isdigit(): row[stamp+"Ms"]=int(value)
            recovered=retry and retry['state'] in ('succeeded','recovered')
            if retry and not recovered:
                failure=dict(code=retry['error'],status=retry['status'],source='stderr',retryable=False)
                if valid_failure(failure):
                    row['providerFailure']=failure
                    if failure['status']:row['providerDenied']=failure['status']
                    stream={'STREAM_DECODE':'DECODE','STREAM_SEND':'SEND','STREAM_DISCONNECTED':'DISCONNECTED'}.get(failure['code'])
                    if stream:row['streamFailure']=stream
            if not retry and err.is_file() and not err.is_symlink() and err.stat().st_nlink==1:
                with err.open("rb") as log:
                    log.seek(max(0,err.stat().st_size-131072))
                    for line in log.read(131072).splitlines():classify_error(line,row)
            terminal=None if recovered else terminal_error(home/(key+'-'+slot))
            current=row.get('providerFailure')
            # The supervisor already selected this attempt's error. Only restore matching evidence.
            if retry and current and terminal and current['code']!=terminal['code']:terminal=None
            if terminal and select_failure(terminal,current) is terminal:
                row['providerFailure']=terminal
                if terminal.get('status'):row['providerDenied']=terminal['status']
            row["gitVerified"]=False
            if (wt/".git").exists():
                row["branch"]=git(wt,"branch","--show-current")
                row["gitVerified"]=(row["branch"]=="wt/"+key+"/"+slot
                    and git(wt,"rev-parse","--show-toplevel")==str(wt)
                    and git(wt,"rev-parse","--path-format=absolute","--git-common-dir")==str(root/".git")
                    and head==base and not dirty and result["branchMatches"]
                    and subprocess.run(["git","-C",str(wt),"merge-base","--is-ancestor",base,"HEAD"],
                        stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode==0)
                row["commitCount"]=int(git(wt,"rev-list","--count",base+"..HEAD"))
                # NUL framing keeps newlines and non-ASCII names intact. Disable
                # rename detection so both sides of a move are checked.
                pending=git(wt,"status","--porcelain=v1","-z","--no-renames","--untracked-files=all")
                unsaved={entry[3:] for entry in pending.split("\0") if entry}
                ignored={p for p in git(wt,"ls-files","--others","--ignored","--exclude-standard","-z").split("\0") if p}
                ignored.discard("HANDOFF-"+slot+".md")
                row["ignoredCount"]=len(ignored)
                unsaved.update(ignored)
                row["dirtyCount"]=len(unsaved)
                row["handoffExists"]=(wt/("HANDOFF-"+slot+".md")).is_file()
                if capture and row["gitVerified"]:
                    row.update(handoff_text(wt,slot))
                    secret_scan(wt,base,row)
                row["uncommitted"]=bool(unsaved)
                row["commit"]=git(wt,"rev-parse","HEAD")
                paths=git(wt,"diff","--no-renames","--name-only","-z",base+"..HEAD")
                row["paths"]=[p for p in paths.split("\0") if p]
                touched=git(wt,"log","--format=","--name-only","--no-renames","-z",base+"..HEAD")
                row["touched"]=sorted(unsaved | set(row["paths"]) | {p for p in touched.split("\0") if p})
            result["slots"][slot]=row
    print(json.dumps(result))

if __name__=="__main__":
    main()

