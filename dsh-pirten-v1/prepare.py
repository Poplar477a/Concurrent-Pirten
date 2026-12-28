import json,os,shutil,subprocess,sys
import shlex
from pathlib import Path

p=json.load(sys.stdin)
os.umask(0o077)
repo=Path('/workspace')/p['project']
wt,home,tmp=map(Path,(p['dir'],p['home'],p['tmp']))
slot=p['slot']
if tmp != Path('/tmp')/('wt-'+p['key']+'-'+slot) or tmp.parent.resolve()!=tmp.parent:
    sys.exit(44)
def git(path,*args):
    return subprocess.check_output(['git','-C',str(path),*args],text=True).strip()

for directory in (home,tmp,wt.parent):
    directory.mkdir(parents=True,exist_ok=False)
scratch=tmp/'scratch'
scratch.mkdir(mode=0o700)
helper=tmp/'in-scratch'
helper.write_text('''#!/bin/sh
umask 077
expected='''+shlex.quote(str(tmp))+'''
[ "${TMPDIR:-}" = "$expected" ] || exit 44
cd -P "$expected/scratch" || exit 44
[ "$(pwd -P)" = "$expected/scratch" ] || exit 44
[ "$#" -gt 0 ] || exit 44
exec "$@"
''')
helper.chmod(0o700)
git(repo,'worktree','add','-b',p['branch'],str(wt),p['head'])
if (wt.resolve()!=wt or git(wt,'branch','--show-current')!=p['branch']
    or git(wt,'rev-parse','HEAD')!=p['head'] or git(wt,'status','--porcelain')):
    sys.exit(41)
for name in p['owned_files']:
    target=wt/name
    if (not target.is_relative_to(wt) or target.resolve()!=target
        or target.is_symlink() or (target.exists() and (p.get('reviewOnly') or not target.is_file()))):
        sys.exit(43)
    if any(parent.is_symlink() or (parent.exists() and not parent.is_dir())
           for parent in target.parents):
        sys.exit(43)
handoff=wt/('HANDOFF-'+slot+'.md')
if handoff.is_symlink() or handoff.exists():
    sys.exit(42)
with (repo/'.git/info/exclude').open('a') as out:
    out.write('\n/HANDOFF-*.md\n')
handoff.write_text(p['handoff'])
(tmp/'slot.sh').write_text(p['runner'].replace('\r\n','\n'))
(tmp/'prompt').write_text(p['prompt'])
runtime=Path('/opt/pirten-runtime')
skill=home/'skills/session-handoff'
skill.mkdir(parents=True)
shutil.copyfile(runtime/'codex-AGENTS.md',home/'AGENTS.md')
shutil.copyfile(runtime/'skills/session-handoff/SKILL.md',skill/'SKILL.md')
config='''model = "gpt-6.3-astra"
model_provider = "pirten"
model_reasoning_effort = "high"
approval_policy = "never"
sandbox_mode = "danger-full-access"
[model_providers.pirten]
name = "Pirten"
base_url = "https://free.pirten.com/v1"
wire_api = "responses"
supports_websockets = false
requires_openai_auth = false
env_key = "PIRTEN_API_KEY"
[agents]
max_threads = 1
max_depth = 1
'''
if p['provider']=='ws':
    config=config.replace('https://free.pirten.com/v1','https://api.pirten.com').replace(
        'supports_websockets = false','supports_websockets = true\nenv_http_headers = { "x-openai-actor-authorization" = "PIRTEN_ACTOR" }')
elif p['provider']!='free':
    sys.exit(45)
(home/'config.toml').write_text(config)
if git(wt,'status','--porcelain') or not (runtime/'check_calls.py').is_file():
    sys.exit(43)

