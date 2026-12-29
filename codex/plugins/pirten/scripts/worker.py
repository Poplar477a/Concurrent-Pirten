"""One isolated slot. Receives only approved tracked files and a task, never a host mount."""
import base64, hashlib, json, os, re, shutil, subprocess as sp, sys, tarfile, tempfile, time
from pathlib import Path

def check(ok, code):
    if not ok:
        raise ValueError(code)

def extract(data, root):
    with tarfile.open(fileobj=data,mode="r|") as tar:
        for item in tar:
            name=item.name
            dest=root/name
            check(item.isfile() and dest.resolve().is_relative_to(root.resolve()) and
                  ".." not in Path(name).parts and "\\" not in name and ":" not in name, "INVALID_SNAPSHOT")
            dest.parent.mkdir(parents=True,exist_ok=True)
            with dest.open("xb") as f:
                shutil.copyfileobj(tar.extractfile(item),f)
            if item.mode & 0o111:
                dest.chmod(0o755)

def failure(tail):
    # Keep the category, never return request bodies or raw client diagnostics.
    reason=None
    for line in tail.lower().splitlines():
        text=line.strip()
        if not text.startswith((b"error:",b"reconnecting",b"warning:")):continue
        status=re.search(rb"(?:\bhttp(?:/[0-9.]+)?|\bstatus(?: code)?|^error:)\s*[:=]?\s*([45]\d\d)\b",text)
        if status:
            code=int(status[1])
            if code==429:return "RATE_LIMIT"
            if code in (401,403):return "AUTH_DENIED"
            reason="HTTP_"+str(code)
        elif b"too many requests" in text or b"rate_limit_exceeded" in text:return "RATE_LIMIT"
        elif text.startswith(b"error:") and not reason:
            if b"decoding response body" in text:reason="STREAM_DECODE"
            elif b"dns error" in text or b"failed to lookup address" in text or b"name or service not known" in text:reason="NETWORK_DNS"
            elif b"certificate" in text or b"tls" in text:reason="NETWORK_TLS"
            elif b"connection refused" in text or b"network is unreachable" in text:reason="NETWORK_CONNECT"
            elif b"error sending request" in text:reason="STREAM_SEND"
            elif b"stream disconnected before completion" in text:reason="STREAM_DISCONNECTED"
    return reason

def final_budget(meter,stopped):
    # Drain complete records after exit, but never overwrite the live stop with
    # a successful final read (which deliberately omits elapsed-time checks).
    stage=meter.poll(final=True)
    if stage=='stop':return stage
    return 'invalid' if stopped=='invalid' else stage

def session_identity(home,work):
    # Never infer a thread from a timestamp or fall back to --last.
    files=list((home/'sessions').rglob('*.jsonl'))
    if not files:return None
    check(len(files)==1,'SESSION_COUNT')
    path=files[0]
    check(path.resolve()==path and path.is_file() and path.stat().st_nlink==1,'SESSION_FILE')
    with path.open('rb') as f:line=f.readline(2097153)
    check(len(line)<=2097152,'SESSION_METADATA')
    if not line.endswith(b'\n'):return None
    meta=json.loads(line)
    payload=meta.get('payload') or {}
    sid=payload.get('id')
    check(meta.get('type')=='session_meta' and isinstance(sid,str)
          and re.fullmatch(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}',sid)
          and path.name.endswith('-'+sid+'.jsonl') and payload.get('cwd')
          and Path(payload['cwd']).resolve()==work,'SESSION_METADATA')
    return sid

def process(root,resume=None):
    task=json.loads((root/"task.json").read_bytes())
    slot=task["slot"]
    work=root/"repo"
    home=root/"home"
    tmp=root/"temp"
    tmp.mkdir(exist_ok=bool(resume))
    os.chdir(work)
    def git(*args):
        return sp.check_output(["git","-c","core.autocrlf=false","-c","core.hooksPath="+os.devnull,
            "-c","core.fsmonitor=false",*args],stderr=sp.DEVNULL,timeout=90)
    handoff="HANDOFF-"+slot+".md"
    note=work/handoff
    if not resume:
        git("init","-q","-b","main")
        git("config","--local","user.name","Pirten")
        git("config","--local","user.email","local@example.invalid")
        git("add","-f","--all")
        git("-c","user.name=Pirten","-c","user.email=local@example.invalid","commit","-qm","baseline")
        base=git("rev-parse","HEAD").decode().strip()
        note.write_text(task["prompt"],encoding="utf8")
    else:
        git("config","--local","user.name","Pirten")
        git("config","--local","user.email","local@example.invalid")
        base=resume['base']
        check(slot==resume['slot'] and not task['smoke'] and work.resolve()==work and home.resolve()==home
              and session_identity(home,work)==resume['sessionId'],'SESSION_MISMATCH')
        check(re.fullmatch('[0-9a-f]{40,64}',base) and git('merge-base',base,'HEAD').decode().strip()==base,'BASE_CHANGED')
        owned={s.encode() for s in [*task['files'],handoff]}
        for names in (git('diff','--name-only','--no-renames','-z',base,'--'),git('ls-files','--others','-z')):
            check(set(names.split(b'\0'))-{b''}<=owned,'OUTSIDE_OWNERSHIP')
    cli=shutil.which("codex.exe" if os.name=="nt" else "codex")
    check(cli,"CODEX_NOT_FOUND")
    version=sp.check_output([cli,"--version"],stderr=sp.DEVNULL,timeout=20).decode().strip()
    check(re.fullmatch(r"codex-cli [\w.+-]+",version),"CODEX_VERSION")
    hookfile=home/"hooks.json"
    pinned=[root/"task.json",root/"budget.py",root/"check_calls.py",home/"config.toml",home/"AGENTS.md",home/"skills/session-handoff/SKILL.md"]
    def digest():
        h=hashlib.sha256(base.encode())
        for path in pinned:
            check(path.resolve()==path and path.is_file() and path.stat().st_nlink==1,'RULES_CHANGED')
            h.update(hashlib.sha256(path.read_bytes()).digest())
        return h.hexdigest()
    if resume:
        pinned.append(hookfile)
        check(digest()==resume['proof'],'RULES_CHANGED')
    # Load the verified source directly, including on a retained filesystem.
    budget={'__name__':'budget','__file__':str(root/'budget.py')}
    exec(compile((root/'budget.py').read_bytes(),budget['__file__'],'exec'),budget)
    Meter,hooks=budget['Meter'],budget['hooks']
    meter=Meter(home,effort=task.get("effort","high"))
    error=None
    sid=None
    if task["smoke"]:
        (work/task["files"][0]).write_text("offline check\n",encoding="ascii")
        note.write_text("\n".join("## %d. offline\nchecked"%(i+1) for i in range(5)),encoding="utf8")
    else:
        effort=task.get("effort","high")
        check(effort in ("high","ultra"),"INVALID_EFFORT")
        child=dict(os.environ,CODEX_HOME=str(home),PIRTEN_SLOT=slot,TMPDIR=str(tmp),TMP=str(tmp),TEMP=str(tmp))
        # Only the bundled, fresh hook is enabled. Never trust project hook files.
        check((work/".git").is_dir() and Path(git("rev-parse","--show-toplevel").decode().strip()).resolve()==work and
              not any(os.path.lexists(parent/name) for parent in (work,root)
                      for name in (".codex",".agents")),"PROJECT_HOOKS")
        if not resume:
            config=hooks(root,standalone=True)
            with hookfile.open("x",encoding="utf8") as stream:stream.write(config)
            pinned.append(hookfile)
        proof=digest()
        def announce():
            nonlocal sid
            observed=session_identity(home,work)
            if sid:check(observed==sid,'SESSION_MISMATCH')
            elif observed:
                sid=observed
                print(json.dumps(dict(sessionId=sid,proof=proof,base=base)),flush=True)
        # The CLI accepts --no-subagents only for a fresh prompt.
        single=["-c","features.multi_agent=false"] if resume else ["--no-subagents"]
        args=[cli,"exec",*single,"--dangerously-bypass-hook-trust",
              "--effort",effort,"--sandbox",task["sandbox"]]
        instruction=task['prompt']
        if resume:
            announce()
            check(meter.poll(final=True) not in ('invalid','stop') and meter.calls==resume['calls']
                  and meter.peak==resume['peak'], 'SESSION_USAGE_CHANGED')
            args+=['resume',sid]
            instruction='这是原会话的紧急修复。核对已有成果，继续处理未完成项，保持独占范围并更新五节交接。\n'+instruction
        args+=['-']
        with tempfile.TemporaryFile() as prompt, tempfile.TemporaryFile() as log:
            prompt.write(instruction.encode())
            prompt.seek(0)
            proc=sp.Popen(args,env=child,stdin=prompt,stdout=sp.DEVNULL,stderr=log,
                          start_new_session=os.name!="nt")
            deadline=time.monotonic()+2100
            stamp=stage=None
            try:
                while proc.poll() is None:
                    stage=meter.poll()
                    if not sid:announce()
                    current=stage,meter.calls,len(meter.pending)
                    if current!=stamp:
                        print(json.dumps(meter.receipt(stage)),flush=True)
                        stamp=current
                    if stage in ('stop','invalid') or time.monotonic()>deadline:
                        error=meter.timeout or {'stop':'BUDGET_STOP','invalid':'TELEMETRY_UNAVAILABLE'}.get(stage,'WORKER_TIMEOUT')
                        break
                    time.sleep(0.5)
            finally:
                if proc.poll() is None:
                    if os.name=="nt":
                        sp.run(["taskkill.exe","/PID",str(proc.pid),"/T","/F"],stdout=sp.DEVNULL,stderr=sp.DEVNULL)
                    else:
                        import signal
                        try: os.killpg(proc.pid,signal.SIGKILL)
                        except ProcessLookupError: pass
                    proc.wait(timeout=10)
            final_stage=final_budget(meter,stage)
            if final_stage=="stop":error="BUDGET_STOP"
            elif meter.pending or meter.unmatched:error=error or "TOOL_RESULT_PENDING"
            elif final_stage=="invalid":error=error or "TELEMETRY_UNAVAILABLE"
            announce()
            if not sid:error=error or "SESSION_ID_MISSING"
            if digest()!=proof:error="RULES_CHANGED"
            if resume and meter.calls<=resume['calls']:error=error or 'NO_NEW_USAGE'
            log.seek(max(0,log.tell()-65536))
            reason=failure(log.read())
            if reason=="RATE_LIMIT":error=reason
            elif proc.returncode:
                if reason and error in (None,"TOOL_RESULT_PENDING","TELEMETRY_UNAVAILABLE","PROGRESS_TIMEOUT","USAGE_TIMEOUT"):error=reason
                error=error or "CODEX_EXIT_"+str(proc.returncode)
    body=""
    if note.is_file() and not note.is_symlink() and note.stat().st_nlink==1 and note.stat().st_size<=32768:
        try:body=note.read_text(encoding="utf8")
        except (UnicodeError,OSError):pass
    if body.startswith(task["prompt"]):body=body[len(task["prompt"]):].strip()
    sections=re.split(r"(?m)^##\s*([1-5])[.、 ][^\n]*\n",body)
    if sections[1::2]!=list('12345') or not all(s.strip() for s in sections[2::2]):
        error=error or "HANDOFF_INCOMPLETE"
    git("add","--all")
    git("reset","-q",base,"--",handoff)
    diff=git("diff","--cached","--binary","--no-ext-diff","--no-textconv","--no-renames",base,"--")
    check(len(diff)<=4*1024*1024,"PATCH_TOO_LARGE")
    return dict(version=version,budget=meter.receipt('offline' if task['smoke'] else final_stage),calls=meter.calls,peak=meter.peak,error=error,body=body,
                patch=base64.b64encode(diff).decode())

if __name__=="__main__":
    try:
        # Docker receives credentials on stdin only, never in container configuration.
        docker="__file__" not in globals()
        resume=None
        if docker:
            key,actor,resume=json.loads(sys.stdin.buffer.readline(16384))
            if key:os.environ["PIRTEN_API_KEY"]=key
            if actor:os.environ["PIRTEN_ACTOR"]=actor
            del key,actor
            # A stopped dedicated container owns this path. Its lifetime is governed by the host.
            root=Path('/tmp/pirten-job')
            if not resume:
                root.mkdir(mode=0o700)
                extract(sys.stdin.buffer,root)
            result=process(root,resume)
        else:
            temp=tempfile.TemporaryDirectory(prefix="pirten-job-")
            root=Path(temp.name).resolve()
            try:
                extract(sys.stdin.buffer,root)
                result=process(root)
            finally:
                os.chdir(root.parent)
                for delay in (0.1,0.3,0.8,1.6,3.2,0):
                    try:
                        temp.cleanup()
                        break
                    except PermissionError:
                        if delay:time.sleep(delay)
                        elif "result" in globals():
                            result["cleanup"]="CLEANUP_PENDING"
                            result["error"]=result.get("error") or "CLEANUP_PENDING"
                        else:raise
    except Exception as exc:
        result={"error":str(exc) if isinstance(exc,ValueError) and re.fullmatch("[A-Z_]+",str(exc)) else type(exc).__name__}
    print(json.dumps(result))
