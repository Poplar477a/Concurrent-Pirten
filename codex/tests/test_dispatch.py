import unittest, tempfile, sys, base64, tomllib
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
        self.result=dict(calls=20,body='note',budget=dict(stage="normal",calls=20,peak=10,lastInput=10,
            pendingTools=0,unmatchedTools=0,callsToStop=66,inputToStop=224990,usageHealthy=True),patch=base64.b64encode(diff).decode())
        self.worker=self.enterContext(patch.object(p,'execute',return_value=self.result))
        self.plan=p.read(root/'examples/plan.json')
        self.plan['parallel']=1
        self.call('init','local')
    def commit(self):
        p.git(self.repo,'-c','user.name=Example','-c','user.email=local@example.invalid','commit','--allow-empty','-qm','baseline')
    def dispatch(self,*options):
        f=self.repo.parent/'plan.json'
        p.write(f,self.plan)
        return self.call(*options,'run',str(f))['tasks']
    def test_effort_is_explicit_and_shared_by_every_slot(self):
        import io,tarfile,json
        plan=self.repo.parent/'plan.json'
        self.plan['parallel']=2
        p.write(plan,self.plan)
        self.assertEqual(self.call('plan',str(plan))['effort'],'high')
        preview=self.call('--effort','Ultra','plan',str(plan))
        self.assertEqual((preview['model'],preview['effort']),('gpt-6.3-astra','ultra'))
        self.worker.assert_not_called()
        observed={}
        def capture(package,config,smoke,progress):
            archive=io.BytesIO()
            package(archive)
            archive.seek(0)
            with tarfile.open(fileobj=archive) as tar:
                task=json.load(tar.extractfile('task.json'))
                cfg=tomllib.loads(tar.extractfile('home/config.toml').read().decode())
            observed[task['slot']]=(task['effort'],cfg['model_reasoning_effort'],cfg['model'])
            if task['slot']=='task1':return self.result
            f=task['files'][0]
            diff=f'diff --git a/{f} b/{f}\nnew file mode 100644\n--- /dev/null\n+++ b/{f}\n@@ -0,0 +1 @@\n+pass\n'
            return dict(self.result,patch=base64.b64encode(diff.encode()).decode())
        self.worker.side_effect=capture
        tasks=self.dispatch('--effort','ultra')
        self.assertEqual([t['state'] for t in tasks],['review','review'])
        report=self.call('status')
        self.assertEqual((report['effort'],report['model']),('ultra',preview['model']))
        self.assertEqual(observed,{k:('ultra','ultra',preview['model']) for k in ('task1','task2')})
        self.assertEqual(self.call('plan',str(plan))['effort'],'high')
        self.assertNotIn('effort',p.read(next(p.HOME.glob('*/profile.json'))))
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
        self.result["budget"]["calls"]=17
        tasks=self.dispatch()
        self.assertTrue(tasks[0]['short'])
        self.assertEqual(tasks[1]['state'],'held')
    def test_limit(self):
        self.plan['parallel']=32
        self.assertEqual(p.validate(self.plan,1),1)
        self.plan['tasks'][1]['files']=['Validation.py']
        with self.assertRaisesRegex(ValueError,'FILE_OVERLAP'):p.validate(self.plan,2)
    def test_incomplete_tool(self):
        self.result['budget']['pendingTools']=1
        t=self.dispatch()
        self.assertEqual(t[0]['error'],'TOOL_RESULT_PENDING')
        self.assertEqual(t[1]['state'],'held')
        report=self.call('handoff')
        self.assertTrue(report['evidence'][0]['patch'])
        with self.assertRaisesRegex(ValueError,'UNSETTLED'):
            self.call('--receipt',report['receipt'],'apply')
    def test_live_timeout_survives_an_otherwise_clean_final_read(self):
        from budget import Meter
        from worker import final_budget
        from unittest.mock import patch
        home=self.repo.parent/'meter'
        trace=home/'sessions/only.jsonl'
        trace.parent.mkdir(parents=True)
        trace.write_text('{"type":"token_usage_record","payload":{"usage":{"input_tokens":9424}}}\n'*3)
        with patch('budget.time.monotonic',return_value=0) as clock:
            m=Meter(home,effort='ultra')
            self.assertEqual(m.poll(),'normal')
            clock.return_value=216
            self.assertEqual(m.poll(),'normal')
            clock.return_value=360
            stopped=m.poll()
            reason=m.timeout
            self.assertEqual((stopped,reason),('invalid','PROGRESS_TIMEOUT'))
            self.assertEqual(m.poll(final=True),'normal')
            budget=m.receipt(final_budget(m,stopped))
            self.assertEqual((budget['stage'],budget['usageHealthy'],budget['calls']),('invalid',False,3))
        self.result.update(error=reason,budget=budget,calls=3,peak=9424,body='',patch='')
        task=self.dispatch('--effort','ultra')[0]
        self.assertEqual((task['state'],task['error'],task['handoffExists']),('blocked',reason,False))
        self.assertEqual(task['budget'],budget)
        self.assertFalse(self.call('status')['pendingReview'])
    def test_no_meter(self):
        self.result.pop('budget')
        self.assertEqual(self.dispatch()[0]['error'],'TELEMETRY_UNAVAILABLE')
    def test_chain(self):
        self.plan['tasks'].pop()
        self.dispatch()
        review=self.call('handoff')
        key=review['batch']
        self.commit()
        new=self.call('--batch',key,'run',str(self.repo.parent/'plan.json'))
        self.assertEqual(new['parent']['batch'],key)
        self.assertTrue(new['parent']['baseChanged'])
        self.assertNotEqual(new['batch'],key)
    def test_stale_handoff(self):
        self.plan['tasks'].pop()
        self.dispatch()
        key=self.call('handoff')['batch']
        f=next(p.HOME.glob('*/'+key+'/task1.md'))
        f.write_text('modified')
        with self.assertRaisesRegex(ValueError,'HANDOFF_CHANGED'):
            self.call('--batch',key,'run',str(self.repo.parent/'plan.json'))
    def test_recover_does_not_relaunch(self):
        self.dispatch()
        file=next(p.HOME.glob('*/run-*/status.json'))
        report=p.read(file)
        report.pop('pendingReview')
        report['tasks'][0]['state']='running'
        report['tasks'][1]['state']='queued'
        p.write(file,report)
        with self.assertRaisesRegex(ValueError,'BATCH_IN_PROGRESS'):self.call('handoff')
        with p.lockfile(p.HOME/'active.lock'):
            with self.assertRaisesRegex(ValueError,'BUSY'):self.call('recover')
        self.worker.reset_mock()
        result=self.call('recover')
        self.assertEqual([t['state'] for t in result['tasks']],['blocked','held'])
        self.assertFalse(result['pendingReview'])
        self.assertTrue(self.call('handoff')['receipt'])
        self.worker.assert_not_called()
    def test_preserve_patch_after_base_change(self):
        self.plan['tasks'].pop()
        def change(*args):
            self.commit()
            return self.result
        self.worker.side_effect=change
        task=self.dispatch()[0]
        self.assertEqual(task['error'],'BASE_CHANGED')
        self.assertTrue(self.call('handoff')['evidence'][0]['patch'])
    def test_patch_tamper(self):
        self.plan['tasks'].pop()
        self.dispatch()
        key=self.call('handoff')['batch']
        next(p.HOME.glob('*/'+key+'/task1.patch')).write_bytes(b'changed')
        with self.assertRaisesRegex(ValueError,'PATCH_CHANGED'):
            self.call('--batch',key,'run',str(self.repo.parent/'plan.json'))
    def test_32_parallel_receipts(self):
        import threading,io,tarfile,json
        gate=threading.Barrier(32,timeout=25)
        self.call('limit','32')
        self.plan={'parallel':32,'tasks':[dict(task='实现独立模块并分别验证边界输入',
            files=[f'part{i}.py'],acceptance='执行模块单元测试并记录边界输入结果') for i in range(32)]}
        def independent(data,cfg,smoke,progress):
            stream=io.BytesIO()
            data(stream)
            stream.seek(0)
            with tarfile.open(fileobj=stream) as obj:
                item=json.load(obj.extractfile('task.json'))
            name=item['files'][0]
            progress(self.result['budget'])
            gate.wait()
            delta=f'diff --git a/{name} b/{name}\nnew file mode 100644\n--- /dev/null\n+++ b/{name}\n@@ -0,0 +1 @@\n+pass\n'
            return dict(self.result,body=name,patch=base64.b64encode(delta.encode()).decode())
        self.worker.side_effect=independent
        tasks=self.dispatch()
        self.assertEqual([x['state'] for x in tasks],['review']*32)
        self.assertEqual(len(set(x['note'] for x in tasks)),32)
        batch=next(p.HOME.glob('*/run-*'))
        self.assertEqual(len(list(batch.glob('*.checkpoint.json'))),32)
        for i,t in enumerate(tasks,1):
            cp=p.read(batch/f'task{i}.checkpoint.json')
            self.assertEqual((cp['slot'],cp['changed'],cp['patch']),(i,t['files'],t['patch']))
        self.assertEqual(self.call('handoff')['handoffs'],[t['files'][0] for t in tasks])
        self.assertFalse(p.git(self.repo,'status','--porcelain'))
    def staged(self):
        self.plan["tasks"][1]["files"]=["validation.py"]
        self.result["budget"].update(stage="handoff",calls=68)
        self.result["calls"]=68
        self.assertEqual(len(self.dispatch()),1)
        preview=self.call("plan",str(self.repo.parent/"plan.json"))
        self.assertEqual(preview["waves"],[[1],[2]])
        info=self.call("handoff")
        self.assertEqual(info["remaining"],1)
        self.assertEqual(info["dependencies"],[dict(item=2,after=[1])])
        self.call("--receipt",info["receipt"],"apply")
        return ["--batch",info["batch"],"--receipt",info["receipt"],"next"]
    def test_waves(self):
        args=self.staged()
        with self.assertRaisesRegex(ValueError,"DIRTY_REPO"):self.call(*args)
        self.commit()
        with self.assertRaisesRegex(ValueError,"READ_HANDOFF"):self.call(*args[:3],"wrong","next")
        f=self.repo/"validation.py"
        committed=f.read_bytes()
        f.write_bytes(committed.replace(b"b",b"c"))
        diff=p.git(self.repo,"diff","--binary")
        f.write_bytes(committed)
        p.git(self.repo,"update-index","--refresh")
        self.result["patch"]=base64.b64encode(diff).decode()
        report=self.call(*args)
        self.assertTrue(report["pendingReview"])
        self.assertEqual(report["remaining"],0)
        self.assertEqual(report["base"],p.head(self.repo))
        self.assertEqual(report["parent"]["batch"],args[1])
        self.assertEqual(report["tasks"][0]["task"],self.plan["tasks"][1]["task"])
        with self.assertRaisesRegex(ValueError,"NO_PENDING_QUEUE"):self.call(*args)
        self.assertEqual(self.worker.call_count,2)
    def test_queue_tamper(self):
        args=self.staged()
        self.commit()
        next(p.HOME.glob("*/run-*/remaining.json")).write_bytes(b"{}")
        with self.assertRaisesRegex(ValueError,"PLAN_CHANGED"):self.call(*args)
        self.assertEqual(self.worker.call_count,1)
    def test_changed_commit(self):
        args=self.staged()
        (self.repo/"validation.py").write_bytes(b"other\n")
        p.git(self.repo,"add",".")
        self.commit()
        with self.assertRaisesRegex(ValueError,"BASE_CHANGED"):self.call(*args)
        self.assertEqual(self.worker.call_count,1)
    def test_32_conflicts(self):
        tasks=[dict(task="implement part "+str(i),files=["shared.py" if i<3 else f"{i}.py"],
                    acceptance="run tests on all parts") for i in range(32)]
        layout=p.schedule(dict(tasks=tasks),32)
        self.assertEqual(layout["waves"],[[1,*range(4,33)],[2],[3]])
        self.assertEqual(layout["parallel"],30)
        for files in [["shared.py/path"],["SHARED.py"],["shared.py","shared.py"]]:
            with self.assertRaisesRegex(ValueError,"FILE_OVERLAP"):
                p.schedule(dict(tasks=[tasks[0],dict(tasks[1],files=files)]),32)
        with self.assertRaisesRegex(ValueError,"TASK_DUPLICATE"):p.schedule(dict(tasks=[tasks[0]]*2),32)
    def test_transport(self):
        import worker
        for text,code in [(b"status code 524","HTTP_524"),(b"status 429","RATE_LIMIT"),
                (b"status 403","AUTH_DENIED"),(b"decoding response body","STREAM_DECODE"),
                (b"error sending request","STREAM_SEND"),(b"stream disconnected before completion","STREAM_DISCONNECTED")]:
            self.assertEqual(worker.failure(b"ERROR: "+text),code)
        self.assertIsNone(worker.failure(b"tool returned 429"))
        now=int(p.time.time())
        for n in [1,1,2]:p.record_stream("batch"+str(n),"task1","STREAM_SEND",now)
        self.assertFalse(p.stream_state()["paused"])
        self.result.update(error="STREAM_DECODE")
        jobs=self.dispatch()
        self.assertEqual(jobs[0]["state"],"blocked")
        self.assertTrue(jobs[0]["patch"])
        self.assertEqual(jobs[1]["state"],"held")
        self.assertTrue(self.call("status")["transportHold"])
        review=self.call("handoff")
        with self.assertRaisesRegex(ValueError,"TRANSPORT_HOLD"):
            self.call("--batch",review["batch"],"run",str(self.repo.parent/"plan.json"))
        self.assertFalse(self.call("resume-transport","confirmed")["dispatched"])
        self.assertEqual(self.worker.call_count,1)
    def test_no_fallback(self):
        self.call('init','docker')
        p.doctor.side_effect=ValueError('IMAGE_CHANGED')
        with self.assertRaisesRegex(ValueError,'IMAGE_CHANGED'):self.dispatch()
        self.worker.assert_not_called()
if __name__=='__main__':unittest.main()
