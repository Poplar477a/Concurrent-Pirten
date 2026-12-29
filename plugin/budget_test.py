import unittest,sys,json,tempfile,subprocess
from pathlib import Path
from budget import Meter,counter_meter,allowed,phase,run,hooks

class Budget(unittest.TestCase):
    def test_error_categories(self):
        from probe import classify_error
        for line,expected in [
            (b'ERROR: stream disconnected before completion: decoding response body',dict(streamFailure='DECODE')),
            (b'ERROR: stream disconnected before completion: error sending request',dict(streamFailure='SEND')),
            (b'ERROR: stream disconnected before completion',dict(streamFailure='DISCONNECTED')),
            (b'ERROR: unexpected status code: 524',dict(providerDenied=524)),
            (b'ERROR: HTTP/1.1 503',dict(providerDenied=503)),
            (b'ERROR: unexpected status 429 retry-after: 30',dict(providerDenied=429,retryAfter=30)),
            (b'ERROR: 401 access denied',dict(providerDenied=401)),
            (b'ERROR: status 403',dict(providerDenied=403)),
            (b'ERROR: failed at line 429',{}),(b'tool: error sending request',{})]:
            row={}
            classify_error(line,row)
            failure=row.pop("providerFailure",None)
            self.assertEqual(row,expected)
            if expected:self.assertIsNotNone(failure)
    def test_probe_session_metadata(self):
        from probe import session_id
        with tempfile.TemporaryDirectory() as tmp:
            work=Path(tmp).resolve()
            sid='00000000-1111-2222-3333-444444444444'
            path=work/('rollout-2026-12-29T00-00-00-'+sid+'.jsonl')
            entry=dict(type='session_meta',payload=dict(id=sid,cwd=str(work)))
            path.write_text(json.dumps(entry)+'\n')
            self.assertEqual(session_id(path,work),sid)
            self.assertIsNone(session_id(path,work/'other'))
            path.write_text(json.dumps(entry))
            self.assertIsNone(session_id(path,work))
            entry['payload']['id']=sid[::-1]
            path.write_text(json.dumps(entry)+'\n')
            self.assertIsNone(session_id(path,work))

    def test_probe_receipt(self):
        from probe import apply_budget
        valid=dict(stage='handoff',calls=68,peak=11111,usageHealthy=True,pendingTools=0,unmatchedTools=0)
        for delta in ({},{'stage':'wrong'},{'calls':67},{'peak':10},{'pendingTools':None},{'usageHealthy':False}):
            row=dict(calls=68,peakInput=11111)
            apply_budget(row,{**valid,**delta},True)
            self.assertEqual(row['usageHealthy'],not delta)
            if not delta:self.assertEqual(row['governor'],'handoff')

    def test_thresholds(self):
        for n,p,label,previous in [(52,140000,'warn','normal'),(60,160000,'finish','warn'),
                (68,180000,'handoff','finish'),(75,210000,'commit','handoff'),(86,225000,'stop','commit')]:
            self.assertEqual(phase(n-1,p-1),previous)
            self.assertEqual(phase(1,p),label)
            self.assertEqual(phase(n,1),label)
    def test_health(self):
        with tempfile.TemporaryDirectory() as d:
            home=Path(d).resolve()
            m=Meter(home)
            self.assertEqual(m.poll(final=True),'invalid')
            m.last_progress-=181
            self.assertEqual(m.poll(),'invalid')
            (home/'sessions').mkdir()
            f=home/'sessions/only.jsonl'
            f.write_text(json.dumps(dict(type='token_usage_record',payload=dict(usage=dict(input_tokens=240))))+'\n')
            self.assertEqual(m.poll(),'normal')
            m.last_progress-=181
            self.assertEqual(m.poll(),'invalid')
            with f.open('a') as out:out.write('{"type":"token_usage_record"')
            self.assertEqual(m.poll(final=True),'invalid')
    def test_ultra_silence_requires_valid_samples_and_has_finite_deadlines(self):
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as d,patch('budget.time.monotonic',return_value=0) as clock:
            home=Path(d).resolve()
            m=Meter(home,effort='ultra')
            clock.return_value=180
            self.assertEqual((m.poll(),m.timeout),('invalid','PROGRESS_TIMEOUT'))
            trace=home/'sessions/only.jsonl'
            trace.parent.mkdir()
            line=json.dumps(dict(type='token_usage_record',payload=dict(usage=dict(input_tokens=9424))))+'\n'
            trace.write_text(line*3)
            self.assertEqual(m.poll(),'normal')
            for seconds in (180,216,359):
                clock.return_value=180+seconds
                self.assertEqual((m.poll(),m.calls,m.timeout),('normal',3,None))
            clock.return_value=540
            self.assertEqual((m.poll(),m.timeout),('invalid','PROGRESS_TIMEOUT'))
            m.record(dict(type='response_item',payload=dict(type='function_call',call_id='a')))
            self.assertEqual(m.poll(),'normal')
            clock.return_value=780
            self.assertEqual((m.poll(),m.timeout),('invalid','USAGE_TIMEOUT'))
            trace.write_text('')
            self.assertEqual((m.poll(),m.timeout),('invalid',None))
    def test_pairs_and_trend(self):
        with tempfile.TemporaryDirectory() as d:
            home=Path(d).resolve()
            m=Meter(home)
            for value in (95000,105000,115000,125000,130000,139000):
                m.record(dict(type='token_usage_record',payload=dict(usage=dict(input_tokens=value))))
            self.assertTrue(m.early)
            def item(typ,key):
                m.record(dict(type='response_item',payload=dict(type=typ,call_id=key)))
            item('function_call','a')
            item('custom_tool_call','b')
            item('custom_tool_call_output','b')
            self.assertEqual(len(m.pending),1)
            self.assertEqual(m.poll(final=True),'invalid')
            item('function_call_output','a')
            self.assertFalse(m.pending)
            item('custom_tool_call_output','a')
            self.assertEqual(m.poll(),'invalid')
    def test_no_more_exploration(self):
        for stage in ('finish','handoff','commit','stop'):
            for cmd in ['cat src/lib.rs','git status && cat README.md','git diff','git log','git status | head','git add file && git diff; cat src']:
                self.assertFalse(allowed(stage,'Bash',{'command':cmd}))
            self.assertFalse(allowed(stage,'unknown',{}))
            self.assertEqual(allowed(stage,'Bash',{'command':'git add -- src/lib.rs && git commit -m "feat: lib"'}),stage!='stop')
            self.assertEqual(allowed(stage,'apply_patch',{}),stage in ('finish','handoff'))
    def test_closeout(self):
        self.assertTrue(allowed('finish','Bash',dict(command='rustc --edition=2021 --test src/test.rs -o "$TMPDIR/suite" && "$TMPDIR/suite"')))
        self.assertFalse(allowed('handoff','Bash',dict(command='rustc --test src/test.rs')))
    def test_meter(self):
        with tempfile.TemporaryDirectory() as d:
            home=Path(d).resolve()
            m=Meter(home)
            self.assertEqual(m.read(),'normal')
            trace=home/'sessions/a.jsonl'
            trace.parent.mkdir()
            def usage(n):
                return json.dumps(dict(type='token_usage_record',payload=dict(usage=dict(input_tokens=n))))+'\n'
            trace.write_text(usage(167001)+usage(180001)[:-1])
            self.assertEqual(m.read(),'finish')
            with trace.open('a') as f:f.write('\n'+usage(120001))
            self.assertEqual(m.read(),'handoff')
            self.assertEqual(m.calls,3)
            self.assertEqual(m.read(),'handoff')
            self.assertEqual(m.calls,3)
            trace.write_text('')
            self.assertRaises(ValueError,m.read)
    @unittest.skipUnless(sys.platform=='linux','Linux process supervisor')
    def test_watchdog(self):
        import os
        with tempfile.TemporaryDirectory() as d:
            home=Path(d)
            (home/'sessions').mkdir()
            (home/'sessions/only.jsonl').write_text(json.dumps(dict(type='token_usage_record',payload=dict(usage=dict(input_tokens=225001))))+'\n')
            (home/'hooks.json').write_text(hooks(home))
            exe=home/'codex'
            exe.write_text('#!/bin/sh\nsleep 60\n')
            exe.chmod(0o700)
            with unittest.mock.patch.dict(os.environ,{'PATH':str(home)+':/usr/bin:/bin'}):
                self.assertEqual(run(home,home,['codex','exec']),78)
                self.assertEqual(json.loads((home/'budget.json').read_text())['stage'],'stop')
                (home/'hooks.json').write_text('{}')
                self.assertEqual(run(home,home,['codex','exec']),44)
    def test_display_counter_reads_only_new_complete_records(self):
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as d:
            home=Path(d).resolve()
            trace=home/'sessions/only.jsonl'
            trace.parent.mkdir()
            consumed=0
            original=Path.open
            class Reader:
                def __init__(self,stream):self.stream=stream
                def __enter__(self):self.stream.__enter__();return self
                def __exit__(self,*args):return self.stream.__exit__(*args)
                def __getattr__(self,name):return getattr(self.stream,name)
                def readline(self,*args):
                    nonlocal consumed
                    data=self.stream.readline(*args)
                    consumed+=len(data)
                    return data
            def opened(path,*args,**kwargs):
                stream=original(path,*args,**kwargs)
                return Reader(stream) if path==trace and args==('rb',) else stream
            line=json.dumps(dict(type='token_usage_record',payload=dict(usage=dict(input_tokens=100))))+'\n'
            with patch.object(Path,'open',opened):
                for i in range(48):
                    with trace.open('a') as stream:stream.write(line)
                    meter=counter_meter(home)
                    self.assertEqual(meter.poll(final=True),'normal')
                    self.assertEqual(meter.calls,i+1)
            self.assertEqual(consumed,trace.stat().st_size)
            self.assertEqual(Meter(home).poll(final=True),'normal')
            self.assertEqual(Meter(home).read(),'normal')
            cache=home/'.pirten-counter.json'
            if sys.platform!='win32':self.assertEqual(cache.stat().st_mode&0o777,0o600)
            cache.write_text('{broken')
            self.assertEqual(counter_meter(home).calls,48)
            trace.write_text(line)
            self.assertEqual(counter_meter(home).calls,1)

    def test_counter_partial_tail_and_authoritative_meter_ignore_cache(self):
        with tempfile.TemporaryDirectory() as d:
            home=Path(d).resolve()
            trace=home/'sessions/only.jsonl'
            trace.parent.mkdir()
            line=json.dumps(dict(type='token_usage_record',payload=dict(usage=dict(input_tokens=120))))
            trace.write_text(line+'\n'+line)
            self.assertEqual(counter_meter(home).calls,1)
            with trace.open('a') as stream:stream.write('\n')
            self.assertEqual(counter_meter(home).calls,2)
            cache=home/'.pirten-counter.json'
            cache.write_text(json.dumps(dict(calls=999999)))
            fresh=Meter(home)
            self.assertEqual(fresh.poll(final=True),'normal')
            self.assertEqual(fresh.calls,2)
            self.assertEqual(counter_meter(home).calls,2)

if __name__=='__main__':
    import unittest.mock
    unittest.main()
