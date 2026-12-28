"""Pirten Codex native skill adapter. No daemon, MCP dependency or host volume."""
import argparse, base64, concurrent.futures as futures, hashlib, io, json
import os, re, shutil, subprocess as sp, sys, tarfile, threading, time, uuid
from pathlib import Path

HERE=Path(__file__).resolve().parent
HOME=Path.home()/".pirten-codex"
SECRET=re.compile(rb"(?i)\b(?:sk-|ghp_|github_pat_|AKIA|AIza)[\w-]{10,}|bearer\s+[\w.+/-]{14,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|https?://[^/\s]+:[^/\s]+@|(?:api[_-]?key|password|client_secret|access_token)\s*[:=]\s*['\x22][^'\x22]{9,}")
def check(ok,reason):
    if not ok: raise ValueError(reason)
def sha(b):return hashlib.sha256(b).hexdigest()
def write(p,x):
    tmp=p.with_name(uuid.uuid4().hex+".tmp")
    tmp.write_text(json.dumps(x,ensure_ascii=False,indent=2),encoding="utf8")
    tmp.replace(p)
def read(p):return json.loads(p.read_text(encoding="utf-8-sig"))
def command(args,content=b"",cwd=None,env=None,timeout=90):
    proc=sp.run(args,input=content,cwd=cwd,env=env,capture_output=True,timeout=timeout)
    check(proc.returncode==0,"COMMAND_FAILED_"+Path(args[0]).stem.upper()+"_"+str(proc.returncode))
    return proc.stdout
def git(repo,*args,content=b""):
    return command(["git","-c","core.hooksPath="+os.devnull,"-c","core.fsmonitor=false","-C",str(repo),*args],content)
def head(repo):
    return git(repo,"rev-parse","--verify","HEAD").decode().strip()
def clean(repo):
    check(not git(repo,"status","--porcelain","--untracked-files=normal"),"DIRTY_REPO")
def boundary(name):
    parts=name.split("/")
    check(len(name)<=200 and all(re.fullmatch(r"[\w.-]+",p) and not p.endswith(".")
        and p.lower() not in {"pirten-sources.json",".git",".agents",".codex",".secrets",".ssh",".aws","node_modules","__pycache__","auth.json","credentials.json"}
        and not p.lower().startswith((".env","handoff-"))
        and not p.lower().endswith((".dpapi",".key",".pfx",".pem",".p12")) for p in parts),"PROTECTED_PATH")
def validate(plan,limit):
    jobs=plan["tasks"]
    check(isinstance(jobs,list) and 1<=len(jobs)<=32,"TASK_COUNT")
    n=plan.get("parallel",len(jobs))
    check(type(n)==int and 1<=n<=32,"INVALID_PARALLEL")
    owned=set()
    for job in jobs:
        check(set(job)=={"task","files","acceptance"} and isinstance(job["files"],list) and 1<=len(job["files"])<=48,"TASK_SHAPE")
        check(all(isinstance(job[k],str) and 10<=len(job[k].strip())<=4000 for k in ("task","acceptance"))
          and re.search("测试|验证|test|check",job["acceptance"],re.I)
          and not re.search("仅查看版本|只打印|凑轮|刷量|仅探活",job["task"]),"SHORT_TASK")
        txt=job["task"]+"\n"+job["acceptance"]
        check(not SECRET.search(txt.encode()) and not re.search(r"(?i)git\s+(?:clone|fetch|pull|push)|codex\s+exec|docker\s+exec|[A-Z]:[\\/]|/mnt/|打印环境变量|读取密钥",txt),"TASK_DENIED")
        for name in job["files"]:
            boundary(name)
            key=name.casefold()
            check(not any(k==key or k.startswith(key+"/") or key.startswith(k+"/") for k in owned),"FILE_OVERLAP")
            owned.add(key)
    return min(n,len(jobs),limit)

def snapshot(repo,base):
    meta=git(repo,"ls-tree","-rlz",base)
    paths=set()
    total=0
    for row in meta.split(b"\0")[:-1]:
        entry,raw=row.split(b"\t",1)
        mode,kind,oid,size=entry.split()
        name=raw.decode()
        check(mode in (b"100644",b"100755"),"LINK_OR_SUBMODULE")
        check(not any(x.lower() in {".git",".codex",".agents",".secrets",".ssh",".aws","auth.json","credentials.json"}
            or x.lower().startswith(".env") or x.lower().endswith((".dpapi",".key",".pem",".pfx",".p12"))
            for x in name.split("/")) and not re.fullmatch(r"HANDOFF-task\d+\.md",name,re.I),"PROTECTED_SOURCE")
        check(name.casefold() not in paths and "\\" not in name and ":" not in name,"SOURCE_COLLISION")
        paths.add(name.casefold())
        total+=int(size)
        check(total<=128*1024*1024,"SNAPSHOT_LIMIT")
    data=git(repo,"archive","--format=tar",base)
    with tarfile.open(fileobj=io.BytesIO(data),mode="r:") as tar:
        seen=set()
        for f in tar:
            if f.isdir():continue
            check(f.isfile() and f.name.casefold() in paths,"ARCHIVE_INVALID")
            seen.add(f.name.casefold())
            check(not SECRET.search(tar.extractfile(f).read()),"SENSITIVE_SOURCE")
        check(seen==paths,"EXPORT_MISMATCH")
    return data

def payload(data,job,slot,mode,smoke):
    out=io.BytesIO()
    def add(name,b,mode=0o644):
        member=tarfile.TarInfo(name)
        member.mode=mode
        member.size=len(b)
        target.addfile(member,io.BytesIO(b))
    prompt=("当前为独立执行槽 "+slot+"。只处理本任务，禁止再次派发或取源。先阅读 AGENTS 规则和 session-handoff 技能。"
        "交接文件为 HANDOFF-"+slot+".md，必须按技能填写五个 ## 数字. 标题及正文。工作结束后检查 git diff，禁止提交交接文件。"
        "\n目标 "+job["task"]+"\n独占文件 "+json.dumps(job["files"],ensure_ascii=False)+"\n验收 "+job["acceptance"])
    with tarfile.open(fileobj=out,mode="w") as target:
        with tarfile.open(fileobj=io.BytesIO(data),mode="r:") as source:
            for f in source:
                if f.isfile():add("repo/"+f.name,source.extractfile(f).read(),f.mode&0o755)
        add("task.json",json.dumps(dict(slot=slot,prompt=prompt,files=job["files"],smoke=smoke,
                sandbox="danger-full-access" if mode=="docker" else "workspace-write")).encode())
        for name in ["budget.py","check_calls.py"]:add(name,(HERE/name).read_bytes())
        add("home/config.toml",(HERE.parent/"profiles/worker.toml").read_bytes())
        for name,dest in [("worker-AGENTS.md","AGENTS.md"),("worker-SKILL.md","skills/session-handoff/SKILL.md")]:
            text=(HERE/name).read_text(encoding="utf8").replace("{{SLOT}}",slot)
            interpreter="python3" if mode=="docker" or os.name!="nt" else "python"
            text=text.replace("python3 /opt/pirten-runtime/check_calls.py",interpreter+" ../check_calls.py")
            add("home/"+dest,text.encode())
    return out.getvalue()

def environment(smoke):
    keep="PATH SYSTEMROOT WINDIR PATHEXT COMSPEC USERPROFILE LOCALAPPDATA APPDATA HOME TEMP TMP LANG LC_ALL DOCKER_HOST DOCKER_CONTEXT DOCKER_CONFIG".split()
    env={k:os.environ[k] for k in keep if k in os.environ}
    if not smoke:
        key=os.getenv("PIRTEN_API_KEY")
        if not key and os.name=="nt" and (HOME/"free.dpapi").is_file():
            key=dpapi((HOME/"free.dpapi").read_bytes(),False).decode()
        check(key and not re.search(r"\s",key),"NO_CREDENTIAL")
        env["PIRTEN_API_KEY"]=key
    return env

def local_engine():
    endpoint=os.getenv("DOCKER_HOST")
    if not endpoint or os.getenv("DOCKER_CONTEXT"):
        endpoint=command(["docker","context","inspect","--format","{{.Endpoints.docker.Host}}"]).decode().strip()
    check(endpoint.startswith(("npipe:////./pipe/","unix:///")),"LOCAL_DOCKER_REQUIRED")

def execute(data,cfg,smoke):
    env=environment(smoke)
    if cfg["mode"]=="docker":
        local_engine()
        args=["docker","run","--rm","--pull=never","-i","--cap-drop=ALL","--security-opt=no-new-privileges",
            "--network","none" if smoke else "bridge","--pids-limit=512","--init","--entrypoint=python3"]
        data=env.pop("PIRTEN_API_KEY","").encode()+b"\n"+data
        args += [cfg["image"],"-I","-B","-c",(HERE/"worker.py").read_text(encoding="utf8")]
    else:
        args=[sys.executable,"-I","-B",str(HERE/"worker.py")]
    result=command(args,data,cwd=HERE,env=env,timeout=2300)
    return json.loads(result)

def audit(repo,patch,owned):
    check(patch and len(patch)<=4194304 and not SECRET.search(patch),"EMPTY_OR_SENSITIVE_PATCH")
    check(not re.search(rb"(?m)^(?:new file mode|new mode|deleted file mode) (?:120000|160000)",patch),"INVALID_MODE")
    stats=git(repo,"apply","--numstat","-z","-",content=patch)
    names=[s.split(b"\t",2)[2].decode() for s in stats.split(b"\0")[:-1]]
    check(names and len(names)==len(set(names)) and set(names)<=set(owned),"OUTSIDE_OWNERSHIP")
    for name in names:boundary(name)
    git(repo,"apply","--check","--index","-",content=patch)
    return names

def dpapi(raw,protect):
    import ctypes as c
    class Blob(c.Structure):
        _fields_=[("size",c.c_uint32),("ptr",c.c_void_p)]
    buf=c.create_string_buffer(raw)
    src=Blob(len(raw),c.cast(buf,c.c_void_p))
    dst=Blob()
    method=c.windll.crypt32.CryptProtectData if protect else c.windll.crypt32.CryptUnprotectData
    check(method(c.byref(src),None,None,None,None,1,c.byref(dst)),"DPAPI_FAILED")
    try:return c.string_at(dst.ptr,dst.size)
    finally:c.windll.kernel32.LocalFree(c.c_void_p(dst.ptr))

def lockfile(path):
    # OS-level locks expire when the process ends.
    f=path.open("a+b")
    try:
        if os.name=="nt":
            import msvcrt
            f.seek(0)
            msvcrt.locking(f.fileno(),msvcrt.LK_NBLCK,1)
        else:
            import fcntl
            fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)
    except OSError:
        f.close()
        raise ValueError("BUSY")
    return f

def doctor(cfg):
    if cfg["mode"]=="docker":
        local_engine()
        image=cfg["image"]
        check(re.fullmatch("sha256:[a-f0-9]{64}",image),"PIN_IMAGE_ID")
        check(command(["docker","image","inspect","--format","{{.Id}}",image]).decode().strip()==image,"IMAGE_CHANGED")
        cli=["docker","run","--rm","--pull=never","--network","none","--cap-drop=ALL",
             "--security-opt=no-new-privileges","--entrypoint=codex",image]
    else:
        cli=[shutil.which("codex.exe" if os.name=="nt" else "codex") or "codex"]
    helptext=command(cli+["exec","--help"])
    check(all(x in helptext for x in (b"--no-subagents",b"--effort",b"--sandbox")),"UNSUPPORTED_CLI")
    return {"mode":cfg["mode"],"limit":cfg["limit"],"credentialPresent":bool(os.getenv("PIRTEN_API_KEY") or
        (os.name=="nt" and (HOME/"free.dpapi").is_file())),"cli":True}

def run(repo,state,cfg,plan,smoke):
    n=validate(plan,cfg["limit"])
    doctor(cfg)
    clean(repo)
    base=head(repo)
    data=snapshot(repo,base)
    check(len(data)*n<=768*1024*1024,"REDUCE_PARALLEL")
    if not smoke:
        environment(False)
        check(not (HOME/"rate-limit.json").exists(),"RATE_LIMIT_PAUSED")
    batch=state/(("smoke-" if smoke else "run-")+uuid.uuid4().hex)
    batch.mkdir()
    stop=threading.Event()
    report={"batch":batch.name,"base":base,"mode":cfg["mode"],"parallel":n,"smoke":smoke,
            "tasks":[dict(job,state="queued") for job in plan["tasks"]]}
    mutex=threading.Lock()
    def update(i,**kwargs):
        with mutex:
            report["tasks"][i].update(kwargs)
            write(batch/"status.json",report)
    write(batch/"status.json",report)
    if not smoke:write(state/"latest.json",batch.name)
    def one(i):
        slot="task"+str(i+1)
        job=plan["tasks"][i]
        if stop.is_set():
            update(i,state="held")
            return
        update(i,state="running")
        try:
            result=execute(payload(data,job,slot,cfg["mode"],smoke),cfg,smoke)
            if result.get("error")=="RATE_LIMIT":
                stop.set()
                write(HOME/"rate-limit.json",{"at":int(time.time())})
            body=result.get("body","")
            check(not SECRET.search(body.encode()),"SENSITIVE_HANDOFF")
            (batch/(slot+".md")).write_text(body,encoding="utf8")
            calls=result.get("calls",0)
            update(i,calls=calls,peak=result.get("peak",0),short=not smoke and calls<18)
            if result.get("error"):stop.set()
            if not smoke and calls<18:stop.set()
            if not result.get("patch"):raise ValueError(result.get("error") or "NO_PATCH")
            patch=base64.b64decode(result["patch"],validate=True)
            check(head(repo)==base,"BASE_CHANGED")
            changed=audit(repo,patch,job["files"])
            (batch/(slot+".patch")).write_bytes(patch)
            update(i,state="blocked" if result.get("error") else "review",error=result.get("error"),
                   changed=changed,patch=sha(patch),note=sha(body.encode()))
        except Exception as e:
            stop.set()
            update(i,state="blocked",error=code(e))
    with futures.ThreadPoolExecutor(max_workers=n) as pool:
        list(pool.map(one,range(len(plan["tasks"]))))
    report["pendingReview"]=all(t["state"]=="review" for t in report["tasks"])
    write(batch/"status.json",report)
    return report

def code(e):
    if isinstance(e,ValueError) and re.fullmatch("[A-Z_0-9]+",str(e)):return str(e)
    if isinstance(e,FileNotFoundError):return "MISSING_FILE_OR_TOOL"
    return type(e).__name__

def records(repo,state,args):
    action=args.action
    key=args.batch or (read(state/"latest.json") if (state/"latest.json").exists() else None)
    if not key and action=="status":return {"state":"idle"}
    check(key and re.fullmatch("run-[a-f0-9]{32}",key),"NO_BATCH")
    batch=state/key
    report=read(batch/"status.json")
    check(report["batch"]==key and not report["smoke"],"BATCH_MISMATCH")
    if action=="status":return report
    notes=[]
    for i,entry in enumerate(report["tasks"],1):
        f=batch/("task%d.md"%i)
        body=f.read_text(encoding="utf8") if f.exists() else ""
        check(not SECRET.search(body.encode()),"SENSITIVE_HANDOFF")
        if entry.get("note"):check(sha(body.encode())==entry["note"],"HANDOFF_CHANGED")
        notes.append(body)
    proof=sha((json.dumps(report)+json.dumps(notes)).encode())
    if action=="handoff":
        write(batch/"read.json",proof)
        return {"batch":key,"handoffs":notes,"receipt":proof}
    check(not report.get("applied") and report.get("pendingReview"),"UNSETTLED")
    check((batch/"read.json").exists() and read(batch/"read.json")==args.receipt==proof,"READ_HANDOFF")
    check(head(repo)==report["base"],"BASE_CHANGED")
    clean(repo)
    patches=[]
    for i,entry in enumerate(report["tasks"],1):
        b=(batch/("task%d.patch"%i)).read_bytes()
        check(sha(b)==entry["patch"] and entry["state"]=="review","PATCH_CHANGED")
        audit(repo,b,entry["files"])
        patches.append(b)
    combined=b"".join(patches)
    git(repo,"apply","--check","--index","-",content=combined)
    git(repo,"apply","--index","-",content=combined)
    report["applied"]=True
    write(batch/"status.json",report)
    return {"batch":key,"applied":True,"committed":False}

def main():
    p=argparse.ArgumentParser()
    p.add_argument("--repo",type=Path,default=Path.cwd())
    p.add_argument("--batch")
    p.add_argument("--receipt")
    p.add_argument("--image")
    p.add_argument("action",choices=["source","init","limit","credential","doctor","plan","run","status","handoff","apply","smoke","resume-quota"])
    p.add_argument("value",nargs="?")
    p.add_argument("extra",nargs="*")
    args=p.parse_args()
    if args.action=="source":
        from public_source import build
        check(args.value and "--repo" in sys.argv,"SOURCE_TARGET")
        return build(args.repo.absolute(),[args.value,*args.extra])
    check(not args.extra,"UNEXPECTED_ARGUMENT")
    HOME.mkdir(mode=0o700,parents=True,exist_ok=True)
    if args.action=="credential":
        import getpass
        check(os.name=="nt" and sys.stdin.isatty(),"WINDOWS_TERMINAL_REQUIRED")
        raw=getpass.getpass("Pirten free API key (hidden): ").strip()
        check(raw and not re.search(r"\s",raw),"INVALID_INPUT")
        (HOME/"free.dpapi").write_bytes(dpapi(raw.encode(),True))
        return {"saved":True}
    repo=args.repo.resolve()
    check(Path(git(repo,"rev-parse","--show-toplevel").decode().strip()).resolve()==repo,"REPO_ROOT_REQUIRED")
    state=HOME/sha(os.path.normcase(str(repo)).encode())
    state.mkdir(exist_ok=True)
    cfgfile=state/"profile.json"
    if args.action=="init":
        check(args.value in ("docker","local"),"CHOOSE_MODE")
        cfg=read(HERE.parent/"profiles"/(args.value+".json"))
        if args.image:
            check(args.value=="docker" and re.fullmatch("sha256:[a-f0-9]{64}",args.image),"PIN_IMAGE_ID")
            cfg["image"]=args.image
        if cfgfile.exists():
            cfg["limit"]=read(cfgfile)["limit"]
        with lockfile(HOME/"active.lock"):write(cfgfile,cfg)
        return {"mode":args.value,"profile":str(cfgfile)}
    if args.action in ("status","handoff"):return records(repo,state,args)
    if args.action=="apply":
        with lockfile(HOME/"active.lock"):return records(repo,state,args)
    check(cfgfile.is_file(),"INITIALIZE_MODE_FIRST")
    cfg=read(cfgfile)
    check(cfg["mode"] in ("docker","local") and type(cfg["limit"])==int and 1<=cfg["limit"]<=32,"BAD_PROFILE")
    if args.action=="doctor":return {**doctor(cfg),"paused":(HOME/"rate-limit.json").exists(),"profile":str(cfgfile)}
    if args.action=="limit":
        check(args.value and args.value.isdecimal() and 1<=int(args.value)<=32,"INVALID_LIMIT")
        with lockfile(HOME/"active.lock"):
            cfg["limit"]=int(args.value)
            write(cfgfile,cfg)
        return {"limit":cfg["limit"]}
    if args.action=="resume-quota":
        check(args.value=="confirmed","CONFIRM_QUOTA_FIRST")
        with lockfile(HOME/"active.lock"):(HOME/"rate-limit.json").unlink(missing_ok=True)
        return {"paused":False}
    smoke=args.action=="smoke"
    if smoke:
        plan={"parallel":2,"tasks":[dict(task="验证隔离工作区初始化与 Git 补丁生成",files=["pirten-smoke-"+uuid.uuid4().hex+".txt"],
          acceptance="执行离线测试验证修改仅在当前副本") for _ in range(2)]}
    else:
        check(args.value,"PLAN_REQUIRED")
        plan=read(Path(args.value))
    width=validate(plan,cfg["limit"])
    if args.action=="plan":
        clean(repo)
        base=head(repo)
        snapshot(repo,base)
        return {"mode":cfg["mode"],"base":base,"parallel":width,"count":len(plan["tasks"]),"dispatched":False}
    with lockfile(HOME/"active.lock"):
        if not smoke and (state/"latest.json").exists():
            previous=records(repo,state,argparse.Namespace(action="status",batch=None))
            check(previous.get("applied") or args.batch==previous["batch"] and all(t["state"] not in ("running","queued") for t in previous["tasks"]) and
                  (state/previous["batch"]/"read.json").exists(),"REVIEW_PREVIOUS_BATCH")
        return run(repo,state,cfg,plan,smoke)

if __name__=="__main__":
    try:
        result=main()
        print(json.dumps(result,ensure_ascii=True))
        if result.get("pendingReview") is False:sys.exit(2)
    except Exception as exc:
        print(json.dumps({"error":code(exc),"dispatched":"check status before retry"}))
        sys.exit(1)
