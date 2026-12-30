"""Pirten Codex native skill adapter. No daemon, MCP dependency or host volume."""
import argparse, base64, concurrent.futures as futures, hashlib, io, json
import mmap, tempfile, os, re, shutil, subprocess as sp, sys, tarfile, threading, time, uuid
from contextlib import contextmanager
from pathlib import Path
import acceptance
import retention
from content_safety import SECRET, findings
from provider_error import valid_failure, valid_retry

HERE=Path(__file__).resolve().parent
HOME=Path.home()/".pirten-codex"
MODEL="gpt-6.3-astra"
EFFORTS=("high","ultra")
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
def schedule(plan,limit):
    jobs=plan["tasks"]
    check(isinstance(jobs,list) and 1<=len(jobs)<=32,"TASK_COUNT")
    items=plan.get('itemIds',list(range(1,len(jobs)+1)))
    check(isinstance(items,list) and len(items)==len(jobs) and all(type(i)==int and 1<=i<=32 for i in items)
          and len(set(items))==len(items),'INVALID_ITEM_IDS')
    n=plan.get("parallel",len(jobs))
    check(type(n)==int and 1<=n<=32,"INVALID_PARALLEL")
    owned,dirs,latest,levels,edges={},{},{},[],[]
    for i,job in enumerate(jobs):
        check(set(job)=={"task","files","acceptance"} and isinstance(job["files"],list) and 1<=len(job["files"])<=48,"TASK_SHAPE")
        check(all(isinstance(job[k],str) and 10<=len(job[k].strip())<=4000 for k in ("task","acceptance"))
          and re.search("测试|验证|test|check",job["acceptance"],re.I)
          and not re.search("仅查看版本|只打印|凑轮|刷量|仅探活",job["task"]),"SHORT_TASK")
        txt=job["task"]+"\n"+job["acceptance"]
        check(not SECRET.search(txt.encode()) and not re.search(r"(?i)git\s+(?:clone|fetch|pull|push)|codex\s+exec|docker\s+exec|[A-Z]:[\\/]|/mnt/|打印环境变量|读取密钥",txt),"TASK_DENIED")
        parents=set()
        for name in job["files"]:
            boundary(name)
            key=name.casefold()
            parts=name.split("/")
            for j in range(1,len(parts)):
                parent="/".join(parts[:j])
                folded=parent.casefold()
                check(folded not in owned and dirs.setdefault(folded,parent)==parent,"FILE_OVERLAP")
            check(key not in dirs and owned.setdefault(key,name)==name,"FILE_OVERLAP")
            if key in latest:
                prior=latest[key]
                check(prior!=i,"FILE_OVERLAP")
                check(not any(name in old["files"] and old["task"].strip().casefold()==job["task"].strip().casefold()
                              for old in jobs[:i]),"TASK_DUPLICATE")
                parents.add(prior)
            latest[key]=i
        levels.append(max((levels[j]+1 for j in parents),default=0))
        if parents:edges.append({"item":i+1,"after":[p+1 for p in sorted(parents)]})
    waves=[[i+1 for i,v in enumerate(levels) if v==level] for level in range(max(levels)+1)]
    return dict(parallel=min(n,len(waves[0]),limit),waves=waves,dependencies=edges)

def validate(plan,limit):
    return schedule(plan,limit)["parallel"]

def snapshot(repo,base,output=None,*,meta=None):
    if output is None:
        with tempfile.TemporaryDirectory(prefix="pirten-check-") as tmp:
            snapshot(repo,base,Path(tmp)/"source.tar")
            return True
    if meta is None:meta=git(repo,"ls-tree","-rlz",base)
    paths=set()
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
    # Git for Windows otherwise rewrites LF blobs on export, breaking the tree proof.
    git(repo,"-c","core.autocrlf=false","archive","--format=tar","--output="+str(output),base)
    # Scan each full member in a read-only mapping, including matches across chunk boundaries.
    with tarfile.open(output,mode="r:") as tar, mmap.mmap(tar.fileobj.fileno(),0,access=mmap.ACCESS_READ) as view:
        seen=set()
        for f in tar:
            if f.isdir():continue
            check(f.isfile() and f.name.casefold() in paths,"ARCHIVE_INVALID")
            seen.add(f.name.casefold())
            check(not SECRET.search(view,f.offset_data,f.offset_data+f.size),"SENSITIVE_SOURCE")
        check(seen==paths,"EXPORT_MISMATCH")
    return output

def worker_config(provider,effort="high"):
    check(effort in EFFORTS,"INVALID_EFFORT")
    text=(HERE.parent/"profiles/worker.toml").read_text(encoding="utf8")
    default='model_reasoning_effort = "high"'
    check(text.count(default)==1 and f'model = "{MODEL}"' in text.splitlines(),"PROVIDER_CONFIG")
    text=text.replace(default,f'model_reasoning_effort = "{effort}"')
    if provider=="free":return text.encode()
    check(provider=="ws","WEB_ACCOUNT_INVALID")
    for old,new in [('https://free.pirten.com/v1','https://api.pirten.com'),
                    ('supports_websockets = false','supports_websockets = true\nenv_http_headers = { "x-openai-actor-authorization" = "PIRTEN_ACTOR" }')]:
        check(text.count(old)==1,"PROVIDER_CONFIG")
        text=text.replace(old,new)
    return text.encode()

def payload(data,job,slot,mode,smoke,out,provider="free",effort="high"):
    def add(name,b,mode=0o644):
        member=tarfile.TarInfo(name)
        member.mode=mode
        member.size=len(b)
        target.addfile(member,io.BytesIO(b))
    interpreter="python3" if mode=="docker" or os.name!="nt" else "python"
    prompt=("当前为独立执行槽 "+slot+"。只处理本任务，禁止再次派发或取源。先阅读 AGENTS 规则和 session-handoff 技能。"
        "交接文件为 HANDOFF-"+slot+".md，必须按技能填写五个 ## 数字. 标题及正文。工作结束后检查 git diff，禁止提交交接文件。"
        "示例凭据统一用短文本 REDACTED，禁止输出真实凭据或仿真的密钥串。交接及独占报告完成后运行 "+interpreter+" ../content_safety.py 文件相对路径进行本地预检，命中时先脱敏再交付。"
        "\n目标 "+job["task"]+"\n独占文件 "+json.dumps(job["files"],ensure_ascii=False)+"\n验收 "+job["acceptance"])
    with tarfile.open(fileobj=out,mode="w|") as target:
        with tarfile.open(data,mode="r:") as source:
            for f in source:
                if f.isfile():
                    member=tarfile.TarInfo("repo/"+f.name)
                    member.size=f.size
                    member.mode=f.mode&0o755
                    target.addfile(member,source.extractfile(f))
        add("task.json",json.dumps(dict(slot=slot,prompt=prompt,files=job["files"],smoke=smoke,effort=effort,contentPreflight=True,
                sandbox="danger-full-access" if mode=="docker" else "workspace-write")).encode())
        for name in ["budget.py","check_calls.py","content_safety.py"]:add(name,(HERE/name).read_bytes())
        add("home/config.toml",worker_config(provider,effort))
        for name,dest in [("worker-AGENTS.md","AGENTS.md"),("worker-SKILL.md","skills/session-handoff/SKILL.md")]:
            text=(HERE/name).read_text(encoding="utf8").replace("{{SLOT}}",slot)
            interpreter="python3" if mode=="docker" or os.name!="nt" else "python"
            text=text.replace("python3 /opt/pirten-runtime/check_calls.py",interpreter+" ../check_calls.py")
            add("home/"+dest,text.encode())

def web_selection():
    path=HOME/"web"/"limits.json"
    check(path.is_file(),"WEB_ACCOUNT_NOT_SELECTED")
    doc=read(path)
    account=doc["account"]
    check(re.fullmatch(r"p[0-9a-f]{32}",account),"WEB_ACCOUNT_NOT_SELECTED")
    items=[a for a in doc["accounts"] if a["id"]==account]
    check(len(items)==1 and items[0]["provider"] in ("free","ws"),"WEB_ACCOUNT_INVALID")
    limit=items[0]["limit"]
    check(type(limit)==int and limit in (1,2,4,8,16,32) and limit<=items[0]["confirmed"],"WEB_ACCOUNT_INVALID")
    return account,items[0]["provider"],limit

def credential_record(account):
    doc=read(HOME/'web'/'limits.json')
    items=[a for a in doc['accounts'] if a['id']==account]
    check(len(items)==1,'WEB_ACCOUNT_INVALID')
    row=items[0]
    storage=row.get('storage','permanent' if sys.platform=='win32' else 'temporary')
    check(storage in ('temporary','permanent'),'WEB_ACCOUNT_INVALID')
    expires=row.get('expiresAt',0)
    check(type(expires)==int and expires>=0,'WEB_ACCOUNT_INVALID')
    if storage=='temporary' and expires:
        check(expires>time.time_ns()//1000000,'WEB_ACCOUNT_EXPIRED')
    check(storage!='permanent' or expires==0,'WEB_ACCOUNT_INVALID')
    return row,storage

def permanent_credential(account,provider):
    try:
        value=json.loads(command(['node',str(HERE/'credential_store.mjs')],
            json.dumps(dict(root=str(HOME/'web'),account=account,provider=provider)).encode(),timeout=5))
        check(value.get('account')==account and value.get('provider')==provider,'WEB_ACCOUNT_INVALID')
        return value['key'],value['actor']
    except (OSError,ValueError,KeyError,sp.TimeoutExpired):
        raise ValueError('WEB_ACCOUNT_EXPIRED') from None

def web_profile(cfg):
    # An explicit opt-in selects the local panel account, even without a Web server.
    check(sys.platform in ("linux","win32") and cfg["mode"]=="docker","ACCOUNT_REQUIRES_DOCKER")
    account,provider,limit=web_selection()
    selected=dict(cfg,limit=min(cfg["limit"],limit),repoLimit=cfg["limit"],accountLimit=limit,
                  webAccount=account,webProvider=provider)
    # doctor and plan check availability without returning decrypted values.
    record,storage=credential_record(account)
    check(record['provider']==provider,'WEB_ACCOUNT_INVALID')
    if sys.platform=='linux' and storage=='permanent':
        check((HOME/'web'/(account+'.vault')).is_file(),'WEB_ACCOUNT_EXPIRED')
        return selected
    if sys.platform=="win32":
        import web_vault
        check(web_vault.present(HOME/"web",account),"WEB_ACCOUNT_EXPIRED")
        return selected
    try:
        serial=command(["/usr/bin/keyctl","search","@u","user","pirten-codex:"+account],timeout=3).decode().strip()
    except (OSError,ValueError,sp.TimeoutExpired):
        raise ValueError("WEB_ACCOUNT_EXPIRED") from None
    check(re.fullmatch(r"[1-9][0-9]*",serial),"WEB_ACCOUNT_INVALID")
    return dict(selected,webSerial=serial)

def operator_until(cfg):
    # Only the dashboard's account-scoped operator marker can pause Web dispatches.
    if not cfg.get("webAccount"):return 0
    prefix="hold-"+cfg["webAccount"]+"-"
    until=0
    for path in (HOME/"web").glob(prefix+"*"):
        stamp=path.name[len(prefix):]
        if not re.fullmatch(r"[0-9]{13}",stamp) or int(stamp)<=time.time_ns()//1000000:continue
        try:
            marker=b"pirten:operator:no-new-sessions:v1"
            if (not path.is_symlink() and path.is_file() and path.stat().st_size==len(marker)
                    and path.read_bytes()==marker):until=max(until,int(stamp))
        except FileNotFoundError:pass
    return until

@contextmanager
def web_admission(cfg):
    # Coordinate with limits.mjs only for the final check and initial publication.
    # Image checks, snapshots and worker execution stay outside the account lock.
    if not cfg.get("webAccount"):
        yield
        return
    path=HOME/"web"/"limits.lock"
    try:lock=path.open("x")
    except FileExistsError:raise ValueError("WEB_ACCOUNT_BUSY") from None
    try:
        with lock:
            check(web_selection()==(cfg["webAccount"],cfg["webProvider"],cfg["accountLimit"]),"WEB_ACCOUNT_CHANGED")
            check(not operator_until(cfg),"OPERATOR_PAUSED")
            yield
    finally:path.unlink(missing_ok=True)

def capacity(cfg,plan):
    return dict(repoLimit=cfg.get("repoLimit",cfg["limit"]),accountLimit=cfg.get("accountLimit"),
                requestedParallel=plan.get("parallel",len(plan["tasks"])))

def environment(smoke,web_serial=None,provider="free",web_account=None):
    keep="PATH SYSTEMROOT WINDIR PATHEXT COMSPEC USERPROFILE LOCALAPPDATA APPDATA HOME TEMP TMP LANG LC_ALL DOCKER_HOST DOCKER_CONTEXT DOCKER_CONFIG".split()
    env={k:os.environ[k] for k in keep if k in os.environ}
    if not smoke:
        if web_serial or web_account:
            storage='temporary'
            if web_account:
                record,storage=credential_record(web_account)
                check(record['provider']==provider,'WEB_ACCOUNT_INVALID')
            if sys.platform=='linux' and storage=='permanent':
                key,actor=permanent_credential(web_account,provider)
                sep=bool(actor)
            elif sys.platform=="win32":
                import web_vault
                try:key,actor=web_vault.load(HOME/"web",web_account,provider)
                except (OSError,ValueError):raise ValueError("WEB_ACCOUNT_EXPIRED") from None
                sep=bool(actor)
            else:
                check(web_serial,"WEB_ACCOUNT_EXPIRED")
                try:
                    record=command(["/usr/bin/keyctl","pipe",web_serial],timeout=3).decode("ascii")
                except (OSError,ValueError,sp.TimeoutExpired):
                    raise ValueError("WEB_ACCOUNT_EXPIRED") from None
                key,sep,actor=record.partition("\n")
            check(re.fullmatch(r"[a-zA-Z0-9._-]{12,512}",key),"WEB_ACCOUNT_INVALID")
            if provider=="ws":
                check(actor.strip() and re.fullmatch(r"[a-zA-Z0-9._+ /=-]{1,4096}",actor),"WEB_ACCOUNT_INVALID")
                env["PIRTEN_ACTOR"]=actor
            else:check(provider=="free" and not sep,"WEB_ACCOUNT_INVALID")
        else:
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

def safe_meter(row):
    stage=row.get("stage")
    check(stage in {"normal","warn","finish","handoff","commit","stop","invalid","offline"},"BAD_STAGE")
    nums=("calls","peak","lastInput","pendingTools","unmatchedTools","callsToStop","inputToStop")
    check(all(type(row.get(k))==int and row[k]>=0 for k in nums),"BAD_USAGE")
    if 'retry' in row:check(valid_retry(row['retry']),'BAD_RETRY')
    return {**({'retry':row['retry']} if 'retry' in row else {}),**{k:row[k] for k in nums},"stage":stage,"earlyWarning":row.get("earlyWarning") is True,
            "usageHealthy":row.get("usageHealthy") is True}

def execute(data,cfg,smoke,progress=None):
    env=environment(smoke,cfg.get("webSerial"),cfg.get("webProvider","free"),cfg.get("webAccount"))
    prefix=b""
    seal=None
    ref=cfg.get('_ref')
    resume=cfg.get('_resume')
    if cfg["mode"]=="docker":
        local_engine()
        flags=["--pull=never","-i","--cap-drop=ALL","--security-opt=no-new-privileges",
            "--network","none" if smoke else "bridge","--pids-limit=512","--init","--entrypoint=python3",
            cfg['image'],"-I","-B","-c",(HERE/"provider_error.py").read_text(encoding="utf8")+'\n'+(HERE/"worker.py").read_text(encoding="utf8")]
        request=None
        if smoke:
            args=['docker','run','--rm',*flags]
        else:
            if resume:
                seal=retention.lookup(HOME,resume,cfg['image'],command)
                check(not seal.get('usedBy'),'REPAIR_ALREADY_STARTED')
                request={k:seal[k] for k in ('slot','sessionId','base','proof')}
                request.update(calls=resume['calls'],peak=resume['peak'])
                seal.update(usedBy=ref['batch'],sealedAt=0)
                retention.save(retention.seal_path(HOME,seal),seal)
            else:
                seal=retention.create(HOME,ref,cfg['image'],['--log-driver','none',*flags],command)
            args=['docker','start','--attach','--interactive',seal['cid']]
        prefix=json.dumps([env.pop('PIRTEN_API_KEY',''),env.pop('PIRTEN_ACTOR',''),request]).encode()+b'\n'
    else:
        args=[sys.executable,'-I','-B',str(HERE/'worker.py')]
    try:
        result=exchange(args,env,prefix,None if resume else data,progress,ref,seal,smoke)
    finally:
        if seal:
            retention.verify(seal,command)
            seal['sealedAt']=retention.now_ms()
            retention.save(retention.seal_path(HOME,seal),seal)
    if seal:result['sealedAt']=seal['sealedAt']
    return result

def exchange(args,env,prefix,data,progress,ref,seal,smoke):
    recorded=False
    # Consume accounting events during execution. Only the final record can carry a patch.
    with sp.Popen(args,cwd=HERE,env=env,stdin=sp.PIPE,stdout=sp.PIPE,stderr=sp.DEVNULL) as proc:
        timer=threading.Timer(2300,proc.kill)
        timer.start()
        try:
            with proc.stdin as stream:
                stream.write(prefix)
                if data:data(stream)
            result=None
            for line in proc.stdout:
                obj=json.loads(line)
                check(result is None,"DUPLICATE_RESULT")
                if 'sessionId' in obj:
                    check(not smoke and not recorded and set(obj)=={'sessionId','base','proof'} and
                          retention.ID.fullmatch(obj['sessionId']) and retention.HEX.fullmatch(obj['proof']) and
                          re.fullmatch('[a-f0-9]{40}(?:[a-f0-9]{24})?',obj['base']),'SESSION_METADATA')
                    if seal:check(all(seal.get(k,v)==v for k,v in obj.items()),'SESSION_MISMATCH')
                    retention.remember(HOME,ref,obj['sessionId'],'docker' if seal else 'local')
                    if seal:
                        seal.update(obj)
                        retention.save(retention.seal_path(HOME,seal),seal)
                    recorded=True
                elif "stage" in obj:
                    if progress:progress(safe_meter(obj))
                else:result=obj
            check(proc.wait()==0 and isinstance(result,dict),"WORKER_TRANSPORT")
            if not smoke:
                result['sessionRecorded']=recorded
                if not recorded:result['error']=result.get('error') or 'SESSION_ID_MISSING'
            return result
        finally:
            timer.cancel()
            if proc.poll() is None:proc.kill()

def replay_tree(repo,base,combined):
    # Verify the combined diff against a separate index before touching the real worktree.
    import tempfile
    with tempfile.TemporaryDirectory(prefix="pirten-review-") as tmp:
        env=dict(os.environ,GIT_INDEX_FILE=str(Path(tmp)/"index"))
        def isolated(*args,content=b""):
            return command(["git","-c","core.hooksPath="+os.devnull,"-c","core.fsmonitor=false",
                            "-C",str(repo),*args],content,env=env)
        isolated("read-tree",base)
        isolated("apply","--cached","-",content=combined)
        return isolated("write-tree").decode().strip()

def audit(repo,patch,owned,check_index=True):
    check(bool(patch),"EMPTY_PATCH")
    check(len(patch)<=4194304,"PATCH_TOO_LARGE")
    check(not SECRET.search(patch),"SENSITIVE_PATCH")
    check(not re.search(rb"(?m)^(?:new file mode|new mode|deleted file mode) (?:120000|160000)",patch),"INVALID_MODE")
    stats=git(repo,"apply","--numstat","-z","-",content=patch)
    names=[s.split(b"\t",2)[2].decode() for s in stats.split(b"\0")[:-1]]
    check(names and len(names)==len(set(names)) and set(names)<=set(owned),"OUTSIDE_OWNERSHIP")
    for name in names:boundary(name)
    if check_index:git(repo,"apply","--check","--index","-",content=patch)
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
    check(all(x in helptext for x in (b"--no-subagents",b"--effort",b"--sandbox",b"--dangerously-bypass-hook-trust")),"UNSUPPORTED_CLI")
    network=dict(checked=False,code='NOT_CHECKED',scope='docker-bridge' if cfg['mode']=='docker' else 'host',
                 modelRequest=False,authenticated=False)
    if cfg.get('_checkNetwork'):
        import runpy
        diagnose=runpy.run_path(str(HERE/'network-check.py'))['diagnose']
        network=diagnose(cfg.get('webProvider','free'),cfg.get('image') if cfg['mode']=='docker' else None)
    return {"network":network,"mode":cfg["mode"],"limit":cfg["limit"],"repoLimit":cfg.get("repoLimit",cfg["limit"]),
        "accountLimit":cfg.get("accountLimit"),"operatorUntil":operator_until(cfg),"credentialPresent":bool(cfg.get("webAccount") or os.getenv("PIRTEN_API_KEY") or
        (os.name=="nt" and (HOME/"free.dpapi").is_file())),"cli":True}

def quota_until():
    file=HOME/'rate-limit.json'
    until=read(file).get('until',0) if file.exists() else 0
    check(type(until) is int and until>=0,'BAD_QUOTA_HOLD')
    return until

def hold_quota(delay):
    now=int(time.time())
    seconds=delay if type(delay) is int and 0<=delay<=99999999 else 0
    write(HOME/'rate-limit.json',dict(at=now,until=max(quota_until(),now+seconds if seconds else 0)))

def stream_state():
    file=HOME/"transport.json"
    return read(file) if file.exists() else {"paused":False,"events":[]}

def record_stream(batch,slot,reason,now):
    # All CLI dispatches share active.lock. Concurrent slots also hold the batch mutex here.
    file=HOME/"transport-policy.json"
    policy=read(file) if file.exists() else {}
    threshold=policy.get("threshold",3)
    window=policy.get("windowSeconds",60)
    check(type(threshold)==int and 2<=threshold<=32 and type(window)==int and 5<=window<=3600,"TRANSPORT_POLICY_INVALID")
    state=stream_state()
    key=batch+"/"+slot
    events=[e for e in state["events"] if e["at"]>=now-window]
    if not any(e["slot"]==key for e in events):events.append(dict(slot=key,at=now,reason=reason))
    write(HOME/"transport.json",dict(paused=state["paused"] or len(events)>=threshold,
          events=events,threshold=threshold,windowSeconds=window))

def run(repo,state,cfg,plan,smoke,parent=None):
    # Independent readers share one immutable archive for the lifetime of this batch.
    with tempfile.TemporaryDirectory(prefix="pirten-snapshot-") as tmp:
        return run_snapshot(repo,state,cfg,plan,smoke,parent,Path(tmp)/"source.tar")

def run_snapshot(repo,state,cfg,plan,smoke,parent,archive):
    limits=capacity(cfg,plan)
    layout=schedule(plan,cfg["limit"])
    n=layout["parallel"]
    ids=layout["waves"][0]
    original=plan["tasks"]
    stable=plan.get("itemIds",list(range(1,len(original)+1)))
    remaining=[j for i,j in enumerate(original,1) if i not in ids]
    deferred={"parallel":plan.get("parallel",len(original)),"tasks":remaining,
              "itemIds":[item for i,item in enumerate(stable,1) if i not in ids]} if remaining else None
    plan={"tasks":[original[i-1] for i in ids]}
    doctor(cfg)
    clean(repo)
    base=head(repo)
    if parent and parent.get("continuation"):check(parent["head"]==base,"BASE_CHANGED")
    if parent and parent.get('emergency'):check(parent['base']==base,'BASE_CHANGED')
    data=snapshot(repo,base,archive)
    if not smoke:
        check(not stream_state()["paused"],"TRANSPORT_HOLD")
        if not cfg.get("webAccount"):environment(False)
        check(not (HOME/"rate-limit.json").exists(),"RATE_LIMIT_PAUSED")
    batch=state/(("smoke-" if smoke else "run-")+uuid.uuid4().hex)
    stop=threading.Event()
    report={"batch":batch.name,"parent":parent,"base":base,"mode":cfg["mode"],"parallel":n,"smoke":smoke,
            "tasks":[dict(job,state="queued") for job in plan["tasks"]]}
    if cfg.get("webAccount"):
        report.update(webAccount=cfg["webAccount"],provider=cfg.get('webProvider'),webPid=os.getpid(),startedAt=time.time_ns()//1000000,
                      peakRunning=0,**limits)
    if not smoke:report.update(model=MODEL,effort=cfg.get("effort","high"))
    report.update(image=cfg.get("image"),currentItems=[stable[i-1] for i in ids],
                  originBatch=parent.get('originBatch',parent['batch']) if parent else batch.name,
                  dependencies=[dict(item=stable[e['item']-1],after=[stable[i-1] for i in e['after']])
                                for e in layout['dependencies']],remaining=len(remaining))
    with web_admission(cfg):
        batch.mkdir()
        if deferred:
            write(batch/"remaining.json",deferred)
            report["queueDigest"]=sha((batch/"remaining.json").read_bytes())
        write(batch/"status.json",report)
        if not smoke:write(state/"latest.json",batch.name)
    mutex=threading.Lock()
    def update(i,**kwargs):
        with mutex:
            entry=report["tasks"][i]
            if kwargs.get("state")=="running" and stop.is_set():kwargs["state"]="held"
            entry.update(kwargs)
            if kwargs.get("state")=="running" and "peakRunning" in report:
                report["peakRunning"]=max(report["peakRunning"],sum(t["state"]=="running" for t in report["tasks"]))
            if entry["state"] in ("held","blocked","review") or "budget" in kwargs:
                write(batch/("task%d.checkpoint.json"%(i+1)),dict(version=1,batch=batch.name,
                      parent=parent,base=base,slot=i+1,requiresReview=True,**entry))
            write(batch/"status.json",report)
    def one(i):
        slot="task"+str(i+1)
        job=plan["tasks"][i]
        update(i,state="running")
        if report["tasks"][i]["state"]=="held":return
        try:
            def package(stream):payload(data,job,slot,cfg["mode"],smoke,stream,cfg.get("webProvider","free"),cfg.get("effort","high"))
            if stop.is_set():
                update(i,state="held")
                return
            ref=dict(repo=state.name,batch=batch.name,slot=slot)
            result=execute(package,dict(cfg,_ref=ref),smoke,
                           lambda m:update(i,budget=m,calls=m["calls"],peak=m["peak"],**({"retry":m["retry"]} if "retry" in m else {})))
            calls=result.get("calls",0)
            check(type(calls)==int and calls>=0,"BAD_USAGE")
            if result.get('providerFailure') is not None:
                check(valid_failure(result['providerFailure']),'BAD_PROVIDER_FAILURE')
                update(i,providerFailure=result['providerFailure'])
                result['error']=result.get('error') or result['providerFailure']['code']
            if result.get('retry') is not None:
                check(valid_retry(result['retry']),'BAD_RETRY')
                update(i,retry=result['retry'])
            meter=None
            if result.get("budget"):
                meter=safe_meter(result["budget"])
                if not smoke:
                    if meter["stage"]=="stop" or meter["calls"]>=86 or meter["peak"]>=225000:result["error"]=result.get("error") or "BUDGET_STOP"
                    if meter["pendingTools"] or meter["unmatchedTools"]:result["error"]=result.get("error") or "TOOL_RESULT_PENDING"
                    if not meter["usageHealthy"] or not meter["calls"] or not meter["peak"] or meter["stage"] in ("invalid","offline") or meter["calls"]!=calls:
                        result["error"]=result.get("error") or "TELEMETRY_UNAVAILABLE"
            elif not smoke:
                result["error"]=result.get("error") or "TELEMETRY_UNAVAILABLE"
            # Close admission before publishing any result metadata, including the ID marker.
            if result.get("error") or (not smoke and calls<18):
                with mutex:stop.set()
            if 'sessionRecorded' in result:
                update(i,sessionRecorded=result['sessionRecorded'],sealedAt=result.get('sealedAt'))
            if not smoke and result.get("error") in ("STREAM_DECODE","STREAM_SEND","STREAM_DISCONNECTED"):
                with mutex:record_stream(batch.name,slot,result["error"],int(time.time()))
                update(i,streamFailure=result["error"],replayAllowed=False)
            if meter:update(i,budget=meter)
            if result.get("error")=="RATE_LIMIT" or (result.get('providerFailure') or {}).get('code')=='RATE_LIMIT':
                with mutex:hold_quota(result.get('retryAfter'))
            body=result.get("body","")
            if SECRET.search(body.encode()):
                update(i,handoffFindings=findings(body.encode()))
                body=""
                result["error"]=result.get("error") or "SENSITIVE_HANDOFF"
            (batch/(slot+".md")).write_text(body,encoding="utf8")
            if result.get("error"):stop.set()
            update(i,calls=calls,peak=result.get("peak",0),short=not smoke and calls<18,note=sha(body.encode()),handoffExists=bool(body.strip()))
            if result.get('error'):update(i,workerError=result['error'])
            if not result.get("patch"):raise ValueError(result.get("error") or "NO_PATCH")
            patch=base64.b64decode(result["patch"],validate=True)
            if len(patch)<=4194304 and SECRET.search(patch):update(i,patchFindings=findings(patch))
            changed=audit(repo,patch,job["files"],check_index=False)
            (batch/(slot+".patch")).write_bytes(patch)
            update(i,changed=changed,patch=sha(patch))
            check(head(repo)==base,"BASE_CHANGED")
            git(repo,"apply","--check","--index","-",content=patch)
            update(i,state="blocked" if result.get("error") else "review",error=result.get("error"),
                   changed=changed,patch=sha(patch),note=sha(body.encode()))
        except Exception as e:
            stop.set()
            update(i,state="blocked",error=code(e))
    with futures.ThreadPoolExecutor(max_workers=n) as pool:
        list(pool.map(one,range(len(plan["tasks"]))))
    report.pop("webPid",None)
    report["pendingReview"]=all(t["state"]=="review" for t in report["tasks"])
    write(batch/"status.json",report)
    return report

def code(e):
    if isinstance(e,ValueError) and re.fullmatch("[A-Z_0-9]+",str(e)):return str(e)
    if isinstance(e,FileNotFoundError):return "MISSING_FILE_OR_TOOL"
    return type(e).__name__

def candidate_tests(repo,batch,report,cfg,tree,proof,runner):
    check(cfg["mode"]==report["mode"]=="docker","VERIFY_REQUIRES_DOCKER")
    check(cfg["image"]==report["image"] and re.fullmatch(r"sha256:[a-f0-9]{64}",cfg["image"]),"IMAGE_CHANGED")
    receipt=batch/"project-tests.json"
    # A failed or interrupted rerun must never leave a prior pass looking current.
    receipt.unlink(missing_ok=True)
    local_engine()
    fmt=git(repo,"rev-parse","--show-object-format").decode().strip()
    meta=git(repo,"ls-tree","-rlz",tree)
    digest=acceptance.manifest(meta,fmt)
    with tempfile.TemporaryDirectory(prefix="pirten-verify-") as tmp:
        archive=snapshot(repo,tree,Path(tmp)/"candidate.tar",meta=meta)
        result=acceptance.run(cfg["image"],archive,runner,digest,fmt,environment(True))
    check(head(repo)==report["base"],"BASE_CHANGED")
    clean(repo)
    row=dict(result,runner=runner,tree=tree,base=report["base"],image=report["image"],manifest=digest,
             testedAt=time.time_ns()//1000000)
    write(receipt,dict(batch=batch.name,receipt=proof,result=row))
    return row

def review_material(batch,report):
    notes=[]
    for i,entry in enumerate(report["tasks"],1):
        f=batch/("task%d.md"%i)
        body=f.read_text(encoding="utf8") if f.exists() else ""
        check(not SECRET.search(body.encode()),"SENSITIVE_HANDOFF")
        if entry.get("note"):check(sha(body.encode())==entry["note"],"HANDOFF_CHANGED")
        if entry.get("patch"):
            check(sha((batch/("task%d.patch"%i)).read_bytes())==entry["patch"],"PATCH_CHANGED")
        notes.append(body)
    original={k:v for k,v in report.items() if k not in ("applied","appliedTree")}
    return notes,sha((json.dumps(original)+json.dumps(notes)).encode())

def recorded_tests(batch,report,proof=None):
    try:
        record=read(batch/"project-tests.json")
        row=record["result"]
        if proof is None:
            _,proof=review_material(batch,report)
            if read(batch/"read.json")!=proof:return {}
        if (record["batch"]!=batch.name or proof!=record["receipt"] or
            report["base"]!=row["base"] or report.get("image")!=row["image"] or
            report.get("appliedTree",row["tree"])!=row["tree"] or row["runner"] not in acceptance.RUNNERS or
            not re.fullmatch(r"[a-f0-9]{40}(?:[a-f0-9]{24})?",row["tree"]) or
            not re.fullmatch(r"[a-f0-9]{64}",row["manifest"]) or
            len(row["tree"])!=len(report["base"]) or type(row["testedAt"])!=int or row["testedAt"]<=0):return {}
        result=acceptance.outcome(row)
        if result["ok"] is not row["ok"]:return {}
        limits={k:row["cgroupLimits"][k] for k in ("cpu","memory","pids")}
        if not all(type(v) is bool for v in limits.values()):return {}
        return {"projectTests":dict(result,cgroupLimits=limits,
                **{k:row[k] for k in ("runner","tree","base","image","manifest","testedAt")})}
    except (OSError,TypeError,ValueError,KeyError):return {}

def repair_tip(state,report):
    key=report['batch']
    latest=read(state/'latest.json')
    if latest==key:return
    check(isinstance(latest,str) and retention.BATCH.fullmatch(latest),'READ_HANDOFF')
    directory=state/latest
    tip=read(directory/'status.json')
    parent=tip.get('parent') or {}
    slot=parent.get('slot','')
    check(isinstance(slot,str) and retention.SLOT.fullmatch(slot),'READ_HANDOFF')
    index=int(slot[4:])-1
    check(tip.get('batch')==latest and parent.get('emergency') is True and parent.get('batch')==key
          and parent.get('base')==report['base'] and tip.get('originBatch')==report.get('originBatch',key)
          and all(tip.get(k)==report.get(k) for k in ('base','mode','image','webAccount','provider','effort'))
          and not tip.get('applied') and not tip.get('smoke') and 'pendingReview' in tip
          and len(tip.get('tasks',[]))==1 and index<len(report['tasks'])
          and tip['tasks'][0].get('state') in ('review','blocked')
          and all(tip['tasks'][0].get(k)==report['tasks'][index].get(k) for k in ('task','files','acceptance'))
          and parent.get('callsBefore')==report['tasks'][index].get('calls'),'READ_HANDOFF')
    _,proof=review_material(directory,tip)
    check((directory/'read.json').is_file() and read(directory/'read.json')==proof,'READ_HANDOFF')


def records(repo,state,args,cfg=None):
    action=args.action
    key=args.batch or (read(state/"latest.json") if (state/"latest.json").exists() else None)
    if not key and action=="status":return {"state":"idle"}
    check(key and re.fullmatch("run-[a-f0-9]{32}",key),"NO_BATCH")
    batch=state/key
    report=read(batch/"status.json")
    check(report["batch"]==key and not report["smoke"],"BATCH_MISMATCH")
    if action=="status":return {**report,**recorded_tests(batch,report)}
    if action=="recover":
        # Caller holds the global OS lock. Never restart or mark interrupted work complete.
        check(read(state/"latest.json")==key,"NOT_LATEST")
        for i,entry in enumerate(report["tasks"],1):
            if entry["state"] not in ("running","queued"):continue
            entry.update(state="held" if entry["state"]=="queued" else "blocked",
                         error="ORCHESTRATOR_INTERRUPTED")
            write(batch/("task%d.checkpoint.json"%i),dict(version=1,batch=key,base=report["base"],
                  slot=i,parent=report.get("parent"),requiresReview=True,**entry))
        report.pop("webPid",None)
        if "pendingReview" not in report:
            report["pendingReview"]=all(t["state"]=="review" for t in report["tasks"])
        write(batch/"status.json",report)
        return report
    notes,proof=review_material(batch,report)
    if action=="emergency":
        check(args.batch and args.receipt==proof and read(batch/"read.json")==proof,"READ_HANDOFF")
        repair_tip(state,report)
        check(not report.get('applied') and 'pendingReview' in report and report['mode']==cfg['mode']=='docker', 'REPAIR_NOT_ALLOWED')
        check(report.get('image')==cfg['image'] and report.get('webAccount')==cfg.get('webAccount'), 'REPAIR_SCOPE_CHANGED')
        check(report['base']==head(repo),'BASE_CHANGED')
        check(args.value and retention.SLOT.fullmatch(args.value),'INVALID_SLOT')
        index=int(args.value[4:])-1
        check(index<len(report['tasks']),'INVALID_SLOT')
        item=report['tasks'][index]
        ref=dict(repo=state.name,batch=key,slot=args.value,calls=item.get('calls'),peak=item.get('peak'))
        check(item['state']=='blocked' or item.get('short'),'REPAIR_NOT_NEEDED')
        check(retention.seal_path(HOME,ref).is_file(),'NO_SEALED_SESSION')
        meter=item.get('budget') or {}
        check((item.get('providerFailure') or {}).get('code') not in ('REVIEW_REQUIRED','SESSION_LIMIT','MODEL_MISMATCH')
              and item.get('error') not in ('AUTH_DENIED','RULES_CHANGED','SENSITIVE_HANDOFF','SENSITIVE_PATCH','OUTSIDE_OWNERSHIP')
              and type(ref['calls']) is int and 0<ref['calls']<68 and type(ref['peak']) is int and 0<ref['peak']<180000
              and meter.get('calls')==ref['calls'] and meter.get('peak')==ref['peak']
              and meter.get('pendingTools')==meter.get('unmatchedTools')==0,'REPAIR_NOT_ALLOWED')
        check(not (HOME/'rate-limit.json').exists(),'RATE_LIMIT_PAUSED')
        local_engine()
        sealed=retention.lookup(HOME,ref,cfg['image'],command)
        check(not sealed.get('usedBy'),'REPAIR_ALREADY_STARTED')
        check(report.get('provider')==cfg.get('webProvider'),'REPAIR_SCOPE_CHANGED')
        job={k:item[k] for k in ('task','files','acceptance')}
        parent=dict(batch=key,originBatch=report.get('originBatch',key),slot=args.value,base=report['base'],emergency=True,callsBefore=ref['calls'])
        return run(repo,state,dict(cfg,_resume=ref,effort=report['effort']),dict(parallel=1,tasks=[job],itemIds=[report.get("currentItems",list(range(1,len(report["tasks"])+1)))[index]]),False,parent)
    if action=="next":
        check(key==read(state/"latest.json") and report.get("applied") and report.get("remaining"),"NO_PENDING_QUEUE")
        check(not args.value and report["mode"]==cfg["mode"] and report.get("image")==cfg.get("image"),"PLAN_CHANGED")
        cfg=dict(cfg,effort=cfg.get("effort",report.get("effort","high")))
        check(cfg["effort"] in EFFORTS,"INVALID_EFFORT")
        check(args.receipt==proof and read(batch/"read.json")==proof,"READ_HANDOFF")
        check(all(t.get("handoffExists") and not t["short"] and t["state"]=="review" and not t.get("error")
                  for t in report["tasks"]),"REVIEW_REQUIRED")
        queued=(batch/"remaining.json").read_bytes()
        check(sha(queued)==report["queueDigest"],"PLAN_CHANGED")
        plan=json.loads(queued)
        clean(repo)
        current=head(repo)
        check(git(repo,"rev-list","--parents","-1",current).decode().split()==[current,report["base"]]
              and git(repo,"rev-parse",current+"^{tree}").decode().strip()==report["appliedTree"],"BASE_CHANGED")
        verified=[]
        for i,t in enumerate(report["tasks"],1):
            patch=(batch/("task%d.patch"%i)).read_bytes()
            check(sha(patch)==t["patch"],"PATCH_CHANGED")
            audit(repo,patch,t["files"],check_index=False)
            verified.append(patch)
        check(replay_tree(repo,report["base"],b"".join(verified))==report["appliedTree"],"INDEX_CHANGED")
        return run(repo,state,cfg,plan,False,dict(batch=key,originBatch=report.get("originBatch",key),base=report["base"],head=current,
                   applied=True,baseChanged=True,continuation=True))
    if action=="verify-read":
        check((batch/"read.json").exists() and read(batch/"read.json")==proof,"READ_HANDOFF")
        return proof
    if action=="handoff":
        check("pendingReview" in report and all(t["state"] not in ("running","queued") for t in report["tasks"]),"BATCH_IN_PROGRESS")
        write(batch/"read.json",proof)
        return {"batch":key,"handoffs":notes,"receipt":proof,"base":report["base"],**recorded_tests(batch,report,proof),
                "baseChanged":head(repo)!=report["base"],"parent":report.get("parent"),
                "remaining":report.get("remaining",0),"dependencies":report.get("dependencies",[]),
                "currentItems":report.get("currentItems"),"originBatch":report.get("originBatch",key),
                "evidence":[{k:t.get(k) for k in ("state","error","workerError","providerFailure","retry","handoffFindings","patchFindings","budget","changed","patch","handoffExists","short","acceptance","files","sessionRecorded","sealedAt")} for t in report["tasks"]]}
    check(action in ("apply","verify"),"UNEXPECTED_ACTION")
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
    expected=replay_tree(repo,report["base"],combined)
    checks={}
    runner=args.value if action=="verify" else args.verify
    if action=="verify" or runner:
        check(runner in acceptance.RUNNERS,"INVALID_RUNNER")
        result=candidate_tests(repo,batch,report,cfg,expected,proof,runner)
        checks["projectTests"]=result
        if action=="verify" or not result["ok"]:
            return {"batch":key,"applied":False,"dispatched":False,**checks}
    check(head(repo)==report["base"],"BASE_CHANGED")
    clean(repo)
    git(repo,"apply","--check","--index","-",content=combined)
    git(repo,"apply","--index","-",content=combined)
    report["appliedTree"]=git(repo,"write-tree").decode().strip()
    check(report["appliedTree"]==expected,"INDEX_CHANGED")
    report["applied"]=True
    write(batch/"status.json",report)
    return {"batch":key,"applied":True,"committed":False,"remaining":report.get("remaining",0),"receipt":proof,**checks}

def main():
    p=argparse.ArgumentParser()
    p.add_argument("--repo",type=Path,default=Path.cwd())
    p.add_argument("--batch")
    p.add_argument("--receipt")
    p.add_argument("--image")
    p.add_argument("--account","--web-account",dest="web_account",action="store_true",help="Use the selected local panel account in Docker")
    p.add_argument("--effort",type=str.lower,choices=EFFORTS,help="Reasoning effort for plan/run (default high) or next (inherits)")
    p.add_argument("--network",action="store_true",help="Check DNS, TCP and verified TLS with doctor, without model requests")
    p.add_argument("--verify",choices=acceptance.RUNNERS,help="Require a fresh offline suite to pass before apply")
    p.add_argument("action",choices=["sessions","prune","emergency","source","init","limit","credential","doctor","plan","run","status","recover","handoff","verify","apply","next","smoke","resume-transport","resume-quota"])
    p.add_argument("value",nargs="?")
    p.add_argument("extra",nargs="*")
    args=p.parse_args()
    if args.effort:check(args.action in ("plan","run","next"),"EFFORT_ACTION")
    if args.network:check(args.action=="doctor","NETWORK_ACTION")
    if args.verify:check(args.action=="apply","VERIFY_ACTION")
    if args.action=="verify":check(args.value in acceptance.RUNNERS,"INVALID_RUNNER")
    if args.action=="apply":check(args.value is None,"UNEXPECTED_ARGUMENT")
    if args.web_account:check(args.action in ("doctor","plan","run","next","emergency"),"WEB_ACCOUNT_ACTION")
    if args.action=="source":
        from public_source import build
        check(args.value and "--repo" in sys.argv,"SOURCE_TARGET")
        if args.value=="-":
            check(not args.extra,"UNEXPECTED_ARGUMENT")
            urls=json.load(sys.stdin)
            check(isinstance(urls,list) and all(isinstance(u,str) for u in urls),"SOURCE_URL")
        else:
            urls=[args.value,*args.extra]
        return build(args.repo.absolute(),urls)
    check(not args.extra,"UNEXPECTED_ARGUMENT")
    HOME.mkdir(mode=0o700,parents=True,exist_ok=True)
    if args.action=='sessions':
        return dict(limit=retention.LIMIT,sessions=retention.history(HOME))
    if args.action=='prune':
        with lockfile(HOME/'active.lock'):return retention.collect(HOME,command,local_engine)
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
    if args.action in ("status","handoff"):
        report=records(repo,state,args)
        if stream_state()["paused"]:return {**report,"transportHold":True}
        return report
    if args.action=="recover" or args.action=="apply" and not args.verify:
        with lockfile(HOME/"active.lock"):return records(repo,state,args)
    check(cfgfile.is_file(),"INITIALIZE_MODE_FIRST")
    cfg=read(cfgfile)
    check(cfg["mode"] in ("docker","local") and type(cfg["limit"])==int and 1<=cfg["limit"]<=32,"BAD_PROFILE")
    check(not {"_resume","_ref","_checkNetwork","webAccount","webSerial","webProvider","effort","accountLimit","repoLimit"}.intersection(cfg),"BAD_PROFILE")
    if args.web_account:cfg=web_profile(cfg)
    if args.effort:cfg=dict(cfg,effort=args.effort)
    if args.action in ("verify","apply"):
        with lockfile(HOME/"active.lock"):return records(repo,state,args,cfg)
    if args.action=="resume-transport":
        check(args.value=="confirmed","CHECK_TRANSPORT_FIRST")
        with lockfile(HOME/"active.lock"):
            check(stream_state()["paused"],"NO_TRANSPORT_HOLD")
            write(HOME/"transport.json",{"paused":False,"events":[]})
        return {"transportHold":False,"dispatched":False}
    if args.action=="doctor":return {**doctor(dict(cfg,_checkNetwork=args.network)),"transportHold":stream_state()["paused"],"paused":(HOME/"rate-limit.json").exists(),"quotaUntil":quota_until(),"profile":str(cfgfile)}
    if args.action=="limit":
        check(args.value and args.value.isdecimal() and 1<=int(args.value)<=32,"INVALID_LIMIT")
        with lockfile(HOME/"active.lock"):
            cfg["limit"]=int(args.value)
            write(cfgfile,cfg)
        return {"limit":cfg["limit"]}
    if args.action=="resume-quota":
        check(args.value=="confirmed","CONFIRM_QUOTA_FIRST")
        with lockfile(HOME/"active.lock"):
            check(time.time()>=quota_until(),"RATE_LIMIT_PAUSED")
            (HOME/"rate-limit.json").unlink(missing_ok=True)
        return {"paused":False}
    if args.action in ("next","emergency"):
        check(args.batch and args.receipt,"READ_HANDOFF")
        with lockfile(HOME/"active.lock"):
            retention.history(HOME)
            return records(repo,state,args,cfg)
    smoke=args.action=="smoke"
    if smoke:
        plan={"parallel":2,"tasks":[dict(task="验证隔离工作区初始化与 Git 补丁生成",files=["pirten-smoke-"+uuid.uuid4().hex+".txt"],
          acceptance="执行离线测试验证修改仅在当前副本") for _ in range(2)]}
    else:
        check(args.value,"PLAN_REQUIRED")
        plan=read(Path(args.value))
    layout=schedule(plan,cfg["limit"])
    if args.action=="plan":
        clean(repo)
        base=head(repo)
        snapshot(repo,base)
        return {"mode":cfg["mode"],"base":base,**layout,**capacity(cfg,plan),"operatorUntil":operator_until(cfg),
                "count":len(plan["tasks"]),"dispatched":False,
                "model":MODEL,"effort":cfg.get("effort","high")}
    with lockfile(HOME/"active.lock"):
        parent=None
        if not smoke:
            retention.history(HOME)
            retention.collect(HOME,command,local_engine)
        if not smoke and (state/"latest.json").exists():
            previous=records(repo,state,argparse.Namespace(action="status",batch=None))
            check(previous.get("applied") or args.batch==previous["batch"] and all(t["state"] not in ("running","queued") for t in previous["tasks"]) and
                  (state/previous["batch"]/"read.json").exists(),"REVIEW_PREVIOUS_BATCH")
            if not previous.get("applied"):
                records(repo,state,argparse.Namespace(action="verify-read",batch=args.batch))
            parent={"batch":previous["batch"],"base":previous["base"],"baseChanged":head(repo)!=previous["base"],
                    "applied":bool(previous.get("applied"))}
        return run(repo,state,cfg,plan,smoke,parent)

if __name__=="__main__":
    try:
        result=main()
        print(json.dumps(result,ensure_ascii=True))
        if result.get("network",{}).get("checked") and not result["network"].get("ok"):sys.exit(2)
        if result.get("pendingReview") is False or (result.get("applied") is False and result.get("projectTests",{}).get("ok") is False):sys.exit(2)
    except Exception as exc:
        print(json.dumps({"error":code(exc),"dispatched":"check status before retry"}))
        sys.exit(1)
