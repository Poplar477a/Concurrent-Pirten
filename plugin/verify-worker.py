import os,sys,json,subprocess as sp,threading,runpy,contextlib,io
from pathlib import Path
from http.server import BaseHTTPRequestHandler,HTTPServer
# Some Linux kernels create dormant tunnel interfaces in every new network namespace.
net=Path('/sys/class/net')
assert Path('/.dockerenv').is_file() and (net/'lo').is_dir()
for dev in net.iterdir():
    if dev.name=='lo':continue
    assert dev.name in {'erspan0','gre0','gretap0','ip6_vti0','ip6gre0','ip6tnl0','ip_vti0','sit0','tunl0'}
    assert (dev/'operstate').read_text().strip()=='down' and not int((dev/'flags').read_text(),16)&1
assert all(row.split()[0]=='lo' for row in Path('/proc/net/route').read_text().splitlines()[1:])
v6=Path('/proc/net/ipv6_route')
assert not v6.exists() or all(row.split()[-1]=='lo' for row in v6.read_text().splitlines())
p=json.load(sys.stdin)
assert p['project']=='test-project' and p['slot']=='task1'
work,home,tmp=map(Path,(p['dir'],p['home'],p['tmp']))
repo=Path('/workspace')/p['project']
os.chdir('/')
repo.parent.rmdir()
repo.mkdir(parents=True)
def git(root,*args):return sp.check_output(['git','-C',str(root),*args],text=True).strip()
git(repo,'init','-q','-b','main')
(repo/'AGENTS.md').write_text('Local repository instructions preserved.')
(repo/'SKILL.md').write_text('Local file preserved.')
git(repo,'add','AGENTS.md','SKILL.md')
git(repo,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','init')
p['head']=git(repo,'rev-parse','HEAD')
runtime=Path('/opt/pirten-runtime')
runtime.mkdir(exist_ok=True)
if not (runtime/'check_calls.py').exists():(runtime/'check_calls.py').touch()
result=sp.run(['python3','-I','-B','-c',p.pop('prepare')],input=json.dumps(p),text=True,capture_output=True)
assert result.returncode==0,('prepare',result.returncode)
os.chdir(work)
assert (work/'AGENTS.md').read_text()=='Local repository instructions preserved.'
assert (work/'SKILL.md').read_text()=='Local file preserved.'
assert (home/'AGENTS.md').read_text()==p['agents']
assert (home/'skills/session-handoff/SKILL.md').read_text()==p['skill']
note=work/'HANDOFF-task1.md'
assert note.read_text()==p['handoff']
os.environ.update(CODEX_HOME=str(home),PIRTEN_SLOT='task1',TMPDIR=str(tmp))
flags=[]
class Handler(BaseHTTPRequestHandler):
    def log_message(self,*a):pass
    def do_POST(self):
        body=self.rfile.read(int(self.headers['content-length']))
        text=json.dumps(json.loads(body),ensure_ascii=False)
        flags.append([s in text for s in ['本轮必须交付','本轮交接流程','Local repository instructions preserved.','本槽还缺少可用交接正文','HANDOFF-task1.md']])
        item=dict(type='message',id='msg_1',role='assistant',content=[dict(type='output_text',text='offline verification')])
        if len(flags)==2 and flags[-1][3]:
            body='## 1. 目标\n核对隔离交接\n## 2. 修改\n仅做离线演练\n## 3. 验证\n已核对槽位\n## 4. 剩余\n无\n## 5. 限制\n使用离线响应'
            patch='*** Begin Patch\n*** Update File: HANDOFF-task1.md\n@@\n'+'\n'.join('-'+line for line in p['handoff'].splitlines())+'\n'+'\n'.join('+'+line for line in body.splitlines())+'\n*** End Patch'
            item=dict(type='custom_tool_call',id='tool_1',call_id='call_1',name='apply_patch',input=patch,status='completed')
        events=[dict(type='response.created',response=dict(id='resp_'+str(len(flags)))),dict(type='response.output_item.done',item=item),dict(type='response.completed',response=dict(id='resp_'+str(len(flags)),status='completed',output=[item],usage=dict(input_tokens=2000,output_tokens=16,total_tokens=2016)))]
        self.send_response(200)
        self.send_header('Content-Type','text/event-stream')
        self.end_headers()
        for event in events:self.wfile.write(('data: '+json.dumps(event)+'\n\n').encode())
srv=HTTPServer(('127.0.0.1',0),Handler)
threading.Thread(target=srv.serve_forever,daemon=True).start()
conf=home/'config.toml'
conf.write_text(conf.read_text().replace('https://free.pirten.com/v1',f'http://127.0.0.1:{srv.server_port}/v1').replace('env_key = "PIRTEN_API_KEY"',''))
before=conf.read_bytes()
r=sp.run(['sh','-e',str(tmp/'slot.sh')],capture_output=True,timeout=42)
assert r.returncode==0,('CLI',r.returncode,flags)
assert flags==[[True,True,True,False,True],[True]*5,[True]*5],(flags,(tmp/'handoff-reminded').exists(),(tmp/'budget.json').read_text())
assert (tmp/'handoff-reminded').is_file() and '## 5.' in note.read_text()
assert not (work/'HANDOFF.md').exists() and not git(work,'status','--porcelain')
assert before==conf.read_bytes(),'changed CLI config'
assert len(list((home/'sessions').rglob('*.jsonl')))==1
close=runpy.run_path(str(tmp/'budget.py'))['closeout']
def verify_no_reminder():
    sys.stdin=io.StringIO('{}')
    with contextlib.redirect_stdout(io.StringIO()) as output:
        assert close(home,tmp)==0
    assert not output.getvalue()
written=note.read_text()
probe={}
exec(p['probe'],probe)
captured=probe['handoff_text'](work,p['slot'])
captured['rulesHash']=probe['rules_digest'](home)
assert captured['rulesHash']==p['rulesHash']
(home/'AGENTS.md').write_text('changed')
assert probe['rules_digest'](home)!=p['rulesHash']
(home/'AGENTS.md').write_text(p['agents'])
note.write_text(p['handoff'])
verify_no_reminder()
(tmp/'handoff-reminded').unlink()
note.write_text(written)
verify_no_reminder()
note.write_text(p['handoff'])
with next((home/'sessions').rglob('*.jsonl')).open('a') as f:
    f.write((json.dumps({'type':'token_usage_record','payload':{'usage':{'input_tokens':2000}}})+'\n')*68)
verify_no_reminder()
print(json.dumps(captured))
