"""Read numeric session evidence only. Executed via docker exec -i."""
import sys, json, subprocess
from pathlib import Path

def usage(file):
    calls = tools = users = 0
    current = peak = total = None
    with file.open(errors="replace") as stream:
        for line in stream:
            try:
                row = json.loads(line)
            except ValueError:
                continue
            data = row.get("payload") or {}
            if row.get("type") == "token_usage_record":
                calls += 1
                current = data.get("usage", {}).get("input_tokens")
                total = data.get("thread_token_usage", {}).get("input_tokens")
                if isinstance(current, int):
                    peak = max(peak or 0, current)
            if row.get("type") == "response_item":
                tools += data.get("type") in ("function_call","custom_tool_call")
                users += data.get("role") == "user"
    state = ("handoff" if calls >= 68 or (peak or 0) >= 180000 else
             "wrap" if calls >= 60 or (peak or 0) >= 160000 else
             "unknown" if not calls or current is None else "observed")
    return dict(calls=calls, tools=tools, userItems=users, lastInput=current,
                peakInput=peak, cumulativeInput=total, budget=state)

def git(root,*args):
    return subprocess.check_output(["git","--no-optional-locks","-C",str(root),*args],
                                   stderr=subprocess.DEVNULL).decode().strip()

def main():
    project,branch,key,base,*slots=sys.argv[1:]
    root=Path("/workspace")/project
    head=git(root,"rev-parse","refs/heads/"+branch)
    dirty=bool(git(root,"status","--porcelain"))
    result=dict(head=head,clean=not dirty,branchMatches=git(root,"branch","--show-current")==branch)
    home=Path("/root/.codex-wt")
    if key=="history":
        files=sorted(home.glob("*/sessions/*/*/*/*.jsonl"),key=lambda f:f.stat().st_mtime,reverse=True)[:20]
        result["recent"]=[usage(f) for f in files]
    elif key:
        result["slots"]={}
        for slot in slots:
            wt=Path("/workspace-wt")/key/slot
            files=list((home/(key+"-"+slot)/"sessions").rglob("*.jsonl"))
            row=usage(max(files,key=lambda f:f.stat().st_mtime)) if files else dict(budget="unknown")
            if (wt/".git").exists():
                row["handoffExists"]=(wt/("HANDOFF-"+slot+".md")).is_file()
                row["uncommitted"]=bool(git(wt,"status","--porcelain"))
                row["commit"]=git(wt,"rev-parse","HEAD")
                paths=git(wt,"diff","--no-renames","--name-only","-z",base+"..HEAD")
                row["paths"]=[p for p in paths.split("\0") if p]
            result["slots"][slot]=row
    print(json.dumps(result))

if __name__=="__main__":
    main()
