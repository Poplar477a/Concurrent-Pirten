"""DSH importer. Fixed public upstream; no checkout, hooks, submodules or build."""
import os, subprocess as sp, sys, re
from pathlib import Path
url='https://github.com/MaaAssistantArknights/MaaAssistantArknights.git'
os.chdir('/tmp')
os.umask(0o077)
os.environ.update(GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',GIT_TERMINAL_PROMPT='0',GIT_ALLOW_PROTOCOL='https',HOME='/tmp')
def git(*args, data=None):
    phase=args[0]
    seconds={'ls-remote':45,'clone':330,'checkout':360,'sparse-checkout':180}.get(phase,60)
    try:
        return sp.check_output(['git','-c','http.followRedirects=false','-c','http.version=HTTP/1.1','-c','core.hooksPath=/dev/null',*args],input=data,timeout=seconds,stderr=sp.PIPE)
    except sp.TimeoutExpired:
        print('SOURCE_TIMEOUT',phase,seconds,file=sys.stderr)
        sys.exit(124)
    except sp.CalledProcessError as e:
        err=e.stderr.lower()
        why=next((needle.decode() for needle in (b'429',b'403',b'502',b'503',b'could not resolve host',b'connection reset',b'timed out',b'tls',b'early eof',b'no space left',b'not found') if needle in err),'unspecified')
        print('SOURCE_GIT_FAILURE',phase,e.returncode,why,file=sys.stderr)
        sys.exit(61)
sha=git('ls-remote',url,'refs/heads/dev-v2').decode().split()[0] if len(sys.argv)==1 else sys.argv[1]
if not re.fullmatch('[a-f0-9]{40}',sha):sys.exit(2)
if len(sys.argv)==1:
    print(sha)
    sys.exit()
reference=['--reference','/tmp/verified-blobs'] if sys.argv[2:] == ['objects'] else []
git('clone',*reference,'--filter=blob:none','--no-checkout','--depth=1','--single-branch','--branch','dev-v2',url,'source')
os.chdir('source')
if git('rev-parse','HEAD').decode().strip()!=sha:sys.exit(4)
files=[]
blobs={}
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
        blobs[path]=meta.split()[2]
if not 50<len(files)<12000:sys.exit(5)
def raw_checkout():
    # Disable worktree-only EOL/encoding transformations. Verify the exact Git tree bytes.
    Path('.git/info/attributes').write_text('* -text -eol -ident -filter -working-tree-encoding\n')
raw_checkout()
git('sparse-checkout','set','--no-cone','--stdin',data=b''.join(b'/'+f+b'\n' for f in files))
git('checkout','-f','dev-v2')
if not all(Path(os.fsdecode(f)).is_file() for f in files):sys.exit(6)
import hashlib
for path,expected in blobs.items():
    raw=Path(os.fsdecode(path)).read_bytes()
    if hashlib.sha1(b'blob '+str(len(raw)).encode()+b'\0'+raw).hexdigest().encode()!=expected:sys.exit(7)
os.rename('.git','/tmp/upstream.git')
git('init','-q','-b','main')
raw_checkout()
Path('UPSTREAM_TREE.txt').write_bytes(b'\n'.join(tree)+b'\n')
Path('UPSTREAM_SHA').write_text(sha+'\n')
git('add','-f','--','.')
git('-c','user.name=DSH','-c','user.email=local@example.invalid','commit','--quiet','-m','DSH source snapshot '+sha)
staged={e.split(b'\t',1)[1]:e.split()[2] for e in git('ls-tree','-rz','HEAD').split(b'\0') if e}
if any(staged.get(path)!=expected for path,expected in blobs.items()):sys.exit(8)
print(git('rev-parse','HEAD').decode().strip())
