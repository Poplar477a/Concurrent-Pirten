"""Explicit checks of built ZIPs in disposable homes. No real provider requests.

PowerShell on Linux checks Windows scripts for compatibility only. It does not
verify Windows DPAPI, DeepSeekHarness, Docker Desktop or browser rendering.
"""
import argparse
import ast
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import platform
import shutil
import stat
import subprocess
import sys
import tempfile
import tomllib
from zipfile import ZipFile

from build_editions import DSH, WINDOWS, LINUX, TERMINAL, EDITIONS, release_version

ROOT=Path(__file__).resolve().parents[1]


def require(ok,reason):
    if not ok:
        raise ValueError(reason)


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('archives',type=Path)
    parser.add_argument('--release',type=release_version,default='0.1.0')
    parser.add_argument('--image',help='Optional complete trusted local Docker image ID for offline smoke')
    parser.add_argument('--report',type=Path)
    group=parser.add_mutually_exclusive_group()
    group.add_argument('--windows-only',action='store_true',
                       help='Check the two Windows packages using the full checksum file.')
    group.add_argument('--linux-only',action='store_true',
                       help='Check the two Linux packages using the full checksum file.')
    args=parser.parse_args()
    archives=args.archives.resolve()
    expected={f'Pirten-{edition}-{args.release}.zip':edition for edition in EDITIONS}
    sums={}
    for line in (archives/'Pirten-SHA256SUMS.txt').read_text().splitlines():
        digest,name=line.split('  ')
        require(name not in sums,'DUPLICATE_CHECKSUM')
        sums[name]=digest
    require(set(sums)==set(expected),'CHECKSUM_SCOPE')
    selected=(DSH,WINDOWS) if args.windows_only else (LINUX,TERMINAL) if args.linux_only else EDITIONS
    rows=[]
    pwsh=shutil.which('pwsh')
    with tempfile.TemporaryDirectory(prefix='pirten-release-check-') as directory:
        base=Path(directory).resolve()
        envs={}
        folders={}
        for filename,edition in expected.items():
            if edition not in selected:continue
            archive=archives/filename
            actual=hashlib.sha256(archive.read_bytes()).hexdigest()
            require(actual==sums[filename],'CHECKSUM_MISMATCH '+edition)
            folder=base/edition/'发行包 test'
            folder.mkdir(parents=True)
            with ZipFile(archive) as bundle:
                require(bundle.testzip() is None,'ZIP_CRC '+edition)
                require(len(bundle.namelist())==len(set(bundle.namelist())),'ZIP_DUPLICATE')
                for member in bundle.infolist():
                    path=PurePosixPath(member.filename)
                    mode=member.external_attr>>16
                    require(not path.is_absolute() and '..' not in path.parts and
                            chr(92) not in member.filename and not stat.S_ISLNK(mode),'ZIP_PATH')
                    if member.filename in ('codex/pirten','codex/install.sh'):
                        require(mode&0o111==0o111,'ZIP_EXECUTABLE')
                bundle.extractall(folder)
            for name in ('codex/pirten','codex/install.sh'):
                target=folder/name
                if target.exists():target.chmod(0o755)
            home=base/edition/'home'
            home.mkdir()
            (home/'.codex').mkdir()
            keep=('PATH','SYSTEMROOT','WINDIR','PATHEXT','COMSPEC','LANG','LC_ALL',
                  'DOCKER_HOST','DOCKER_CONTEXT','DOCKER_CONFIG')
            env={key:os.environ[key] for key in keep if key in os.environ}
            env.update(HOME=str(home),USERPROFILE=str(home),CODEX_HOME=str(home/'.codex'),
                       PYTHONDONTWRITEBYTECODE='1',GIT_CONFIG_NOSYSTEM='1',
                       GIT_CONFIG_GLOBAL=os.devnull,POWERSHELL_TELEMETRY_OPTOUT='1',
                       POWERSHELL_UPDATECHECK='Off')
            envs[edition]=env
            folders[edition]=folder
            rows.append(dict(edition=edition,check='archive',status='passed',sha256=actual,
                             files=sum(path.is_file() for path in folder.rglob('*'))))

        def run(edition,*command,ok=True,timeout=60):
            result=subprocess.run(command,cwd=folders[edition],env=envs[edition],
                input=b'',capture_output=True,timeout=timeout)
            require((result.returncode==0)==ok,
                    'EXIT '+str(result.returncode)+' '+result.stderr.decode('utf8','replace')[-1000:])
            return result.stdout.decode('utf8','replace')

        def check(edition,name,action):
            try:
                detail=action()
                rows.append(dict(edition=edition,check=name,status='passed',detail=detail))
            except Exception as error:
                rows.append(dict(edition=edition,check=name,status='failed',detail=str(error)[:1200]))
            print(edition,name,rows[-1]['status'],flush=True)

        def syntax(edition):
            counts=dict(python=0,javascript=0)
            for file in folders[edition].rglob('*'):
                if not file.is_file() or 'node_modules' in file.parts:continue
                if file.suffix=='.py':
                    ast.parse(file.read_text(encoding='utf-8-sig'),filename=file.name)
                    counts['python']+=1
                if file.suffix in ('.mjs','.js'):
                    run(edition,'node','--check',str(file))
                    counts['javascript']+=1
            if pwsh:
                script="$ErrorActionPreference='Stop';Get-ChildItem -Recurse -Filter *.ps1 | ForEach-Object {$tokens=$null;$errors=$null;[void][System.Management.Automation.Language.Parser]::ParseFile($_.FullName,[ref]$tokens,[ref]$errors);if($errors.Count){throw 'PowerShell syntax'}}"
                run(edition,pwsh,'-NoProfile','-NonInteractive','-Command',script)
            return counts

        def launch(edition,*args,ok=True):
            if edition==WINDOWS:
                require(bool(pwsh),'POWERSHELL_UNAVAILABLE')
                command=[pwsh,'-NoProfile','-NonInteractive','-File','codex/pirten.ps1']
            else:command=['./codex/pirten']
            return run(edition,*command,*args,ok=ok)

        def terminal(edition):
            require('并发' in launch(edition,'panel','show'),'PANEL_OVERVIEW')
            require('并发' in launch(edition),'DEFAULT_ENTRY')
            require('emergency' in launch(edition,'--help'),'DISPATCH_HELP')
            require(json.loads(launch(edition,'sessions'))==dict(limit=128,sessions=[]),'SESSION_INDEX')
            launch(edition,'panel','accounts')
            launch(edition,'panel','repos')
            launch(edition,'panel','history')
            if edition==TERMINAL:
                require(not list(folders[edition].rglob('*.html')),'CLI_HAS_HTML')
                require(not (folders[edition]/'plugin/panel-http.mjs').exists(),'CLI_HAS_HTTP')
                launch(edition,'web',ok=False)
            return 'isolated home, no account import or model calls'

        def install_codex(edition):
            if edition==WINDOWS:
                require(bool(pwsh),'POWERSHELL_UNAVAILABLE')
                command=[pwsh,'-NoProfile','-NonInteractive','-File','codex/install.ps1']
                uninstall='-Uninstall'
            else:
                command=['./codex/install.sh']
                uninstall='--uninstall'
            home=Path(envs[edition]['CODEX_HOME'])
            config=home/'config.toml'
            config.write_text('[plugins."other@fixture"]\nenabled = false\n')
            state=home.parent/'.pirten-codex'
            state.mkdir(exist_ok=True)
            (state/'keep').write_text('user data')
            run(edition,*command,timeout=90)
            source=folders[edition]/'codex/plugins/pirten'
            version=json.loads((source/'.codex-plugin/plugin.json').read_text())['version']
            cache=home/'plugins/cache/pirten-local/pirten'/version
            source_files={str(path.relative_to(source)):path.read_bytes() for path in source.rglob('*') if path.is_file()}
            cached_files={str(path.relative_to(cache)):path.read_bytes() for path in cache.rglob('*') if path.is_file()}
            require(source_files==cached_files,'PLUGIN_CACHE_DRIFT')
            def check_removed():
                run(edition,*command,uninstall,timeout=90)
                cfg=tomllib.loads(config.read_text(encoding='utf-8-sig'))
                require('pirten@pirten-local' not in cfg.get('plugins',{}),'PLUGIN_STILL_REGISTERED')
                require('pirten-local' not in cfg.get('marketplaces',{}),'MARKETPLACE_STILL_REGISTERED')
                require(not cache.exists(),'PLUGIN_CACHE_REMAINS')
                require(cfg['plugins']['other@fixture']==dict(enabled=False) and
                        (state/'keep').read_text()=='user data','UNRELATED_DATA_CHANGED')
            check_removed()
            check_removed()
            run(edition,*command,timeout=90)
            require((cache/'.codex-plugin/plugin.json').is_file(),'PLUGIN_REINSTALL')
            # Simulate another plugin using the same marketplace after an upgrade.
            with config.open('a',encoding='utf8') as stream:
                stream.write('\n[plugins."other@pirten-local"]\nenabled = false\n')
            run(edition,*command,uninstall,timeout=90)
            cfg=tomllib.loads(config.read_text(encoding='utf-8-sig'))
            require('pirten-local' in cfg.get('marketplaces',{}) and
                    cfg['plugins']['other@pirten-local']==dict(enabled=False) and
                    'pirten@pirten-local' not in cfg['plugins'] and not cache.exists(),
                    'SHARED_MARKETPLACE_CHANGED')
            return dict(version=version,files=len(cached_files),sourceMatches=True,
                        uninstall=True,reinstall=True,sharedMarketplacePreserved=True)

        def install_dsh():
            edition=DSH
            require(bool(pwsh),'POWERSHELL_UNAVAILABLE')
            home=Path(envs[edition]['HOME'])
            profile=home/'.dsh/profiles/desktop'
            profile.mkdir(parents=True)
            original='# Disposable DSH profile\n- insert:\n    - id: local-fixture\n      name: local-fixture\n'
            (profile/'cordis.patch.yml').write_text(original)
            manifest=profile/'package.json'
            package=dict(dependencies={'local-fixture':'1.0.0'},dsh=dict(profile=dict(bundles=['local-fixture'])))
            manifest.write_text(json.dumps(package))
            # On Linux only, adapt the Windows command name to the actual Node
            # executable. This verifies the installer logic, not Windows itself.
            if os.name!='nt':
                binpath=home/'bin'
                binpath.mkdir()
                (binpath/'node.exe').symlink_to(shutil.which('node'))
                envs[edition]['PATH']=str(binpath)+os.pathsep+envs[edition]['PATH']
            command=[pwsh,'-NoProfile','-NonInteractive','-File','plugin/install.ps1']
            dest=home/'.dsh/plugins/dsh-pirten-native'
            module='dsh-pirten-workspaces-v297'
            modules=profile/'node_modules'/module
            def check_removed(expected):
                run(edition,*command,'-Uninstall')
                require((profile/'cordis.patch.yml').read_text().strip()==expected.strip(),'DSH_UNINSTALL')
                require(json.loads(manifest.read_bytes())==package,'DSH_DEPENDENCY_OR_BUNDLE_REMAINS')
                require(not dest.exists() and not modules.exists(),'DSH_FILES_REMAIN')
            run(edition,*command)
            require((dest/'native.mjs').is_file(),'DSH_NATIVE_MISSING')
            require((dest/'node_modules/zod/package.json').is_file(),'DSH_ZOD_MISSING')
            installed=json.loads(manifest.read_bytes())
            require(installed['dependencies'][module]=='file:../../plugins/dsh-pirten-native'
                    and (modules/'native.mjs').is_file(),'DSH_MODULE_MISSING')
            installed['dsh']['profile']['bundles'].append(module)
            manifest.write_text(json.dumps(installed))
            (dest/'active.json').write_text('{}')
            config=(profile/'cordis.patch.yml').read_text()
            require(config.count('# BEGIN dsh-pirten managed')==1,'DSH_REGISTRATION')
            run(edition,*command)
            require((profile/'cordis.patch.yml').read_text()==config,'DSH_INSTALL_NOT_IDEMPOTENT')
            check_removed(original)
            check_removed(original)
            # DSH also ships a fresh profile containing an empty YAML sequence.
            empty='# Disposable empty profile\n[]\n'
            (profile/'cordis.patch.yml').write_text(empty)
            run(edition,*command)
            clean=(profile/'cordis.patch.yml').read_text()
            require('[]' not in clean.splitlines() and clean.count('id: preset-pirten-review')==1,'DSH_EMPTY_PROFILE')
            run(edition,*command)
            require((profile/'cordis.patch.yml').read_text()==clean,'DSH_EMPTY_UPDATE')
            check_removed(empty)
            dest.mkdir()
            (dest/'native.mjs').write_text('user file')
            run(edition,*command,'-Uninstall')
            require((dest/'native.mjs').read_text()=='user file','DSH_UNMANAGED_REMOVED')
            (dest/'.managed').touch()
            (dest/'user.txt').write_text('keep')
            run(edition,*command,'-Uninstall')
            require(not (dest/'native.mjs').exists() and (dest/'user.txt').read_text()=='keep',
                    'DSH_USER_FILE_REMOVED')
            return 'install/update/uninstall with existing and empty disposable profiles on '+platform.system()

        def web(edition):
            target=('dashboard','createDashboard') if edition==DSH else ('codex-web','createCodexWeb')
            script="""
import assert from 'node:assert/strict'
import {once} from 'node:events'
const mod=await import('./plugin/%s.mjs')
const server=mod.%s({port:0})
await once(server,'listening')
try{
 const origin='http://127.0.0.1:'+server.address().port
 const request=(path,options={})=>fetch(origin+path,options)
 const headers={'X-Pirten-View':'1'}
 const page=await request('/')
 assert.equal(page.status,200)
 assert.match(await page.text(),/Pirten/)
 assert(page.headers.get('content-security-policy').includes("default-src 'none'"))
 assert.equal((await request('/view.js')).status,200)
 assert.equal((await request('/health')).status,403)
 const health=await (await request('/health',{headers})).json()
 assert.equal(health.ok,true)
 const batches=await request('/batches',{headers})
 assert.equal(batches.status,200)
 assert(Array.isArray((await batches.json()).batches))
 assert.equal((await request('/health',{headers:{...headers,Origin:'http://example.invalid'}})).status,403)
 assert.equal((await request('/limit',{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:'{}'})).status,403)
 const controller=new AbortController()
 const events=await request('/events',{headers:{'Sec-Fetch-Site':'same-origin'},signal:controller.signal})
 assert.equal(events.status,200)
 const reader=events.body.getReader()
 let frame=''
 const timeout=setTimeout(()=>controller.abort(),5000)
 try{while(!frame.includes('data: ')){const row=await reader.read();if(row.done)break;frame+=new TextDecoder().decode(row.value)}
 assert(frame.includes('data: '))}finally{clearTimeout(timeout);controller.abort()}
 console.log(JSON.stringify({page:true,health:true,batches:true,events:true,originProtection:true}))
}finally{server.closeAllConnections();server.close()}
""" % target
            return json.loads(run(edition,'node','--input-type=module','-e',script))

        for edition in selected:
            check(edition,'syntax',lambda e=edition:syntax(e))
            if edition==DSH:
                check(edition,'install-compatible',install_dsh)
            else:
                check(edition,'terminal',lambda e=edition:terminal(e))
                check(edition,'install',lambda e=edition:install_codex(e))
            if edition!=TERMINAL:check(edition,'web',lambda e=edition:web(e))
            if edition!=DSH and args.image:
                scripts=folders[edition]/'codex/plugins/pirten/scripts'
                check(edition,'docker-offline',lambda e=edition,s=scripts:run(e,
                    sys.executable,'-B',str(ROOT/'codex/tests/smoke.py'),'docker',str(s),
                    '--image',args.image,timeout=150))
        for edition in (DSH,WINDOWS):
            if edition not in selected:continue
            rows.append(dict(edition=edition,check='native-windows',status='not-verified',
                             detail='Native host and DPAPI checks run separately on Windows'))
    result=dict(release=args.release,platform=platform.system(),architecture=platform.machine(),editions=list(selected),
                providerRequests=0,ok=not any(row['status']=='failed' for row in rows),checks=rows,
                scope='portable runtime checks, native Windows coverage reported separately')
    if args.report:args.report.write_text(json.dumps(result,ensure_ascii=False,indent=2)+'\n')
    print(json.dumps(result,ensure_ascii=False,indent=2))
    return 0 if result['ok'] else 1


if __name__=='__main__':
    sys.exit(main())
