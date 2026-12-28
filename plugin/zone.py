"""Vault-only pinned workspaces. No filesystem path supplied by the model."""
from pathlib import Path
import json,os,re,subprocess as sp,sys,uuid
op,ws,sid,project,source,commit=sys.argv[1:]
def require(v):
    if not v: raise ValueError("invalid or mismatched zone")
require(all(re.fullmatch('[a-f0-9]{64}',v) for v in [ws,sid]))
require(project=='zone-'+sid[:28])
def git(folder,*args):
    return sp.check_output(['git','--no-optional-locks','-C',str(folder),*args],stderr=sp.DEVNULL,text=True).strip()
def verified(path):
    require(path.resolve()==path and not (path/'.git').is_symlink())
    require(git(path,'rev-parse','--show-toplevel')==str(path) and not git(path,'status','--porcelain'))
    return git(path,'rev-parse','HEAD')
os.umask(0o077)
target=Path('/workspace')/project
owner=json.dumps([ws,sid])
if op=='open' and not target.exists():
    stage=Path('/tmp')/('create-'+uuid.uuid4().hex)
    if source:
        require(re.fullmatch(r'/workspace/[a-z][a-z0-9-]{0,39}|/audit/[0-9a-f]{64}/[a-z][a-z0-9_-]{0,31}',source))
        require(verified(Path(source))==commit)
        git('/','clone','-q','--no-local','--depth','1','--no-tags',source,str(stage))
        git(stage,'remote','remove','origin')
        git(stage,'branch','-M','main')
        require(verified(stage)==commit)
    else:
        stage.mkdir()
        git(stage,'init','-q','-b','main')
        git(stage,'-c','user.name=DSH','-c','user.email=local@example.invalid','commit','-q','--allow-empty','-m','Start isolated project')
    (stage/'.git'/'dsh-owner').write_text(owner)
    os.rename(stage,target)
require(verified(target) and (target/'.git'/'dsh-owner').read_text()==owner)
head=verified(target)
if op=='recycle':
    require(head==commit)
    trash=Path('/recovery')
    trash.mkdir(exist_ok=True)
    require(trash.resolve()==trash)
    dest=trash/(sid+'-'+uuid.uuid4().hex)
    os.rename(target,dest)
    print(json.dumps(dict(quarantined=True,receipt=dest.name)))
else: print(json.dumps(dict(head=head)))
