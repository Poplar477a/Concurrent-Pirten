"""Per-worker context governor. Never copy prompts, tool arguments or output to the receipt."""
import json


def phase(calls,peak):
    for name,n,t in [('stop',86,225000),('commit',75,210000),('handoff',68,180000),
                     ('finish',60,160000),('warn',52,140000)]:
        if calls>=n or peak>=t:return name
    return 'normal'

class Meter:
    def __init__(self,home):
        self.base=home/'sessions'
        self.calls=self.peak=self.offset=0
        self.path=None
    def read(self):
        if not self.path:
            paths=list(self.base.rglob('*.jsonl'))
            if not paths:return 'normal'
            if len(paths)!=1:raise ValueError()
            self.path=paths[0]
        if self.path.resolve()!=self.path or self.path.stat().st_size<self.offset:raise ValueError()
        with self.path.open('rb') as f:
            f.seek(self.offset)
            while True:
                line=f.readline()
                if not line.endswith(b'\n'):break
                self.offset=f.tell()
                if b'"token_usage_record"' not in line:continue
                record=json.loads(line)
                if record.get('type')!='token_usage_record':continue
                self.calls+=1
                value=record['payload']['usage']['input_tokens']
                if type(value)!=int or value<0:raise ValueError()
                self.peak=max(self.peak,value)
        return phase(self.calls,self.peak)
