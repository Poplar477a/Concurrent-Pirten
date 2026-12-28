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
    from budget import Meter
    meter=Meter(home)
    error=None
    if task["smoke"]:
        (work/task["files"][0]).write_text("offline check\n",encoding="ascii")
        note.write_text("\n".join("## %d. offline\nchecked"%(i+1) for i in range(5)),encoding="utf8")
    else:
        child=dict(os.environ,CODEX_HOME=str(home),PIRTEN_SLOT=slot,TMPDIR=str(tmp),TMP=str(tmp),TEMP=str(tmp))
        args=[cli,"exec","--no-subagents","--effort","high","--sandbox",task["sandbox"],"-"]
        with (tmp/"request").open("w+b") as prompt, tempfile.TemporaryFile() as log:
            prompt.write(task["prompt"].encode())
            prompt.seek(0)
            proc=sp.Popen(args,env=child,stdin=prompt,stdout=log,stderr=sp.STDOUT,
                          start_new_session=os.name!="nt")
            deadline=time.monotonic()+2100
            try:
                while proc.poll() is None:
                    if time.monotonic()>deadline or meter.read()=="stop":
                        error="BUDGET_STOP"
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
            final_stage=meter.read()
            if final_stage=="stop":error="BUDGET_STOP"
            log.seek(max(0,log.tell()-65536))
            tail=log.read().lower()
            if re.search(rb"(?:http|status|error|response)\D{0,18}429\b|too many requests|rate_limit_exceeded",tail):
                error="RATE_LIMIT"
            elif proc.returncode:
                error=error or "CODEX_EXIT_"+str(proc.returncode)
    check(note.is_file() and not note.is_symlink() and note.stat().st_size<=32768,"HANDOFF_INVALID")
    body=note.read_text(encoding="utf8")
    if body.strip()==task["prompt"].strip() or not all(re.search(r"(?m)^##\s*"+str(i)+r"[.、 ]",body) for i in range(1,6)):
        error=error or "HANDOFF_INCOMPLETE"
    git("add","--all")
    git("reset","-q",base,"--",handoff)
    diff=git("diff","--cached","--binary","--no-ext-diff","--no-textconv","--no-renames",base,"--")
    check(len(diff)<=4*1024*1024,"PATCH_TOO_LARGE")
    return dict(version=version,calls=meter.calls,peak=meter.peak,error=error,body=body,
                patch=base64.b64encode(diff).decode())

if __name__=="__main__":
    try:
        # Docker receives credentials on stdin only, never in container configuration.
        if "__file__" not in globals():
            secret=sys.stdin.buffer.readline(8192).strip()
            if secret:os.environ["PIRTEN_API_KEY"]=secret.decode()
        with tempfile.TemporaryDirectory(prefix="pirten-job-") as dest:
            root=Path(dest).resolve()
            extract(sys.stdin.buffer.read(),root)
            result=process(root)
            os.chdir(root.parent)
    except Exception as exc:
        result={"error":str(exc) if isinstance(exc,ValueError) and re.fullmatch("[A-Z_]+",str(exc)) else type(exc).__name__}
    print(json.dumps(result))
