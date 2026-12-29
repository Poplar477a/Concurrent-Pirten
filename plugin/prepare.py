import json,os,hashlib,subprocess,sys,re
import shlex
from pathlib import Path

p=json.load(sys.stdin)
os.umask(0o077)
repo=Path('/workspace')/p['project']
wt,home,tmp=map(Path,(p['dir'],p['home'],p['tmp']))
slot=p['slot']
if (not re.fullmatch('[a-z][a-z0-9_-]{0,31}',slot)
    or not re.fullmatch('p[a-f0-9]{15}',p['key'])
    or wt!=Path('/workspace-wt')/p['key']/slot
    or home!=Path('/root/.codex-wt')/(p['key']+'-'+slot)
    or '$session-handoff' not in p['prompt']):
    sys.exit(47)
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
git(wt,'config','--local','user.name','Pirten')
git(wt,'config','--local','user.email','local@example.invalid')
if (wt.resolve()!=wt or git(wt,'branch','--show-current')!=p['branch']
    or git(wt,'rev-parse','HEAD')!=p['head'] or git(wt,'status','--porcelain')):
    sys.exit(41)
prior=p.get('prior')
if prior:
    if (prior['slot']!=slot or prior['head']!=p['head'] or p['owned_files']!=[prior['file']]
        or git(wt,'rev-parse','HEAD:'+prior['file'])!=prior['blob']
        or git(wt,'hash-object','--',prior['file'])!=prior['blob']):
        sys.exit(46)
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
(tmp/'assignment.txt').write_text(p['handoff'])
(tmp/'slot.sh').write_text(p['runner'].replace('\r\n','\n'))
(tmp/'prompt').write_text(p['prompt'])
governor=tmp/'budget.py'
governor.write_text(p['budget'])
(tmp/'provider_error.py').write_text(p['providerError'],encoding='utf8')
(tmp/'content_safety.py').write_text(p['contentSafety'],encoding='utf8')
import runpy
(home/'hooks.json').write_text(runpy.run_path(str(governor))['hooks'](tmp))
runtime=Path('/opt/pirten-runtime')
# Replace the image's legacy helper only inside this disposable slot.
helper=runtime/'check_calls.py'
if helper.resolve()!=helper or not helper.is_file() or helper.stat().st_nlink!=1:sys.exit(43)
helper.write_text(p['budget'],encoding='utf8')
skill=home/'skills/session-handoff'
skill.mkdir(parents=True)
agents_file,skill_file=home/'AGENTS.md',skill/'SKILL.md'
for dest,key in ((agents_file,'agents'),(skill_file,'skill')):
    if dest.resolve()!=dest or handoff.name not in p[key] or '{{SLOT}}' in p[key]:
        sys.exit(47)
    with dest.open('x',encoding='utf8') as stream:stream.write(p[key])
if hashlib.sha256(agents_file.read_bytes()+skill_file.read_bytes()).hexdigest()!=p['rulesHash']:
    sys.exit(47)
config='''model = "gpt-6.3-astra"
tool_output_token_limit = 3000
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
request_max_retries = 0
stream_max_retries = 0
[shell_environment_policy]
inherit = "all"
exclude = ["PIRTEN_API_KEY", "PIRTEN_ACTOR"]
[agents]
max_threads = 1
max_depth = 1
'''
config+='\n[projects."'+str(wt)+'"]\ntrust_level = "trusted"\n'
if p['provider']=='ws':
    config=config.replace('https://free.pirten.com/v1','https://api.pirten.com').replace(
        'supports_websockets = false','supports_websockets = true\nenv_http_headers = { "x-openai-actor-authorization" = "PIRTEN_ACTOR" }')
elif p['provider']!='free':
    sys.exit(45)
(home/'config.toml').write_text(config)
if git(wt,'status','--porcelain') or not (runtime/'check_calls.py').is_file():
    sys.exit(43)


pinned=[home/'config.toml',home/'hooks.json',governor,agents_file,skill_file,tmp/'assignment.txt',tmp/'content_safety.py',tmp/'provider_error.py']
print(hashlib.sha256(b''.join(f.read_bytes() for f in pinned)).hexdigest())
