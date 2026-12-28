import sys, json, subprocess, hashlib
from pathlib import Path
from session_metrics import usage

def git(root,*args):
    return subprocess.check_output(["git","--no-optional-locks","-C",str(root),*args],
                                   stderr=subprocess.DEVNULL).decode().rstrip('\n')

def main():
    project,branch,key,base,*slots=sys.argv[1:]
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
            row["running"]=False
            for proc in Path('/proc').glob('[0-9]*/comm'):
                try:
                    if proc.read_text().strip()=='codex' and (proc.parent/'cwd').resolve()==wt:
                        row["running"]=True
                        break
                except OSError:
                    continue
            err=Path("/tmp")/("wt-"+key+"-"+slot)/"agent.err"
            if err.is_file() and not err.is_symlink():
                with err.open("rb") as log:
                    log.seek(max(0,err.stat().st_size-16384))
                    for line in log.read().splitlines():
                        for code in (401,403):
                            if line.startswith(b"ERROR:") and ("unexpected status "+str(code)).encode() in line:
                                row["providerDenied"]=code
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

