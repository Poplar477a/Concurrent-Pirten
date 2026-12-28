import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'

// The CLI always uses the vault root. Exercise exactly the same function in
// private local repositories with no system or user Git config.
const setup=String.raw`
from pathlib import Path
import tempfile, json, copy, os, subprocess, sys, unittest, io
ns={'__name__':'combine_test'}
exec(compile(Path('combine.py').read_text(encoding='utf8'),'combine.py','exec'),ns)
combine,git,normalize=ns['combine'],ns['git'],ns['normalize']
main=ns['main']
os.umask(0o077)
os.environ['GIT_CONFIG_NOSYSTEM']='1'
os.environ['GIT_CONFIG_GLOBAL']=os.devnull
for name in ('GIT_DIR','GIT_WORK_TREE','GIT_INDEX_FILE','GIT_COMMON_DIR'):
    os.environ.pop(name,None)
case=unittest.TestCase()
batch,second='1'*64,'2'*64
project='zone-'+'a'*28
fixture=tempfile.TemporaryDirectory(prefix='.combine-test-',dir=Path.cwd())
root=Path(fixture.name).resolve()
def commit(path):
    git(path,'add','--all')
    git(path,'-c','user.name=DSH','-c','user.email=local@example.invalid','commit','-qm','fixture')
    return git(path,'rev-parse','HEAD')
def prepare():
    global src,base,one,two,primary
    src=root/'workspace'/project
    src.mkdir(parents=True)
    git(src,'init','-q','-b','main')
    (src/'base.txt').write_text('base')
    base=commit(src)
    (root/'plans').mkdir()
    def slot(owner,number,filename):
        path=root/'audit'/owner/number
        path.parent.mkdir(exist_ok=True,parents=True)
        git(root,'clone','-q','--no-local','--depth','1',str(src),str(path))
        (path/filename).write_text('test '+number)
        sha=commit(path)
        # Match the single-commit archive format used by snapshot().
        (path/'.git'/'shallow').write_text(sha+'\n')
        return dict(slot=number,files=[filename],head=sha)
    one=slot(batch,'task1','alpha.txt')
    primary=slot(batch,'task2','local.txt')
    two=dict(slot(second,'task17','beta.txt'),batch=second)
    for owner,jobs in [(batch,[one,primary]),(second,[two])]:
        tasks=[dict(slot=j['slot'],owned_files=j['files']) for j in jobs]
        (root/'plans'/owner).write_text(json.dumps(dict(w=dict(project=project,tasks=tasks),head=base)))
def run(jobs):
    return combine(batch,project,base,jobs,root)
def invoke(jobs,*options):
    return main([batch,project,base,*options],io.BytesIO(json.dumps(jobs).encode()),root)
`
function check(body){
 const command=setup+'\ntry:\n'+body.trim().split('\n').map(s=>'    '+s).join('\n')+'\nfinally:\n    fixture.cleanup()\n'
 const r=spawnSync(process.platform==='win32'?'python.exe':'python3',['-I','-B','-'],
   {input:command,encoding:'utf8',windowsHide:true,timeout:75000})
 assert.equal(r.status,0,r.stderr)
}
test('old single-batch format and two independent archives repeat without overwriting each other',()=>{
 check(String.raw`
prepare()
old=run([one,primary])
assert Path(old['source']).name=='combined'
assert old==run([primary,dict(one,batch=batch)])
new=run([one,two])
path=Path(new['source'])
case.assertRegex(path.name,'^mix-[0-9a-f]{24}$')
assert path.parent==root/'audit'/batch
assert new==run([two,one])
assert git(path,'rev-parse','HEAD^')==base
assert (path/'alpha.txt').read_text()=='test task1'
assert (path/'beta.txt').read_text()=='test task17'
assert not (path/'local.txt').exists()
assert (Path(old['source'])/'local.txt').read_text()=='test task2'
assert not (Path(old['source'])/'beta.txt').exists()
assert Path(run([primary,two])['source'])!=path
assert old==run([one,primary])
assert not list(path.parent.glob('.combine-*'))
`)
})
test('ownership is disjoint after case folding, including ancestor paths in either order',()=>{
 check(String.raw`
for a,b in [('Doc/A.md','doc/a.MD'),('src/MOD','Src/mod/child.cpp'),('a/b/c','A/b')]:
    pair=[dict(slot='task1',files=[a],head='a'*40),dict(batch=second,slot='task2',files=[b],head='b'*40)]
    with case.assertRaisesRegex(ValueError,'overlapping ownership'):normalize(batch,pair)
for path in ('../x','dir/.git/config','absolute:/path','/tmp/xx','a//b','a\\b'):
    with case.assertRaises(ValueError):normalize(batch,[dict(slot='task1',files=[path],head='a'*40)])
`)
})
test('bounded stdin supports the largest 32-slot path manifest and rejects truncation and overflow',()=>{
 check(String.raw`
jobs=[dict(batch=batch,slot='task'+str(i),head='b'*40,
           files=[f'src/{i:02}/{j:02}/'+('a'*170) for j in range(48)]) for i in range(1,33)]
assert all(len(path)==180 for j in jobs for path in j['files'])
raw=json.dumps(jobs).encode()
assert 32767<len(raw)<ns['MAX_INPUT']
ns['combine']=lambda batch,project,base,jobs,root,partial: (normalize(batch,jobs),partial)
base='d'*40
assert invoke(jobs)==(normalize(batch,jobs),False)
assert invoke(jobs,'--partial')==(normalize(batch,jobs),True)
class Bounded(io.BytesIO):
    def read(self,n):
        assert n==ns['MAX_INPUT']+1
        return super().read(n)
for flags in [[],['--partial']]:
    args=[batch,project,base,*flags]
    with case.assertRaisesRegex(ValueError,'invalid input length'):
        main(args,Bounded(raw.ljust(ns['MAX_INPUT']+1)),root)
    with case.assertRaises(ValueError):
        main(args,Bounded(raw[:-1]),root)
with case.assertRaisesRegex(ValueError,'invalid job count'):invoke(jobs+[jobs[0]])
with case.assertRaisesRegex(ValueError,'invalid ownership count'):
    invoke([dict(jobs[0],files=jobs[0]['files']+['other'])])
`)
})
test('single-slot partials and cross-batch partials keep separate Git receipts from full results',()=>{
 check(String.raw`
prepare()
oneExplicit=dict(one,batch=batch)
subset=invoke([oneExplicit],'--partial')
path=Path(subset['source'])
case.assertRegex(path.name,'^mix-[0-9a-f]{24}$')
assert subset==invoke([one],'--partial')
assert not (path.parent/'combined').exists()
assert git(path,'rev-parse','HEAD^')==base
assert git(path,'diff','--name-only',base,'HEAD')=='alpha.txt'
assert git(path,'status','--porcelain')==''
assert invoke([one,two],'--partial')!=invoke([one,two])
complete=invoke([one,primary])
assert Path(complete['source']).name=='combined'
assert complete==main([batch,project,base,json.dumps([primary,one])],io.BytesIO(b'invalid'),root)
assert subset==invoke([oneExplicit],'--partial')
assert not (path/'local.txt').exists()
with case.assertRaisesRegex(ValueError,'ownership differs'):
    invoke([dict(oneExplicit,files=['alpha.txt','local.txt'])])
with case.assertRaisesRegex(ValueError,'commit mismatch'):
    invoke([dict(one,head='a'*40)],'--partial')
(root/'plans'/batch).unlink()
with case.assertRaisesRegex(ValueError,'missing source plan'):invoke([oneExplicit])
with case.assertRaisesRegex(ValueError,'missing source plan'):invoke([one],'--partial')
assert complete==invoke([one,primary])
`)
})
test('secondary successes alone can be collected, while untrusted Git file types are rejected',()=>{
 check(String.raw`
prepare()
parent=root/'audit'/batch
parent.rename(root/'audit'/'retained')
out=invoke([two],'--partial')
path=Path(out['source'])
assert path.parent==parent and not (parent/'combined').exists()
assert git(path,'diff','--name-only',base,'HEAD')=='beta.txt'
if os.name=='posix':
    parent.chmod(0o777)
    with case.assertRaisesRegex(ValueError,'unsafe vault permissions'):
        invoke([two],'--partial')
    parent.chmod(0o700)
repo=root/'audit'/second/'task17'
blob=git(repo,'rev-parse','HEAD:beta.txt')
git(repo,'update-index','--cacheinfo','120000,'+blob+',beta.txt')
git(repo,'-c','user.name=DSH','-c','user.email=local@example.invalid','commit','-qm','invalid symlink')
git(repo,'-c','core.symlinks=false','checkout-index','-f','--','beta.txt')
git(repo,'config','core.symlinks','false')
unsafe=dict(two,head=git(repo,'rev-parse','HEAD'))
with case.assertRaisesRegex(ValueError,'unsupported file type'):invoke([unsafe],'--partial')
assert not list(parent.glob('.combine-*'))
`)
})
test('cross-batch source, saved plan, altered source on repeat, and out-of-scope diffs fail closed',()=>{
 check(String.raw`
prepare()
run([one,two])
for field,value in [('batch','../bad'),('slot','task99'),('files',['wrong.txt']),('head','0'*40)]:
    bad=dict(two)
    bad[field]=value
    with case.assertRaises(ValueError):run([one,bad])
record=root/'plans'/second
real=json.loads(record.read_text())
for label in ['project','head']:
    wrong=copy.deepcopy(real)
    if label=='project':wrong['w']['project']='zone-'+'f'*28
    else:wrong['head']='0'*40
    record.write_text(json.dumps(wrong))
    with case.assertRaisesRegex(ValueError,'different project or base'):run([one,two])
record.write_text(json.dumps(real))
with case.assertRaisesRegex(ValueError,'diff outside ownership'):run([dict(one,files=['wrong.txt'])])
(root/'audit'/second/'task17'/'dirty.txt').write_text('changed')
with case.assertRaisesRegex(ValueError,'invalid or dirty worktree'):run([one,two])
assert not list((root/'audit'/batch).glob('.combine-*'))
record.unlink()
with case.assertRaisesRegex(ValueError,'missing source plan'):run([one,two])
(root/'plans'/batch).unlink()
assert Path(run([one,primary])['source']).name=='combined'
`)
})

test('verify committed target changes across isolated Git baselines and ignore restored content',()=>{
 check(String.raw`
check_ns={'__name__':'baseline_test'}
exec(compile(Path('baseline.py').read_text(encoding='utf8'),'baseline.py','exec'),check_ns)
compare=check_ns['compare']
prepare()
workspace='c'*64
sid='a'*64
(src/'.git/dsh-owner').write_text(json.dumps([workspace,sid]))
first=run([one,primary])
first['source']='/audit/'+batch+'/combined'
link=dict(workspace=workspace,session=sid,project=project,id=batch,head=base,next=first)
assert compare(root,[link])==['alpha.txt','local.txt']
other='b'*64
zone='zone-'+other[:28]
parent=root/'workspace'/zone
git(root,'clone','-q','--no-local','--depth','1',str(root/first['source'][1:]),str(parent))
(parent/'.git/dsh-owner').write_text(json.dumps([workspace,other]))
target=root/'audit'/second/'combined'
git(root,'clone','-q','--no-local','--depth','1',str(parent),str(target))
(target/'alpha.txt').unlink()
(target/'base.txt').write_text('changed')
updated=commit(target)
(target/'.git/dsh-combine.json').write_text(json.dumps(['d'*64,updated]))
extra=dict(workspace=workspace,session=other,project=zone,id=second,head=first['head'],next=dict(source='/audit/'+second+'/combined',head=updated))
assert compare(root,[extra])==['alpha.txt','base.txt']
assert compare(root,[link,extra])==['base.txt','local.txt']
with case.assertRaises(ValueError):compare(root,[link,dict(extra,head=base)])
(target/'extra.txt').write_text('dirty')
with case.assertRaises(ValueError):compare(root,[link,extra])
`)
})
