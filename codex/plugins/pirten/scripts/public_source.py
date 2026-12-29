"""Host-controlled public Git snapshots. No checkout of upstream Git metadata."""
import json, os, re, subprocess as sp, sys, tempfile
from pathlib import Path

URL = re.compile(r'https://(github\.com|gitlab\.com|gitee\.com)/([A-Za-z0-9_][\w.-]{0,99})/([A-Za-z0-9_][\w.-]{0,99}?)(?:\.git)?/?(?:#([A-Za-z0-9_][\w./-]{0,119}))?', re.ASCII)

def require(ok, code):
    if not ok:
        raise ValueError(code)

def parse(url):
    match = URL.fullmatch(url)
    require(match, 'SOURCE_URL')
    host, owner, name, ref = match.groups()
    ref = ref or 'HEAD'
    require(all(not s.startswith('.') and not s.endswith(('.', '.lock')) and s
                for s in [owner, name, *ref.split('/')]) and '..' not in ref, 'SOURCE_REF')
    return f'https://{host}/{owner}/{name}', ref

def git_command(path, *args):
    keep = ('PATH','SYSTEMROOT','WINDIR','PATHEXT','TEMP','TMP','LANG','LC_ALL')
    env = {k:os.environ[k] for k in keep if k in os.environ}
    env.update(GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM='1', GIT_TERMINAL_PROMPT='0',
               GIT_ALLOW_PROTOCOL='https', GIT_LFS_SKIP_SMUDGE='1', GIT_AUTHOR_DATE='2000-01-01T00:00:00Z',
               GIT_COMMITTER_DATE='2000-01-01T00:00:00Z')
    cmd = ['git','-c','credential.helper=','-c','http.followRedirects=false',
           '-c','core.hooksPath='+os.devnull,'-c','core.autocrlf=false',
           '-c','protocol.version=2','-C',str(path),*args]
    return cmd, env

def git(path, *args, data=None):
    cmd, env = git_command(path, *args)
    try:
        p = sp.run(cmd,input=data or b'',capture_output=True,env=env,timeout=480)
    except sp.TimeoutExpired:
        raise ValueError('SOURCE_TIMEOUT') from None
    if p.returncode:
        msg = p.stderr.lower()
        code = next((key for part,key in [(b'429','SOURCE_429'),(b'403','SOURCE_403'),
                     (b"couldn't find remote ref",'SOURCE_REF'),(b'not found','SOURCE_NOT_FOUND'),
                     (b'could not resolve','SOURCE_DNS'),(b'certificate','SOURCE_TLS'),
                     (b'timed out','SOURCE_TIMEOUT')] if part in msg),'SOURCE_GIT_ERROR')
        raise ValueError(code)
    return p.stdout

def fetch(path,url,ref):
    git(path,'init','-q','--bare')
    git(path,'fetch','--quiet','--no-tags','--no-recurse-submodules','--depth=1',url+'.git',ref)

def excluded(path):
    return any(x in {'.agents','.codex','.ssh','.aws','.secrets','credentials.json','auth.json',
                     '.gitattributes','pirten-sources.json','agents.md','agents.override.md','id_rsa','id_ed25519'} or x.startswith(('.env','handoff-task'))
               or x.endswith(('.key','.pfx','.pem','.p12','.dpapi')) for x in path.lower().split('/'))

def materialize(bare, root, files):
    # A file-backed request list avoids a pipe deadlock with git's batch output.
    cmd, env = git_command(bare, 'cat-file', '--batch')
    with tempfile.TemporaryFile() as requests:
        requests.writelines(oid+b'\n' for _,oid,_,_ in files)
        requests.seek(0)
        with sp.Popen(cmd, stdin=requests, stdout=sp.PIPE, stderr=sp.DEVNULL, env=env) as p:
            try:
                for name,oid,length,mode in files:
                    header = oid+b' blob '+str(length).encode()+b'\n'
                    require(p.stdout.readline()==header,'SOURCE_BLOB')
                    path = root/name
                    path.parent.mkdir(parents=True,exist_ok=True)
                    with path.open('xb') as f:
                        while length:
                            block = p.stdout.read(min(length,1024*1024))
                            require(block,'SOURCE_BLOB')
                            f.write(block)
                            length -= len(block)
                    require(p.stdout.read(1)==b'\n','SOURCE_BLOB')
                    if mode==b'100755':
                        path.chmod(0o755)
                require(not p.stdout.read(1) and p.wait()==0,'SOURCE_BLOB')
            finally:
                if p.poll() is None:
                    p.kill()

def build(dest, urls):
    require(isinstance(urls,list) and urls,'SOURCE_COUNT')
    specs = [parse(u) for u in urls]
    require(len(set(specs)) == len(specs),'SOURCE_DUPLICATE')
    require(dest.name not in ('','.','..') and not dest.exists() and not dest.is_symlink() and dest.parent.is_dir(),'SOURCE_TARGET')
    records = []
    with tempfile.TemporaryDirectory(dir=dest.parent,prefix='pirten-src-') as d:
        tmp = Path(d)
        out = tmp/'snapshot'
        out.mkdir()
        for i,(url,ref) in enumerate(specs,1):
            bare = tmp/str(i)
            bare.mkdir()
            fetch(bare,url,ref)
            commit = git(bare,'rev-parse','FETCH_HEAD^{commit}').decode().strip()
            require(re.fullmatch('[0-9a-f]{40}',commit) and
                    (not re.fullmatch('[0-9a-f]{40}',ref) or ref==commit),'SOURCE_REVISION')
            folder = '.' if len(specs)==1 else f'repos/{i}-{url.rsplit("/",1)[1]}'
            files, seen, skipped = [], set(), 0
            for row in git(bare,'ls-tree','-rlz',commit).split(b'\0')[:-1]:
                meta, raw = row.split(b'\t',1)
                mode, kind, oid, length = meta.split()
                name = raw.decode('utf8')
                if mode not in (b'100644',b'100755') or excluded(name):
                    skipped += 1
                    continue
                require(not re.search(r'[\\:*?"<>|\x00-\x1f]',name) and all(
                    part and not part.endswith((' ','.')) and part.lower()!='.git'
                    and not re.fullmatch(r'(?i)(?:aux|con|prn|nul|lpt\d|com\d)(?:\..*)?',part)
                    for part in name.split('/')),'SOURCE_PATH')
                require(name.casefold() not in seen,'SOURCE_COLLISION')
                seen.add(name.casefold())
                files.append((name,oid,int(length),mode))
            require(files,'SOURCE_EMPTY')
            materialize(bare, out/folder, files)
            records.append(dict(url=url,ref=ref,commit=commit,path=folder,files=len(files),excluded=skipped))
        (out/'PIRTEN-SOURCES.json').write_bytes((json.dumps(records,indent=2)+'\n').encode())
        git(out,'init','-q','-b','main')
        git(out,'add','-f','--','.')
        git(out,'-c','user.name=Pirten','-c','user.email=local@example.invalid','commit','-qm','Verified public sources')
        head = git(out,'rev-parse','HEAD').decode().strip()
        require(not git(out,'status','--porcelain'),'SOURCE_DIRTY')
        require(not dest.exists() and not dest.is_symlink(),'SOURCE_TARGET')
        out.rename(dest)
    return dict(head=head,repositories=records)

if __name__=='__main__':
    try:
        print(json.dumps(build(Path('/tmp/source'),sys.argv[1:] or json.load(sys.stdin))))
    except Exception as e:
        print(str(e) if re.fullmatch('SOURCE_[A-Z_0-9]+',str(e)) else 'SOURCE_FAILED',file=sys.stderr)
        sys.exit(1)
