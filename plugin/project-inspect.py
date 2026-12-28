"""Read bounded evidence only from ordinary, tracked blobs of one owned Git tree."""
import json, sys, subprocess as sp, re
from pathlib import Path, PurePosixPath

ws,sid,project,head,*merged=sys.argv[1:]
p=Path('/workspace')/project
def require(ok):
    if not ok: raise ValueError('PROJECT_INSPECTION_DENIED')
require(all(re.fullmatch('[a-f0-9]{64}',v) for v in (ws,sid)))
require(project=='zone-'+sid[:28] and p.resolve()==p and (p/'.git').resolve()==p/'.git')
require(json.loads((p/'.git/dsh-owner').read_text())==[ws,sid])
def git(*args):
    return sp.check_output(['git','--no-optional-locks','--no-replace-objects','-C',str(p),*args],
       stdin=sp.DEVNULL,stderr=sp.DEVNULL,timeout=14)
require(re.fullmatch('[a-f0-9]{40}',head) and git('rev-parse','HEAD').decode().strip()==head)
require(Path(git('rev-parse','--show-toplevel').decode().strip())==p)
if merged:
    batch,source,revision=merged
    require(re.fullmatch('[a-f0-9]{64}',batch) and re.fullmatch('[a-f0-9]{40}',revision))
    require(re.fullmatch('/audit/'+batch+'/(?:combined|mix-[0-9a-f]{24})',source))
    plan=Path('/plans')/batch
    require(plan.resolve()==plan and plan.is_file())
    original=json.loads(plan.read_text())
    require(original['w']['project']==project and original['head']==head)
    p=Path(source)
    receipt=p/'.git/dsh-combine.json'
    require(p.resolve()==p and receipt.resolve()==receipt and receipt.is_file())
    key,applied=json.loads(receipt.read_text())
    require(re.fullmatch('[a-f0-9]{64}',key) and applied==revision)
    require(p.name=='combined' or p.name=='mix-'+key[:24])
    require(Path(git('rev-parse','--show-toplevel').decode().strip())==p)
    require(git('rev-parse','HEAD').decode().strip()==revision and git('rev-parse','HEAD^').decode().strip()==head)
    head=revision
query=json.load(sys.stdin)
if query.get('mode')=='overview':
    names=git('ls-tree','--name-only',head).decode('utf8','replace')
    changes=git('diff','--no-ext-diff','--name-only','-z',head+'^',head).split(b'\0') if merged else []
    print(json.dumps(dict(files=names,changedFiles=sum(bool(x) for x in changes))))
    sys.exit(0)
prefix=query['path']
term=query['term'].casefold()
mode=query['mode']
offset=query['offset']
require(mode in ['tree','find','read'] and isinstance(offset,int) and 0<=offset<=100000)
require(not prefix or re.fullmatch(r'[\w-][\w.-]*(?:/[\w-][\w.-]*)*',prefix))
blocks=re.compile(r'(^\.|password|passwd|credentials?|secrets?|auth\.json|token|private|^HANDOFF|^AGENTS?\.md$|\.key$|\.pem$|\.pfx$|\.env$)',re.I)
allowed=re.compile(r'(?i)(?:\.(?:c|cc|cpp|h|hpp|cs|py|rs|go|kt|java|ts|tsx|js|mjs|vue|css|html|md|cmake|toml|txt|json|yaml|yml|xml|swift|csproj)|(?:^|/)(?:Makefile|Dockerfile))$')
found=[]
for row in git('ls-tree','-rlz',head).split(b'\0'):
    if not row:continue
    meta,path=row.split(b'\t',1)
    kind,typ,blob,size=meta.split()
    if kind not in (b'100644',b'100755') or typ!=b'blob':continue
    name=path.decode('utf8','replace')
    if prefix and name!=prefix and not name.startswith(prefix+'/'):continue
    if not allowed.search(name) or any(blocks.search(part) for part in name.split('/')):continue
    if not re.fullmatch(r'[\w-][\w.-]*(?:/[\w-][\w.-]*)*',name):continue
    found.append((name,blob,int(size)))
out={'mode':mode,'eligible':len(found),'rows':[],'next':None}
if mode=='tree':
    names=[name for name,_,_ in found if not term or term in name.casefold()]
    out['matched']=len(names)
    out['rows']=names[offset:offset+55]
    if len(names)>offset+55:out['next']=offset+55
elif mode=='read':
    if len(found)!=1 or found[0][0]!=prefix or found[0][2]>524288:
        print(json.dumps(dict(error='FILE_NOT_READABLE')))
        sys.exit(0)
    raw=git('cat-file','blob',found[0][1])
    require(b'\0' not in raw)
    lines=raw.decode('utf-8','replace').splitlines()
    out['rows']=[dict(path=prefix,line=i+1,text=lines[i][:220]) for i in range(offset,min(len(lines),offset+72))]
    if len(lines)>offset+72:out['next']=offset+72
else:
    require(term and len(term)<=80)
    # Batch object reads avoid invoking hooks, text conversions, or following worktree links.
    pool=found[offset:offset+4500]
    with sp.Popen(['git','--no-replace-objects','-C',str(p),'cat-file','--batch'],stdin=sp.PIPE,stdout=sp.PIPE,stderr=sp.DEVNULL) as batch:
        n=0
        for index,(name,blob,size) in enumerate(pool,offset):
            if size>524288:continue
            if n+size>24000000 or len(out['rows'])>=24:
                out['next']=index
                break
            batch.stdin.write(blob+b'\n')
            batch.stdin.flush()
            require(batch.stdout.readline().split()==[blob,b'blob',str(size).encode()])
            data=batch.stdout.read(size)
            require(batch.stdout.read(1)==b'\n')
            n+=size
            if b'\0' in data:continue
            hits=0
            for i,line in enumerate(data.decode('utf8','replace').splitlines()):
                if term in line.casefold():
                    out['rows'].append(dict(path=name,line=i+1,text=line.strip()[:220]))
                    hits+=1
                    if hits>=3:break
        else:
            if offset+len(pool)<len(found):out['next']=offset+len(pool)
        batch.stdin.close()
        require(batch.wait(timeout=5)==0)
print(json.dumps(out))
