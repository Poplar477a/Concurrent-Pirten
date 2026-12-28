"""One isolated slot. Receives only approved tracked files and a task, never a host mount."""
import base64, hashlib, io, json, os, re, shutil, subprocess as sp, sys, tarfile, tempfile, time
from pathlib import Path

def check(ok, code):
    if not ok:
        raise ValueError(code)

def extract(data, root):
    with tarfile.open(fileobj=io.BytesIO(data),mode="r:") as tar:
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
            elif b"error sending request" in text:reason="STREAM_SEND"
            elif b"stream disconnected before completion" in text:reason="STREAM_DISCONNECTED"
    return reason

def process(root):
    task=json.loads((root/"task.json").read_bytes())
    slot=task["slot"]
    work=root/"repo"
    home=root/"home"
    tmp=root/"temp"
    tmp.mkdir()
    os.chdir(work)
    def git(*args):
        return sp.check_output(["git","-c","core.autocrlf=false","-c","core.hooksPath="+os.devnull,
            "-c","core.fsmonitor=false",*args],stderr=sp.DEVNULL,timeout=90)
    git("init","-q","-b","main")
    git("add","-f","--all")
    git("-c","user.name=Pirten","-c","user.email=local@example.invalid","commit","-qm","baseline")
    base=git("rev-parse","HEAD").decode().strip()
    handoff="HANDOFF-"+slot+".md"
    note=work/handoff
    note.write_text(task["prompt"],encoding="utf8")
    cli=shutil.which("codex.exe" if os.name=="nt" else "codex")
    check(cli,"CODEX_NOT_FOUND")
    version=sp.check_output([cli,"--version"],stderr=sp.DEVNULL,timeout=20).decode().strip()
    check(re.fullmatch(r"codex-cli [\w.+-]+",version),"CODEX_VERSION")
    sys.path.insert(0,str(root))
    from budget import Meter,hooks
    meter=Meter(home)
    error=None
    if task["smoke"]:
        (work/task["files"][0]).write_text("offline check\n",encoding="ascii")
        note.write_text("\n".join("## %d. offline\nchecked"%(i+1) for i in range(5)),encoding="utf8")
    else:
        child=dict(os.environ,CODEX_HOME=str(home),PIRTEN_SLOT=slot,TMPDIR=str(tmp),TMP=str(tmp),TEMP=str(tmp))
        # Only the bundled, fresh hook is enabled. Never trust project hook files.
        check((work/".git").is_dir() and Path(git("rev-parse","--show-toplevel").decode().strip()).resolve()==work and
              not any(os.path.lexists(parent/name) for parent in (work,root)
                      for name in (".codex",".agents")),"PROJECT_HOOKS")
        hookfile=home/"hooks.json"
        config=hooks(root,standalone=True)
        with hookfile.open("x",encoding="utf8") as stream:stream.write(config)
        pinned=[root/"budget.py",hookfile,home/"config.toml",home/"AGENTS.md",home/"skills/session-handoff/SKILL.md"]
        hashes=[hashlib.sha256(path.read_bytes()).digest() for path in pinned]
        args=[cli,"exec","--no-subagents","--dangerously-bypass-hook-trust",
              "--effort","high","--sandbox",task["sandbox"],"-"]
        with (tmp/"request").open("w+b") as prompt, tempfile.TemporaryFile() as log:
            prompt.write(task["prompt"].encode())
            prompt.seek(0)
            proc=sp.Popen(args,env=child,stdin=prompt,stdout=sp.DEVNULL,stderr=log,
                          start_new_session=os.name!="nt")
            deadline=time.monotonic()+2100
            stamp=None
            try:
                while proc.poll() is None:
                    stage=meter.poll()
                    current=stage,meter.calls,len(meter.pending)
                    if current!=stamp:
                        print(json.dumps(meter.receipt(stage)),flush=True)
                        stamp=current
                    if stage in ('stop','invalid') or time.monotonic()>deadline:
                        error={'stop':'BUDGET_STOP','invalid':'TELEMETRY_UNAVAILABLE'}.get(stage,'WORKER_TIMEOUT')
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
            final_stage=meter.poll(final=True)
            if final_stage=="stop":error="BUDGET_STOP"
            elif meter.pending or meter.unmatched:error=error or "TOOL_RESULT_PENDING"
            elif final_stage=="invalid":error=error or "TELEMETRY_UNAVAILABLE"
            if any(not p.is_file() or p.is_symlink() or hashlib.sha256(p.read_bytes()).digest()!=h
                   for p,h in zip(pinned,hashes)):
                error="RULES_CHANGED"
            log.seek(max(0,log.tell()-65536))
            reason=failure(log.read())
            if reason=="RATE_LIMIT":error=reason
            elif proc.returncode:
                if reason and error in (None,"TOOL_RESULT_PENDING","TELEMETRY_UNAVAILABLE"):error=reason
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
        if "__file__" not in globals():
            secret=sys.stdin.buffer.readline(8192).strip()
            if secret:os.environ["PIRTEN_API_KEY"]=secret.decode()
        temp=tempfile.TemporaryDirectory(prefix="pirten-job-")
        root=Path(temp.name).resolve()
        try:
            extract(sys.stdin.buffer.read(),root)
            result=process(root)
        finally:
            os.chdir(root.parent)
            # Windows may hold inherited handles briefly after the CLI exits.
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
