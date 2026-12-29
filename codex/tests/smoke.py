"""Offline transport test. Never sends a model request."""
import argparse, json, sys, tempfile, os, subprocess as sp
from pathlib import Path
from unittest.mock import patch

root=Path(__file__).resolve().parents[1]
parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('mode',choices=['docker','local'])
parser.add_argument('scripts',nargs='?',type=Path)
parser.add_argument('--image',help='Pinned Docker image ID for this temporary project')
parser.add_argument('--installed',action='store_true',help='Verify and test the current Codex plugin cache')
args=parser.parse_args()
mode=args.mode
source=root/'plugins/pirten'
if args.image and mode!='docker':parser.error('--image requires docker')
if args.installed:
    if args.scripts:parser.error('provide scripts or --installed')
    listing=json.loads(sp.check_output(['codex','plugin','list','--marketplace','pirten-local','--json'],timeout=20))
    record=next((r for r in listing['installed'] if r['pluginId']=='pirten@pirten-local' and r['enabled']),None)
    if not record or Path(record['source']['path']).resolve()!=source.resolve():
        parser.error('Enable pirten@pirten-local from this checkout first')
    installed=Path(os.environ.get('CODEX_HOME',Path.home()/'.codex'))/'plugins/cache/pirten-local/pirten'/record['version']
    def files(folder):
        return {p.relative_to(folder):p.read_bytes() for p in folder.rglob('*') if p.is_file() and '__pycache__' not in p.parts}
    if files(source)!=files(installed):parser.error('Stale plugin cache. Refresh with codex plugin add pirten@pirten-local')
    print('Installed Pirten',record['version'],'matches checkout')
    args.scripts=installed/'scripts'
sys.path.insert(0,str(args.scripts or source/'scripts'))
import pirten as p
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
    if mode=='docker':
        (project/'tests').mkdir()
        (project/'tests/test_candidate.py').write_text('''import os, unittest
from pathlib import Path
class Candidate(unittest.TestCase):
    def test_both_patches_and_isolation(self):
        self.assertEqual(len(list(Path('.').glob('pirten-smoke-*.txt'))),2)
        self.assertEqual(os.getuid(),65534)
        self.assertFalse(os.access('source.py',os.W_OK))
        self.assertFalse(os.access('.',os.W_OK))
        self.assertFalse(Path('.git').exists())
        self.assertFalse({'PIRTEN_API_KEY','PIRTEN_ACTOR'}.intersection(os.environ))
        self.assertTrue(all(row.split()[0]=='lo' for row in Path('/proc/net/route').read_text().splitlines()[1:]))
''',encoding='utf8')
        (project/'tests/offline.test.mjs').write_text('''import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
test('combined candidate',()=>{
  assert.equal(process.getuid(),65534)
  assert.equal(fs.readdirSync('.').filter(n=>n.startsWith('pirten-smoke-')).length,2)
})
''',encoding='utf8')
        p.git(project,'add','tests')
    p.git(project,'-c','user.name=Example','-c','user.email=local@example.invalid','commit','-qm','fixture')
    if os.name=='nt':
        assert p.dpapi(p.dpapi(b'placeholder',True),False)==b'placeholder'
    cfg=invoke(*(['--image',args.image] if args.image else []),'init',mode)
    print(mode,invoke('doctor')['cli'])
    preview=invoke('plan',str(root/'examples/plan.json'))
    assert not preview['dispatched'] and preview['count']==2 and preview['parallel']==2
    result=invoke('smoke')
    print([(x['state'],x.get('error')) for x in result['tasks']])
    assert result['pendingReview'] and result['parallel']==2
    batch=Path(cfg['profile']).parent/result['batch']
    for i,item in enumerate(result['tasks'],1):
        note=(batch/f'task{i}.md').read_text(encoding='utf8').encode()
        diff=(batch/f'task{i}.patch').read_bytes()
        assert item['handoffExists'] and note.count(b'## ')==5 and item['note']==p.sha(note)
        assert item['patch']==p.sha(diff) and p.audit(project,diff,item['files'])==item['changed']
        assert item['calls']==item['budget']['calls']==0 and item['budget']['stage']=='offline'
    print('2 handoffs, 2 audited patches, 0 model calls')
    if mode=='docker':
        combined=b''.join((batch/f'task{i}.patch').read_bytes() for i in (1,2))
        tree=p.replay_tree(project,result['base'],combined)
        for runner in p.acceptance.RUNNERS:
            row=p.candidate_tests(project,batch,result,p.read(Path(cfg['profile'])),tree,p.sha(combined),runner)
            assert row['tree']==tree and row['ok'] and row['passed']==1, row
            print('Read-only candidate:',runner,row['passed'],'cgroup limits',row['cgroupLimits'])
    assert invoke('status')['state']=='idle'
    assert not p.git(project,'status','--porcelain')
