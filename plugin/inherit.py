"""Verify all sources before dispatch. Never execute code in the archive vault."""
from pathlib import Path
import json, os, re, sys, subprocess as sp, uuid
parent,project,base=sys.argv[1:]
assert re.fullmatch('[a-f0-9]{64}',parent) and re.fullmatch('zone-[a-f0-9]{28}',project)
root=Path('/workspace')/project
audit=Path('/audit')/parent
def git(folder,*args):
    return sp.check_output(['git','--no-optional-locks','-C',str(folder),*args],text=True,stderr=sp.DEVNULL).strip()
def tree(path,head):
    assert path.resolve()==path and not (path/'.git').is_symlink()
    assert git(path,'rev-parse','--show-toplevel')==str(path)
    assert git(path,'rev-parse','HEAD')==head and not git(path,'status','--porcelain')
    return {item.split('\t',1)[1]:item.split('\t',1)[0] for item in git(path,'ls-tree','-r',head).splitlines()}
common=tree(root,base)
assert len(common)==6 and audit.resolve()==audit
out={}
items=json.load(sys.stdin)
assert len(items)==32
for i,entry in enumerate(items,1):
    slot=entry['slot']
    assert slot=='task'+str(i)
    filename=entry['file']
    assert re.fullmatch(r'[a-z]+\.test\.mjs|test_[a-z]+\.py',filename) and filename not in common
    kind='archive'
    source=slot
    head=entry['head']
    if 'draft' in entry:
        kind='draft'
        source='recovered-'+slot
        path=audit/source
        if not path.exists():
            tmp=audit/('.recover-'+uuid.uuid4().hex)
            git('/','clone','--no-local','--depth','1','-q',str(root),str(tmp))
            git(tmp,'remote','remove','origin')
            assert tree(tmp,base)==common
            (tmp/filename).write_bytes(entry['draft'].encode('utf8'))
            git(tmp,'add','--',filename)
            git(tmp,'-c','user.name=DSH','-c','user.email=local@example.invalid','commit','-qm','Preserve interrupted test file for supervised continuation')
            os.rename(tmp,path)
        head=git(path,'rev-parse','HEAD')
        assert git(path,'rev-parse','HEAD^')==base
        assert (path/filename).read_bytes()==entry['draft'].encode('utf8')
    path=audit/source
    content=tree(path,head)
    line=content.pop(filename)
    assert line.startswith('100644 blob ') and content==common
    out[slot]=dict(batch=parent,slot=slot,source=source,head=head,file=filename,blob=line.split()[-1],kind=kind)
assert len(set(x['file'] for x in out.values()))==32
print(json.dumps(out))
