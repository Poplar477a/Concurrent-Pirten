import unittest, tempfile, sys, base64
from unittest.mock import patch
from pathlib import Path
root=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(root/'plugins/pirten/scripts'))
import pirten as p

class Test(unittest.TestCase):
    def call(self,*args):
        with patch.object(sys,'argv',['pirten','--repo',str(self.repo),*args]):
            return p.main()
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo=Path(tmp.name)/'repo'
        self.repo.mkdir()
        self.enterContext(patch.object(p,'HOME',self.repo.parent/'state'))
        self.enterContext(patch.object(p,'doctor',return_value={}))
        self.enterContext(patch.object(p,'environment',return_value={}))
        p.git(self.repo,'init','-q')
        f=self.repo/'validation.py'
        f.write_bytes(b'a\n')
        p.git(self.repo,'add','.')
        self.commit()
        f.write_bytes(b'b\n')
        diff=p.git(self.repo,'diff','--binary')
        f.write_bytes(b'a\n')
        self.result=dict(calls=20,body='note',patch=base64.b64encode(diff).decode())
        self.worker=self.enterContext(patch.object(p,'execute',return_value=self.result))
        self.plan=p.read(root/'examples/plan.json')
        self.plan['parallel']=1
        self.call('init','local')
    def commit(self):
        p.git(self.repo,'-c','user.name=Example','-c','user.email=local@example.invalid','commit','--allow-empty','-qm','baseline')
    def dispatch(self):
        f=self.repo.parent/'plan.json'
        p.write(f,self.plan)
        return self.call('run',str(f))['tasks']
    def test_apply(self):
        self.plan['tasks'].pop()
        self.assertEqual(self.dispatch()[0]['state'],'review')
        with self.assertRaisesRegex(ValueError,'READ_HANDOFF'):self.call('apply')
        self.call('--receipt',self.call('handoff')['receipt'],'apply')
        self.assertEqual(p.git(self.repo,'show',':validation.py'),b'b\n')
    def test_base(self):
        self.plan['tasks'].pop()
        self.dispatch()
        receipt=self.call('handoff')['receipt']
        self.commit()
        with self.assertRaisesRegex(ValueError,'BASE_CHANGED'):self.call('--receipt',receipt,'apply')
    def test_outside(self):
        self.plan['tasks'].pop(0)
        self.assertEqual(self.dispatch()[0]['error'],'OUTSIDE_OWNERSHIP')
    def test_pause(self):
        self.result.update(error='RATE_LIMIT',patch='')
        self.assertEqual(self.dispatch()[1]['state'],'held')
        with self.assertRaisesRegex(ValueError,'REVIEW_PREVIOUS_BATCH'):self.dispatch()
        self.assertTrue((p.HOME/'rate-limit.json').exists())
    def test_short(self):
        self.result.update(calls=17)
        tasks=self.dispatch()
        self.assertTrue(tasks[0]['short'])
        self.assertEqual(tasks[1]['state'],'held')
    def test_limit(self):
        self.plan['parallel']=32
        self.assertEqual(p.validate(self.plan,1),1)
        self.plan['tasks'][1]['files']=['Validation.py']
        with self.assertRaisesRegex(ValueError,'FILE_OVERLAP'):p.validate(self.plan,2)
    def test_no_fallback(self):
        self.call('init','docker')
        p.doctor.side_effect=ValueError('IMAGE_CHANGED')
        with self.assertRaisesRegex(ValueError,'IMAGE_CHANGED'):self.dispatch()
        self.worker.assert_not_called()
if __name__=='__main__':unittest.main()
