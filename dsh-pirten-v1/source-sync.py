"""DSH importer. Fixed public upstream; no checkout, hooks, submodules or build."""
import os, subprocess as sp, sys, re
from pathlib import Path
url='https://github.com/MaaAssistantArknights/MaaAssistantArknights.git'
os.chdir('/tmp')
os.umask(0o077)
os.environ.update(GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',GIT_TERMINAL_PROMPT='0',GIT_ALLOW_PROTOCOL='https',HOME='/tmp')
def git(*args, data=None):
    return sp.check_output(['git','-c','http.followRedirects=false','-c','core.hooksPath=/dev/null',*args],input=data,timeout=100)
sha=git('ls-remote',url,'refs/heads/dev-v2').decode().split()[0]
if not re.fullmatch('[a-f0-9]{40}',sha):sys.exit(2)
if len(sys.argv)==1:
    print(sha)
    sys.exit()
if sha!=sys.argv[1]:sys.exit(3)
git('clone','--filter=blob:none','--no-checkout','--depth=1','--single-branch','--branch','dev-v2',url,'source')
os.chdir('source')
if git('rev-parse','HEAD').decode().strip()!=sha:sys.exit(4)
files=[]
blobs=set()
tree=[]
for item in git('ls-tree','-rz',sha).split(b'\0'):
    if not item:continue
    meta,path=item.split(b'\t',1)
    tree.append(path)
    if not meta.startswith((b'100644 blob ',b'100755 blob ')):continue
    if (path.startswith((b'src/',b'cmake/',b'include/',b'.github/workflows/')) or
        re.fullmatch(rb'tools/[^/]+\.py',path) or
        re.fullmatch(rb'resource/onnx/(BlackFlow_corridor_net|deploy_direction_cls|operators_det|skill_ready_cls)\.onnx',path) or
        path in [b'LICENSE',b'CMakeLists.txt',b'CMakePresets.json',b'.gitignore',b'.gitmodules']):
        files.append(path)
        blobs.add(meta.split()[2])
if not 50<len(files)<12000:sys.exit(5)
git('sparse-checkout','set','--no-cone','--stdin',data=b''.join(b'/'+f+b'\n' for f in files))
git('checkout','-f','dev-v2')
if not all(Path(os.fsdecode(f)).is_file() for f in files):sys.exit(6)
os.rename('.git','/tmp/upstream.git')
git('init','-q','-b','main')
Path('UPSTREAM_TREE.txt').write_bytes(b'\n'.join(tree)+b'\n')
Path('UPSTREAM_SHA').write_text(sha+'\n')
git('add','-f','--','.')
git('-c','user.name=DSH','-c','user.email=local@example.invalid','commit','--quiet','-m','DSH source snapshot '+sha)
print(git('rev-parse','HEAD').decode().strip())
