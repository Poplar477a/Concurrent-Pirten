"""Offline transport test. Never sends a model request."""
import json, sys, tempfile, os, subprocess as sp
from pathlib import Path
from unittest.mock import patch

root=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(Path(sys.argv[2]) if len(sys.argv)>2 else root/'plugins/pirten/scripts'))
import pirten as p
mode=sys.argv[1]
with tempfile.TemporaryDirectory(prefix='qa-') as path:
    p.HOME=Path(path)/'state'
    project=Path(path)/'sample'
    project.mkdir()
    def invoke(*args):
        with patch.object(sys,'argv',['pirten','--repo',str(project),*args]):
            return p.main()
    p.git(project,'init','-q','-b','main')
    (project/'source.py').write_bytes(b'print(1)\n')
    p.git(project,'add','source.py')
    p.git(project,'-c','user.name=Example','-c','user.email=local@example.invalid','commit','-qm','fixture')
    if os.name=='nt':
        assert p.dpapi(p.dpapi(b'placeholder',True),False)==b'placeholder'
    cfg=invoke('init',mode)
    print(mode,invoke('doctor')['cli'])
    result=invoke('smoke')
    print([(x['state'],x.get('error')) for x in result['tasks']])
    assert result['pendingReview'] and result['parallel']==2
    assert invoke('status')['state']=='idle'
    assert not p.git(project,'status','--porcelain')
