import {createHash,randomBytes} from 'node:crypto'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {create,inspect,location,docker,pipe,vault} from './isolation.mjs'
import {removeVerified} from './lifecycle.mjs'

const hex=/^[0-9a-f]{64}$/
const ident=()=>randomBytes(32).toString('hex')
const driver=String.raw`import hashlib,json,os,re,sys,subprocess as sp,errno
from pathlib import Path
op,nonce,kit,*options=sys.argv[1:]
def require(ok,reason):
    if not ok: raise SystemExit('KIT_'+reason)
require(re.fullmatch('[a-f0-9]{64}',nonce),'INVALID_NONCE')
work=Path('/tmp')/('dsh-toolkit-'+nonce)
archive=Path('/toolchains')
stage=archive/('.incoming-'+nonce)
bundle=work/'bundle'
packages=['cmake','ninja-build','g++']+(['rustc'] if 'rust' in options else [])
def check_fresh():
    root=Path('/workspace')
    require(root.resolve()==root and root.is_dir() and not any(root.iterdir()),'NOT_FRESH')
    for p in (Path('/workspace-wt'),Path('/root/.codex-wt')):
        require(p.resolve()==p and (not p.exists() or (p.is_dir() and not any(p.iterdir()))),'NOT_FRESH')
def run(argv,reason,timeout=95):
    try:
        result=sp.run(argv,capture_output=True,stdin=sp.DEVNULL,timeout=timeout,
            env={'PATH':'/usr/sbin:/usr/bin:/sbin:/bin','LC_ALL':'C','HOME':'/root','DEBIAN_FRONTEND':'noninteractive'})
    except sp.TimeoutExpired:
        raise SystemExit('KIT_'+reason+'_TIMEOUT')
    if result.returncode:
        out=(result.stderr+result.stdout).lower()
        for s,tag in [(b'certificate verification','TLS'),(b'could not resolve','DNS'),
                (b'resolving','DNS'),(b'no_pubkey','KEYRING'),(b'not signed','SIGNATURE'),
                (b'hash sum mismatch','DIGEST'),(b'no space left','DISK'),
                (b'permission denied','PERMISSIONS'),(b'unable to locate package','PACKAGE'),
                (b'unmet dependencies','DEPENDENCIES'),(b'failed to fetch','FETCH')]:
            if s in out: reason+='_'+tag;break
        raise SystemExit('KIT_'+reason+'_'+str(result.returncode))
    return result.stdout.decode('utf-8','replace').strip()
def apt(repo,cache):
    return ['apt-get','-q','-y','--no-install-recommends','--no-remove',
        '-o','Dir::Etc::sourcelist='+str(repo),'-o','Dir::Etc::sourceparts=-',
        '-o','Dir::State::lists='+str(work/'lists'),'-o','Dir::Cache::archives='+str(cache),
        '-o','Acquire::AllowInsecureRepositories=false','-o','Acquire::AllowDowngradeToInsecureRepositories=false',
        '-o','APT::Get::AllowUnauthenticated=false','-o','APT::Update::Error-Mode=any',
        '-o','Acquire::Languages=none','-o','Acquire::Check-Valid-Until=true',
        '-o','Acquire::By-Hash=no','-o','Acquire::IndexTargets::deb::DEP-11::DefaultEnabled=false',
        '-o','Acquire::https::Verify-Peer=true','-o','Acquire::https::Verify-Host=true',
        '-o','Acquire::https::AllowRedirect=false','-o','Acquire::https::Timeout=25','-o','Acquire::Retries=1']
def init():
    check_fresh()
    require(work.resolve()==work,'BAD_PATH')
    work.mkdir(mode=0o755)
    bundle.mkdir(mode=0o755)
    (work/'lists').mkdir()
    (work/'cache').mkdir()
    (work/'empty.list').touch()
def sources():
    values=dict(x.split('=',1) for x in Path('/etc/os-release').read_text().splitlines() if '=' in x)
    dist=values.get('ID','').strip('"')
    release=values.get('VERSION_CODENAME','').strip('"')
    arch=run(['dpkg','--print-architecture'],'ARCH')
    require(arch in ('amd64','arm64'),'UNSUPPORTED_ARCH')
    if dist=='debian' and release in ('bullseye','bookworm','trixie'):
        mirrors=[('deb.debian.org/debian',release),('deb.debian.org/debian',release+'-updates'),
                 ('deb.debian.org/debian-security',release+'-security')]
        fields='main'
    elif dist=='ubuntu' and release in ('jammy','noble','resolute'):
        host='archive.ubuntu.com/ubuntu' if arch=='amd64' else 'ports.ubuntu.com/ubuntu-ports'
        security='security.ubuntu.com/ubuntu' if arch=='amd64' else host
        mirrors=[(host,release),(host,release+'-updates'),(security,release+'-security')]
        fields='main universe'
    else: raise SystemExit('KIT_UNSUPPORTED_RELEASE')
    keyring=Path('/usr/share/keyrings')/(dist+'-archive-keyring.gpg')
    require(keyring.is_file(),'NO_KEYRING')
    repo=work/'official.list'
    if dist=='debian':
        cache_indices(mirrors,arch)
        repo.write_text(''.join(f'deb [signed-by={keyring}] file:{work}/{host.split("/")[-1]} {suite} {fields}\n' for host,suite in mirrors))
    else:
        repo.write_text(''.join(f'deb [signed-by={keyring}] https://{host} {suite} {fields}\n' for host,suite in mirrors))
    return repo
def read_range(url,offset,n,total):
    import urllib.request
    class Direct(urllib.request.HTTPRedirectHandler):
        def redirect_request(self,*args):return None
    opener=urllib.request.build_opener(urllib.request.ProxyHandler({}),Direct())
    headers={} if not total or total==n else {'Range':f'bytes={offset}-{offset+n-1}'}
    for attempt in range(3):
        try:
            with opener.open(urllib.request.Request(url,headers=headers),timeout=20) as response:
                if headers and (response.status!=206 or response.getheader('Content-Range')!=f'bytes {offset}-{offset+n-1}/{total}'):
                    raise ValueError('range')
                payload=response.read(n+1)
                if len(payload)==n or (not total and 0<len(payload)<=n):return payload
        except Exception:pass
    raise SystemExit('KIT_HTTPS_FETCH')
def fetch_files(jobs):
    import concurrent.futures
    def part(path,start,n,size):
        rel=path.relative_to(work).as_posix()
        data=read_range('https://deb.debian.org/'+rel,start,n,size)
        with path.open('r+b') as f:
            f.seek(start)
            f.write(data)
    futures=[]
    with concurrent.futures.ThreadPoolExecutor(max_workers=16) as pool:
        for path,(size,sha) in jobs.items():
            require(0<size<=128*1024*1024,'PACKAGE_SIZE')
            path.parent.mkdir(parents=True,exist_ok=True)
            path.touch(exist_ok=False)
            for start in range(0,size,262144):
                futures.append(pool.submit(part,path,start,min(262144,size-start),size))
        for f in futures:f.result()
    for path,(size,sha) in jobs.items():
        require(hashlib.sha256(path.read_bytes()).hexdigest()==sha,'DIGEST')
def cache_indices(mirrors,arch):
    # Cache the official repository layout intact. apt-get update verifies
    # the original signed metadata before any dependency selection.
    indexes={}
    for host,suite in mirrors:
        dist=work/host.split('/')[-1]/'dists'/suite
        dist.mkdir(parents=True)
        payload=read_range('https://'+host+'/dists/'+suite+'/InRelease',0,2000000,0)
        (dist/'InRelease').write_bytes(payload)
        item='main/binary-'+arch+'/Packages.xz'
        match=re.search(r'^ ([a-f0-9]{64})\s+([0-9]+) '+re.escape(item)+'$',payload.decode(),re.M)
        require(match,'INDEX')
        indexes[dist/item]=(int(match[2]),match[1])
    fetch_files(indexes)
def cache_debs(cli):
    import lzma,urllib.parse
    catalog={}
    for index in work.glob('debian*/dists/*/main/binary-*/Packages.xz'):
        repo=index.relative_to(work).parts[0]
        with lzma.open(index,'rt',errors='replace') as file:
            record={}
            for line in file:
                if line.startswith(('Filename: ','Size: ','SHA256: ')):
                    key,val=line.strip().split(': ',1)
                    record[key]=val
                if line.strip():continue
                if len(record)==3:
                    catalog[work/repo/record['Filename']]=(int(record['Size']),record['SHA256'])
                record={}
    jobs={}
    for line in run(cli+['--print-uris'],'RESOLVE').splitlines():
        if not line.startswith("'file:"):continue
        path=Path(urllib.parse.unquote(line.split("'")[1][5:]))
        require(path in catalog and path.is_relative_to(work) and path.resolve()==path and
            re.fullmatch(r'debian(?:-security)?/pool/[a-zA-Z0-9+_.~/-]+\.deb',path.relative_to(work).as_posix()),'BAD_URI')
        jobs[path]=catalog[path]
    require(0<len(jobs)<512,'RESOLVE_EMPTY')
    fetch_files(jobs)
    return jobs
def files(folder):
    require(folder.resolve()==folder and folder.is_dir(),'BAD_PATH')
    paths=sorted(folder.iterdir())
    require(0<len(paths)<=1024,'EMPTY_OR_EXCESSIVE_BUNDLE')
    for p in paths:
        require(re.fullmatch(r'[a-z0-9][a-zA-Z0-9+_.%:~-]*\.deb',p.name) and not p.is_symlink()
            and p.is_file() and p.stat().st_nlink==1 and p.stat().st_size>0,'INVALID_DEB')
    return paths
def digest(folder):
    h=hashlib.sha256()
    for p in files(folder):
        d=hashlib.sha256()
        with p.open('rb') as handle:
            for block in iter(lambda:handle.read(262144),b''):d.update(block)
        h.update(p.name.encode('ascii')+b'\0'+d.digest())
    return h.hexdigest()
def install():
    check_fresh()
    # Empty, private indices and source list: deployment only uses the local .deb files.
    cli=apt(work/'empty.list',work/'cache')+['install']+[str(p) for p in files(bundle)]
    run(cli,'INSTALL',timeout=180)
    require(not run(['dpkg','--audit'],'AUDIT'),'AUDIT')
    src=work/'smoke'
    src.mkdir()
    (src/'CMakeLists.txt').write_text('cmake_minimum_required(VERSION 3.16)\nproject(KitCheck LANGUAGES CXX)\nadd_executable(checkkit main.cpp)\ntarget_compile_features(checkkit PRIVATE cxx_std_17)\n')
    (src/'main.cpp').write_text('#include <iostream>\n#include <optional>\nint main(){ std::optional<int> n=42; std::cout<<n.value(); }\n')
    run(['cmake','-G','Ninja','-S',str(src),'-B',str(src/'build'),'-DCMAKE_CXX_COMPILER=/usr/bin/g++'],'CONFIGURE',20)
    run(['cmake','--build',str(src/'build'),'--parallel','1'],'COMPILE',30)
    require(run([str(src/'build'/'checkkit')],'EXECUTE',10)=='42','EXECUTE')
    versions={}
    for name,cmd in [('cmake',['cmake','--version']),('ninja',['ninja','--version']),('gpp',['g++','-dumpfullversion'])]:
        text=run(cmd,'VERSION',5).splitlines()[0]
        value=re.search(r'[0-9]+(?:\.[0-9]+){1,3}',text)
        require(value,'VERSION')
        versions[name]=value[0]
    if any(bundle.glob('rustc_*.deb')):
        versions['rustc']=run(['rustc','--version'],'RUST_VERSION',10).split()[1]
        (src/'check.rs').write_text('#[test] fn smoke(){assert_eq!(6*7,42);}')
        run(['rustc','--edition=2021','--test',str(src/'check.rs'),'-o',str(src/'rustcheck')],'RUST_COMPILE',45)
        run([str(src/'rustcheck')],'RUST_EXECUTE',10)
    return versions
if op in ('latest','remember'):
    # Receipts are scoped to the verified base image, not the mutable tag or
    # the caller's account. Unpublished staging directories never qualify.
    records=archive/'.verified'/nonce
    require(records.resolve()==records,'BAD_PATH')
    if op=='latest':
        newest=None
        if records.is_dir():
            valid=(p for p in records.iterdir() if re.fullmatch('[a-f0-9]{64}[.]json',p.name)
                and not p.is_symlink() and p.is_file() and p.stat().st_size<1024)
            newest=max(valid,key=lambda p:p.stat().st_mtime_ns,default=None)
        print(json.dumps(None if newest is None else
            dict(kit=newest.stem,versions=json.loads(newest.read_text()))))
    else:
        require(re.fullmatch('[a-f0-9]{64}',kit),'BAD_ID')
        records.mkdir(mode=0o700,parents=True,exist_ok=True)
        versions=json.loads(options[0])
        receipt=records/(kit+'.json')
        require(receipt.resolve()==receipt,'BAD_PATH')
        if not receipt.is_file() or json.loads(receipt.read_text())!=versions:
            import uuid
            tmp=records/('.tmp-'+uuid.uuid4().hex)
            tmp.write_text(json.dumps(versions))
            os.replace(tmp,receipt)
elif op=='update':
    init()
    run(apt(sources(),work/'cache')+['update'],'UPDATE')
elif op=='download':
    cli=apt(work/'official.list',work/'cache')+['--download-only','--reinstall','install']+packages
    local=cache_debs(cli) if (work/'debian').exists() else None
    run(cli,'DOWNLOAD')
    for p in local or (work/'cache').glob('*.deb'):p.rename(bundle/p.name)
    print(digest(bundle))
elif op=='slot':init()
elif op=='stage':
    archive.mkdir(mode=0o700,exist_ok=True)
    require(archive.resolve()==archive,'BAD_PATH')
    stage.mkdir(mode=0o700)
else:
    require(re.fullmatch('[a-f0-9]{64}',kit),'BAD_ID')
    final=archive/kit
    if op=='publish':
        require(digest(stage)==kit,'DIGEST')
        try:os.rename(stage,final)
        except OSError as e:
            if e.errno not in (errno.EEXIST,errno.ENOTEMPTY):raise
            require(digest(final)==kit,'COLLISION')
            for p in files(stage):p.unlink()
            stage.rmdir()
    elif op=='verify':require(digest(final)==kit,'DIGEST')
    elif op=='install':
        require(digest(bundle)==kit,'DIGEST')
        print(json.dumps(install()))
    else:raise SystemExit('KIT_UNKNOWN_OPERATION')
`

function issue(stage,err){
 const tag=String(err?.stderr||'').match(/(?:^|\n)KIT_([A-Z0-9_]{2,80})\s*$/)?.[1]
 const code=tag||(/^[A-Z0-9_]{2,64}$/.test(err?.code)?err.code:'FAILED')
 return Object.assign(Error('工具链准备或验证未通过'),{
  stage,code:'TOOLCHAIN_'+code,detail:'stage='+stage+' reason='+code,
  exit:err?.exit??(Number.isInteger(err?.code)?err.code:null),retryable:false,
  next:'检查工具链错误阶段、镜像发行版与官方源可用性，未通过验证时不要派发'
 })
}
function requireValid(ok,code){
 if(!ok)throw Object.assign(Error(code),{code})
}
const defaults={docker,create,inspect,pipe,removeVerified}
function checked(kit,versions){
 requireValid(typeof kit==='string'&&hex.test(kit),'BAD_ID')
 requireValid(['cmake','ninja','gpp'].every(k=>typeof versions?.[k]==='string'&&/^\d+(?:\.\d+){1,3}$/.test(versions[k])),'BAD_VERSIONS')
 return {kit,versions:{cmake:versions.cmake,ninja:versions.ninja,gpp:versions.gpp,...(versions.rustc?{rustc:versions.rustc}:{})},missing:[]}
}
function lifecycle(io){
 const api={...defaults,...io}
 const nonce=ident()
 const bundle='/tmp/dsh-toolkit-'+nonce+'/bundle'
 const stage='/toolchains/.incoming-'+nonce
 const invoke=async(cid,op,kit='none')=>{
  const args=['exec','-w','/',cid,'python3','-I','-B','-c',driver,op,nonce,kit,...(io.rust?['rust']:[])]
  if(api.docker===docker&&['update','download','install'].includes(op))
   return (await promisify(execFile)('docker.exe',args,{windowsHide:true,timeout:600000,maxBuffer:2e6})).stdout.trim()
  return api.docker(...args)
 }
 const copy=(from,src,to,dest)=>api.pipe(['exec',from,'tar','-C',src,'-cf','-','.'],
   ['exec','-i',to,'tar','-C',dest,'--no-same-owner','-xf','-'])
 const receipt=async(v,result)=>{
  const image=await api.docker('inspect','--type','container','--format','{{.Image}}',v)
  requireValid(/^sha256:[a-f0-9]{64}$/.test(image),'BAD_IMAGE')
  const args=['exec','-w','/',v,'python3','-I','-B','-c',driver]
  const key=(result?result.versions.rustc:io.rust)?createHash('sha256').update(image+'/rustc').digest('hex'):image.slice(7)
  if(result)return api.docker(...args,'remember',key,result.kit,JSON.stringify(result.versions))
  const cached=JSON.parse(await api.docker(...args,'latest',key,'none'))
  if(cached===null)return null
  const entry=checked(cached.kit,cached.versions)
  if(io.rust)requireValid(/^\d+\.\d+\.\d+$/.test(entry.versions.rustc),'RUST_VERSION')
  await invoke(v,'verify',entry.kit)
  return entry
 }
 const install=async(cid,kit)=>{
  const versions=JSON.parse(await invoke(cid,'install',kit))
  return checked(kit,versions)
 }
 return {api,invoke,copy,bundle,stage,install,receipt}
}
export async function prepareToolchain(io={}){
 const {api,invoke,copy,bundle,stage,install,receipt}=lifecycle(io)
 const owner=ident(),slot='toolchain'
 let where='vault',cid,failed
 try{
  const v=await api.inspect(vault)
  where='cache'
  const cached=await receipt(v)
  if(cached)return cached
  where='create'
  cid=await api.create(location(owner,slot).name,owner,'bridge')
  where='update'
  await invoke(cid,'update')
  where='download'
  const kit=await invoke(cid,'download')
  requireValid(hex.test(kit),'BAD_ID')
  where='compile'
  const result=await install(cid,kit)
  if(io.rust)requireValid(!!result.versions.rustc,'RUST_MISSING')
  where='stage'
  await invoke(v,'stage')
  where='transfer'
  await copy(cid,bundle,v,stage)
  where='publish'
  await invoke(v,'publish',kit)
  await receipt(v,result)
  return result
 }catch(err){failed=issue(where,err);throw failed}
 finally{
  if(cid)try{
   await api.docker('stop','-t','3',cid)
   await api.removeVerified(cid,owner,slot)
  }catch(err){
   if(!failed)throw issue('cleanup',err)
   failed.detail+=' cleanup=failed'
  }
 }
}
export async function installToolchain(cid,kit,io={}){
 const {api,invoke,copy,bundle,install,receipt}=lifecycle(io)
 let where='identity'
 try{
  requireValid(typeof cid==='string'&&hex.test(cid)&&typeof kit==='string'&&hex.test(kit),'BAD_ID')
  const record=await api.docker('inspect','--type','container','--format','{{index .Config.Labels "pirten.workspace.v2"}}|{{.Name}}',cid)
  const [owner,name]=record.split('|')
  const prefix='/pirten-p'+owner.slice(0,15)+'-'
  requireValid(hex.test(owner)&&name?.startsWith(prefix),'BAD_OWNER')
  const slot=name.slice(prefix.length)
  requireValid(/^[a-z][a-z0-9_-]{0,31}$/.test(slot)&&'/'+location(owner,slot).name===name,'BAD_OWNER')
  requireValid(await api.inspect(cid,owner,'bridge')===cid,'BAD_OWNER')
  const v=await api.inspect(vault)
  where='verify'
  await invoke(v,'verify',kit)
  where='slot'
  await invoke(cid,'slot')
  where='transfer'
  await copy(v,'/toolchains/'+kit,cid,bundle)
  where='install'
  const result=await install(cid,kit)
  where='receipt'
  await receipt(v,result)
  return result
 }catch(err){throw issue(where,err)}
}
