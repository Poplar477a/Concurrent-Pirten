"""Offline integration test for the pinned Codex image. No account or API connection."""
import json,os,subprocess as sp,threading,tempfile,sys
from pathlib import Path
from http.server import BaseHTTPRequestHandler,HTTPServer
root=Path(tempfile.mkdtemp())
os.chdir(root)
home=root/'home'
home.mkdir()
os.environ['CODEX_HOME']=str(home)
sp.run(['git','init','-q'],check=True)
seen=[]
class Stub(BaseHTTPRequestHandler):
    def log_message(self,*a):pass
    def do_POST(self):
        request=self.rfile.read(int(self.headers['Content-Length']))
        seen.append(request)
        n=len(seen)
        item={'type':'function_call','id':'fc_'+str(n),'call_id':'call_'+str(n),'name':'exec_command','arguments':json.dumps({'cmd':'touch should-not-execute'})}
        if n>=2:item={'type':'message','id':'msg_final','role':'assistant','content':[{'type':'output_text','text':'done'}]}
        events=[dict(type='response.created',response={'id':'resp_'+str(n),'status':'in_progress'}),
        dict(type='response.output_item.added',output_index=0,item=item),
        dict(type='response.output_item.done',output_index=0,item=item),
        dict(type='response.completed',response={'id':'resp_'+str(n),'status':'completed','output':[item],'usage':{'input_tokens':184000,'output_tokens':16,'total_tokens':184016}})]
        body=''.join('event: '+e['type']+'\ndata: '+json.dumps(e)+'\n\n' for e in events).encode()
        self.send_response(200)
        self.send_header('Content-Type','text/event-stream')
        self.send_header('Content-Length',str(len(body)))
        self.end_headers()
        self.wfile.write(body)
server=HTTPServer(('127.0.0.1',0),Stub)
threading.Thread(target=server.serve_forever,daemon=True).start()
(home/'config.toml').write_text(f'''model = "gpt-6.3-astra"
model_provider = "offline"
[model_providers.offline]
name = "offline"
wire_api = "responses"
base_url = "http://127.0.0.1:{server.server_port}/v1"
request_max_retries = 0
stream_max_retries = 0
[projects."{root}"]
trust_level = "trusted"
''')
program=sys.stdin.read()
(root/'budget.py').write_text(program)
namespace={'__name__':'governor'}
exec(program,namespace)
(home/'hooks.json').write_text(namespace['hooks'](root))
p=sp.run(['python3','-I','-B',str(root/'budget.py'),'run','codex','exec','--no-subagents','--trust','--dangerously-bypass-approvals-and-sandbox','run test'],capture_output=True,timeout=35)
receipt=json.loads((root/'budget.json').read_text())
print('CLI exit',p.returncode,'turns',len(seen),'blocked',not Path('should-not-execute').exists(),receipt)
assert p.returncode==0 and len(seen)==2 and not Path('should-not-execute').exists()
assert any(b'184000' in r for r in seen) and receipt['stage']=='handoff'
