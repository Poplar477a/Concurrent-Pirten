import unittest,sys,json,tempfile,subprocess
from pathlib import Path
from budget import Meter,allowed,phase,run,hooks

class Budget(unittest.TestCase):
    def test_thresholds(self):
        for n,p,label,previous in [(52,140000,'warn','normal'),(60,160000,'finish','warn'),
                (68,180000,'handoff','finish'),(75,210000,'commit','handoff'),(86,225000,'stop','commit')]:
            self.assertEqual(phase(n-1,p-1),previous)
            self.assertEqual(phase(1,p),label)
            self.assertEqual(phase(n,1),label)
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
if __name__=='__main__':
    import unittest.mock
    unittest.main()
