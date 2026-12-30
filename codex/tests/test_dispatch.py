import unittest, tempfile, sys, base64, tomllib, os, json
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
    def test_effort_rejected_for_other_actions_and_invalid_templates(self):
        for action in ('status','apply','doctor','verify','smoke'):
            with self.assertRaisesRegex(ValueError,'EFFORT_ACTION'):self.call('--effort','ultra',action)
        for provider in ('free','ws'):
            with self.assertRaisesRegex(ValueError,'INVALID_EFFORT'):p.worker_config(provider,'unknown')
            self.assertEqual(tomllib.loads(p.worker_config(provider).decode())['model_reasoning_effort'],'high')
            self.assertEqual(tomllib.loads(p.worker_config(provider,'ultra').decode())['model_reasoning_effort'],'ultra')
        self.worker.assert_not_called()
    def test_apply(self):
        self.plan['tasks'].pop()
        self.assertEqual(self.dispatch()[0]['state'],'review')
        with self.assertRaisesRegex(ValueError,'READ_HANDOFF'):self.call('apply')
        self.call('--receipt',self.call('handoff')['receipt'],'apply')
        self.assertEqual(p.git(self.repo,'show',':validation.py'),b'b\n')
    def review_candidate(self):
        self.plan['tasks'].pop()
        self.call('init','docker')
        self.dispatch()
        return self.call('handoff')
    def test_candidate_suites_are_opt_in_and_bind_to_review(self):
        with self.assertRaisesRegex(ValueError,'INVALID_RUNNER'):self.call('verify','npm test')
        with self.assertRaisesRegex(ValueError,'VERIFY_ACTION'):self.call('--verify','node-test','run','plan.json')
        with self.assertRaisesRegex(ValueError,'WEB_ACCOUNT_ACTION'):self.call('--web-account','verify','node-test')
        with self.assertRaisesRegex(ValueError,'UNEXPECTED_ARGUMENT'):self.call('apply','node-test')
        self.plan['tasks'].pop()
        self.dispatch()
        with self.assertRaisesRegex(ValueError,'READ_HANDOFF'):self.call('verify','node-test')
        review=self.call('handoff')
        with self.assertRaisesRegex(ValueError,'VERIFY_REQUIRES_DOCKER'):
            self.call('--receipt',review['receipt'],'verify','node-test')
        self.assertFalse(p.git(self.repo,'status','--porcelain'))
    def test_failed_check_does_not_stage_or_rewrite_evidence(self):
        review=self.review_candidate()
        args=['--receipt',review['receipt']]
        checked=dict(ok=True,passed=3,failed=0,skipped=0,exit=0,cgroupLimits=dict(memory=True,cpu=True,pids=True))
        with patch.object(p,'local_engine'),patch.object(p.acceptance,'run',return_value=checked) as runner:
            result=self.call(*args,'verify','node-test')
            self.assertFalse(result['applied'])
            self.assertEqual(self.call('status')['projectTests'],result['projectTests'])
            again=self.call('handoff')
            self.assertEqual(again.pop('projectTests'),result['projectTests'])
            self.assertEqual(review,again)
            self.assertEqual(runner.call_count,1)
            self.assertFalse(p.git(self.repo,'status','--porcelain'))
            runner.return_value=dict(checked,ok=False,failed=1,exit=1)
            failure=self.call(*args,'--verify','node-test','apply')
            self.assertFalse(failure['applied'])
            self.assertEqual(self.call('status')['projectTests']['failed'],1)
            self.assertFalse(p.git(self.repo,'status','--porcelain'))
            runner.return_value=checked
            applied=self.call(*args,'--verify','python-unittest','apply')
            self.assertTrue(applied['applied'])
            self.assertEqual(applied['projectTests']['tree'],p.git(self.repo,'write-tree').decode().strip())
            self.assertEqual(self.call('handoff')['receipt'],review['receipt'])
            self.assertEqual(runner.call_count,3)
            self.assertEqual(self.worker.call_count,1)
    def test_stale_or_interrupted_checks_do_not_report_a_pass(self):
        review=self.review_candidate()
        args=['--receipt',review['receipt'],'verify','node-test']
        checked=dict(ok=True,passed=1,failed=0,skipped=0,exit=0,cgroupLimits=dict(memory=False,cpu=False,pids=False))
        with patch.object(p,'local_engine'),patch.object(p.acceptance,'run',return_value=checked) as runner:
            self.call(*args)
            batch=next(p.HOME.glob('*/run-*'))
            for name in ('task1.patch','task1.md','read.json','project-tests.json'):
                path=batch/name
                original=path.read_bytes()
                path.write_bytes(b'changed')
                self.assertNotIn('projectTests',self.call('status'))
                path.write_bytes(original)
                self.assertTrue(self.call('status')['projectTests']['ok'])
            runner.side_effect=ValueError('TEST_CONTAINER_FAILED')
            with self.assertRaisesRegex(ValueError,'TEST_CONTAINER_FAILED'):self.call(*args)
            self.assertNotIn('projectTests',self.call('status'))
            self.assertEqual(self.call('handoff'),review)
            self.assertFalse(p.git(self.repo,'status','--porcelain'))
    def test_verification_rejects_changed_image_or_patch(self):
        review=self.review_candidate()
        args=['--receipt',review['receipt'],'verify','python-unittest']
        self.call('--image','sha256:'+'0'*64,'init','docker')
        with patch.object(p.acceptance,'run') as runner:
            with self.assertRaisesRegex(ValueError,'IMAGE_CHANGED'):self.call(*args)
            next(p.HOME.glob('*/run-*/task1.patch')).write_bytes(b'changed')
            with self.assertRaisesRegex(ValueError,'PATCH_CHANGED'):self.call(*args)
            runner.assert_not_called()
    def test_bad_runner_reports_and_nonregular_git_entries(self):
        for invalid in [None,[],dict(exit=0,passed=1,failed=1,skipped=0),dict(exit=0,passed=True,failed=0,skipped=0),
                        dict(exit=0,passed=0,failed=0,skipped=0),dict(exit=None,reason='raw message')]:
            with self.assertRaisesRegex(ValueError,'INVALID_RESULT'):p.acceptance.outcome(invalid)
        self.assertFalse(p.acceptance.outcome(dict(exit=0,passed=1,failed=0,skipped=1))['ok'])
        for mode in [b'120000',b'160000']:
            with self.assertRaisesRegex(ValueError,'TREE_SCOPE'):
                p.acceptance.manifest(mode+b' blob '+b'0'*40+b' 4\tx\x00','sha1')
        with self.assertRaisesRegex(ValueError,'TREE_LIMIT'):
            p.acceptance.manifest(b'100644 blob '+b'0'*64+b' 67108865\tx\x00','sha256')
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
    def test_quota_hold_respects_longest_delay_and_manual_confirmation(self):
        self.result.update(error='RATE_LIMIT',retryAfter=120,patch='')
        self.dispatch()
        until=self.call('doctor')['quotaUntil']
        self.assertGreater(until,0)
        with patch.object(p.time,'time',return_value=until-1):
            p.hold_quota(None)
            with self.assertRaisesRegex(ValueError,'RATE_LIMIT_PAUSED'):
                self.call('resume-quota','confirmed')
        with patch.object(p.time,'time',return_value=until):
            with self.assertRaisesRegex(ValueError,'CONFIRM_QUOTA_FIRST'):
                self.call('resume-quota')
            self.assertFalse(self.call('resume-quota','confirmed')['paused'])
        self.assertFalse((p.HOME/'rate-limit.json').exists())
    def test_short(self):
        self.result.update(calls=17,sessionRecorded=True,sealedAt=123)
        self.result["budget"]["calls"]=17
        # The stop decision must already be visible when a second slot can see the short result.
        import threading
        event=threading.Event()
        observed=[]
        write=p.write
        def observe(path,doc):
            write(path,doc)
            if path.name=='status.json' and (doc['tasks'][0].get('short') or doc['tasks'][0].get('sessionRecorded')):
                observed.append(event.is_set())
        with patch.object(p,'threading',wraps=threading) as threads,patch.object(p,'write',observe):
            threads.Event.return_value=event
            tasks=self.dispatch()
        self.assertTrue(observed and all(observed))
        self.assertTrue(tasks[0]['short'])
        self.assertEqual(tasks[1]['state'],'held')
    def test_three_waves_keep_original_ids_and_origin_batch(self):
        self.plan['tasks']=[dict(task='implement validation phase '+str(i),files=['validation.py'],acceptance='run all validation tests') for i in range(3)]
        report=None
        origin=None
        for i,target in enumerate([b'b\n',b'c\n',b'd\n']):
            f=self.repo/'validation.py'
            before=f.read_bytes()
            f.write_bytes(target)
            self.result['patch']=base64.b64encode(p.git(self.repo,'diff','--binary')).decode()
            f.write_bytes(before)
            p.git(self.repo,'update-index','--refresh')
            if report is None:
                self.dispatch()
                report=self.call('status')
                origin=report['batch']
            else:
                report=self.call('--batch',report['batch'],'--receipt',receipt,'next')
            self.assertEqual(report['currentItems'],[i+1])
            self.assertEqual(report['originBatch'],origin)
            self.assertEqual(report['remaining'],2-i)
            if i<2:
                queued=next(p.HOME.glob('*/'+report['batch']+'/remaining.json'))
                self.assertEqual(p.read(queued)['itemIds'],list(range(i+2,4)))
            handoff=self.call('--batch',report['batch'],'handoff')
            self.assertEqual(handoff['currentItems'],[i+1])
            receipt=handoff['receipt']
            self.call('--batch',report['batch'],'--receipt',receipt,'apply')
            self.commit()
        self.assertEqual(self.worker.call_count,3)

    def test_invalid_stable_item_ids_are_rejected(self):
        for ids in ([1,1],[0,2],[True,2],[1,33],[1]):
            with self.assertRaisesRegex(ValueError,'INVALID_ITEM_IDS'):
                p.schedule(dict(self.plan,itemIds=ids),2)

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
    def staged(self,*options):
        self.plan["tasks"][1]["files"]=["validation.py"]
        self.result["budget"].update(stage="handoff",calls=68)
        self.result["calls"]=68
        self.assertEqual(len(self.dispatch(*options)),1)
        preview=self.call("plan",str(self.repo.parent/"plan.json"))
        self.assertEqual(preview["waves"],[[1],[2]])
        info=self.call("handoff")
        self.assertEqual(info["remaining"],1)
        self.assertEqual(info["dependencies"],[dict(item=2,after=[1])])
        self.call("--receipt",info["receipt"],"apply")
        return ["--batch",info["batch"],"--receipt",info["receipt"],"next"]
    def test_waves(self):
        args=self.staged('--effort','ultra')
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
        self.assertEqual(report['effort'],'ultra')
        self.assertTrue(report["pendingReview"])
        self.assertEqual(report["remaining"],0)
        self.assertEqual(report["currentItems"],[2])
        self.assertEqual(report["originBatch"],args[1])
        self.assertEqual(report["parent"]["originBatch"],args[1])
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
    def test_sensitive_patch_is_rejected_without_staging_or_returning_content(self):
        original=p.git(self.repo,'write-tree')
        sample=b'api_key = "'+b'x'*20+b'"'
        f=self.repo/'validation.py'
        f.write_bytes(sample+b'\n')
        diff=p.git(self.repo,'diff','--binary')
        f.write_bytes(b'a\n')
        self.result['patch']=base64.b64encode(diff).decode()
        self.plan['tasks'].pop()
        task=self.dispatch()[0]
        self.assertEqual((task['state'],task['error']),('blocked','SENSITIVE_PATCH'))
        self.assertIn('credential_assignment',[r['rule'] for r in task['patchFindings']])
        self.assertNotIn(sample.decode(),p.json.dumps(task))
        self.assertEqual(p.git(self.repo,'write-tree'),original)
        self.assertFalse(list(p.HOME.glob('*/run-*/task1.patch')))

    def test_sensitive_handoff_is_removed_and_still_blocks_a_safe_patch(self):
        self.result['body']='api_key = "'+'x'*20+'"'
        self.plan['tasks'].pop()
        task=self.dispatch()[0]
        self.assertEqual(task['error'],'SENSITIVE_HANDOFF')
        self.assertEqual(task['state'],'blocked')
        self.assertFalse(task['handoffExists'])
        self.assertEqual(task['handoffFindings'],[dict(rule='credential_assignment',line=1)])
        self.assertEqual(next(p.HOME.glob('*/run-*/task1.md')).read_text(),'')

    def test_snapshot_preserves_git_bytes_with_windows_autocrlf(self):
        import tarfile
        p.git(self.repo,'config','core.autocrlf','true')
        tree=p.head(self.repo)
        archive=self.repo.parent/'verify.tar'
        p.snapshot(self.repo,tree,archive)
        with tarfile.open(archive) as files:
            self.assertEqual(files.extractfile('validation.py').read(),
                             p.git(self.repo,'show',tree+':validation.py'))
        self.assertEqual(p.git(self.repo,'config','core.autocrlf').strip(),b'true')
    def test_source_scan_rejects_sensitive_snapshot_and_accepts_redacted_one(self):
        f=self.repo/'validation.py'
        f.write_bytes(b'api_key = "'+b'x'*20+b'"\n')
        p.git(self.repo,'add','validation.py')
        self.commit()
        with self.assertRaisesRegex(ValueError,'SENSITIVE_SOURCE'):p.snapshot(self.repo,p.head(self.repo))
        f.write_bytes(b'api_key = "REDACTED"\n')
        p.git(self.repo,'add','validation.py')
        self.commit()
        self.assertTrue(p.snapshot(self.repo,p.head(self.repo)))

    def test_distinct_empty_size_and_sensitive_patch_errors(self):
        for data,expected in ((b'','EMPTY_PATCH'),(b'0'*4194305,'PATCH_TOO_LARGE'),
                              (b'Bearer '+b'x'*20,'SENSITIVE_PATCH')):
            with self.subTest(expected=expected):
                with self.assertRaisesRegex(ValueError,expected):p.audit(self.repo,data,['validation.py'])

    def test_upstream_failure_survives_a_later_patch_rejection(self):
        failure=dict(code='UPSTREAM_CREDENTIAL_REJECTED',status=400,source='task_complete',retryable=False)
        self.result.update(error=failure['code'],providerFailure=failure,patch=base64.b64encode(b'invalid patch').decode())
        self.plan['tasks'].pop()
        task=self.dispatch()[0]
        self.assertEqual(task['providerFailure'],failure)
        self.assertEqual(task['workerError'],failure['code'])
        self.assertEqual(task['state'],'blocked')
        evidence=self.call('handoff')['evidence'][0]
        self.assertEqual(evidence['providerFailure'],failure)

    def test_invalid_provider_metadata_is_rejected(self):
        self.result['providerFailure']=dict(code='UPSTREAM_CREDENTIAL_REJECTED',message='private')
        self.plan['tasks'].pop()
        task=self.dispatch()[0]
        self.assertEqual(task['error'],'BAD_PROVIDER_FAILURE')
        self.assertNotIn('providerFailure',task)

    def test_valid_provider_rejection_alone_blocks_an_otherwise_safe_result(self):
        failure=dict(code='UPSTREAM_CREDENTIAL_REJECTED',status=400,source='task_complete',retryable=False)
        self.result['providerFailure']=failure
        self.plan['tasks'].pop()
        task=self.dispatch()[0]
        self.assertEqual((task['state'],task['error']),('blocked',failure['code']))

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

    @unittest.skipUnless(sys.platform=='linux','Linux Web account')
    def test_web_capacity_and_pause(self):
        import threading,io,tarfile,json,time
        self.call('init','docker')
        account='p'+'3'*32
        web=p.HOME/'web'
        web.mkdir()
        p.write(web/'limits.json',dict(account=account,accounts=[dict(id=account,provider='ws',limit=8,confirmed=8)]))
        command=p.command
        def fake_lookup(args,*a,**kw):
            if args[0]=='/usr/bin/keyctl':
                self.assertEqual(args[1],'search')
                return b'7319'
            return command(args,*a,**kw)
        self.enterContext(patch.object(p,'command',fake_lookup))
        self.plan={'parallel':16,'tasks':[dict(task='实现独立模块并分别验证边界输入',files=[f'part{i}.py'],
            acceptance='执行模块单元测试并记录边界输入结果') for i in range(8)]}
        plan=self.repo.parent/'plan.json'
        p.write(plan,self.plan)
        preview=self.call('--web-account','plan',str(plan))
        self.assertEqual([preview[k] for k in ('requestedParallel','accountLimit','repoLimit','parallel')],[16,8,2,2])
        self.call('limit','12')
        until=time.time_ns()//1000000+60000
        marker=web/f'hold-{account}-{until}'
        marker.write_text('pirten:operator:no-new-sessions:v1')
        self.assertEqual(self.call('--web-account','plan',str(plan))['operatorUntil'],until)
        self.assertEqual(self.call('plan',str(plan))['operatorUntil'],0)
        with self.assertRaisesRegex(ValueError,'OPERATOR_PAUSED'):self.dispatch('--web-account')
        self.worker.assert_not_called()
        marker.unlink()
        gate=threading.Barrier(8,timeout=15)
        def independent(package,cfg,smoke,progress):
            stream=io.BytesIO()
            package(stream)
            stream.seek(0)
            with tarfile.open(fileobj=stream) as obj:name=json.load(obj.extractfile('task.json'))['files'][0]
            progress(self.result['budget'])
            gate.wait()
            delta=f'diff --git a/{name} b/{name}\nnew file mode 100644\n--- /dev/null\n+++ b/{name}\n@@ -0,0 +1 @@\n+pass\n'
            return dict(self.result,body=name,patch=base64.b64encode(delta.encode()).decode())
        self.worker.side_effect=independent
        tasks=self.dispatch('--web-account','--effort','ultra')
        self.assertEqual([t['state'] for t in tasks],['review']*8)
        status=self.call('status')
        self.assertEqual([status[k] for k in ('requestedParallel','accountLimit','repoLimit','parallel','peakRunning')],[16,8,12,8,8])
        self.assertEqual(status['webAccount'],account)
        self.assertNotIn('webSerial',status)
        self.assertNotIn('webPid',status)
        self.assertNotIn('accountLimit',p.read(next(p.HOME.glob('*/profile.json'))))
        self.assertEqual(self.call('handoff')['handoffs'],[t['files'][0] for t in tasks])
    def test_web_opt_in(self):
        with self.assertRaisesRegex(ValueError,'WEB_ACCOUNT_ACTION'):self.call('--web-account','smoke')
        with self.assertRaisesRegex(ValueError,'ACCOUNT_REQUIRES_DOCKER'):self.call('--web-account','doctor')
        profile=Path(self.call('init','docker')['profile'])
        data=p.read(profile)
        for name in ('webAccount','webSerial','webProvider','effort'):
            p.write(profile,{**data,name:'invalid'})
            with self.assertRaisesRegex(ValueError,'BAD_PROFILE'):self.call('doctor')
        self.worker.assert_not_called()

class WebAccount(unittest.TestCase):
    def setUp(self):
        tmp=self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.object(p,'HOME',Path(tmp)))
        self.path=p.HOME/'web'/'limits.json'
        self.path.parent.mkdir()
        self.account='p'+'1'*32
        self.cmd=self.enterContext(patch.object(p,'command',return_value=b'123\n'))
        self.cfg={'mode':'docker','limit':2}
        self.enterContext(patch.object(os,'environ',dict(os.environ,PIRTEN_API_KEY='placeholder',PIRTEN_ACTOR='placeholder')))
    def select(self,provider,limit=1):
        p.write(self.path,dict(account=self.account,accounts=[dict(id=self.account,provider=provider,limit=limit,confirmed=limit)]))
        return p.web_profile(self.cfg)
    @unittest.skipUnless(sys.platform=='linux','Linux user keyring')
    def test_selection_and_expiry(self):
        with self.assertRaisesRegex(ValueError,'WEB_ACCOUNT_NOT_SELECTED'):p.web_profile(self.cfg)
        with self.assertRaisesRegex(ValueError,'WEB_ACCOUNT_INVALID'):self.select('other')
        with self.assertRaisesRegex(ValueError,'WEB_ACCOUNT_INVALID'):self.select('free',3)
        self.cmd.assert_not_called()
        self.assertEqual(self.select('ws')['limit'],1)
        self.cmd.assert_called_once_with(['/usr/bin/keyctl','search','@u','user','pirten-codex:'+self.account],timeout=3)
        self.assertEqual(self.select('free',8)['limit'],2)
        self.assertEqual(self.cfg,{'mode':'docker','limit':2})
        self.cmd.side_effect=ValueError('not found')
        with self.assertRaisesRegex(ValueError,'WEB_ACCOUNT_EXPIRED'):self.select('ws')
        with self.assertRaisesRegex(ValueError,'WEB_ACCOUNT_EXPIRED'):p.environment(False,'123','ws')
    @unittest.skipUnless(sys.platform=='linux','Linux permanent credential store')
    def test_permanent_account_loads_at_worker_start_without_kernel_keyring(self):
        self.select('ws')
        doc=p.read(self.path)
        doc['accounts'][0].update(storage='permanent',expiresAt=0)
        p.write(self.path,doc)
        vault=self.path.parent/(self.account+'.vault')
        vault.write_bytes(b'fixture ciphertext')
        self.cmd.reset_mock()
        cfg=p.web_profile(self.cfg)
        self.cmd.assert_not_called()
        self.assertNotIn('webSerial',cfg)
        record=dict(account=self.account,provider='ws',key='fixture_key_12',actor='fixture actor')
        self.cmd.return_value=json.dumps(record).encode()
        env=p.environment(False,None,'ws',self.account)
        self.assertEqual(env['PIRTEN_API_KEY'],'fixture_key_12')
        self.assertEqual(env['PIRTEN_ACTOR'],'fixture actor')
        self.assertEqual(self.cmd.call_args.args[0][0],'node')
        self.assertFalse(any('fixture_key_12' in str(x) for x in self.cmd.call_args.args[0]))
        self.cmd.side_effect=ValueError('not found')
        with self.assertRaisesRegex(ValueError,'WEB_ACCOUNT_EXPIRED'):
            p.environment(False,None,'ws',self.account)

    def test_temporary_expiry_is_checked_before_loading_credentials(self):
        doc=dict(account=self.account,accounts=[dict(id=self.account,provider='ws',limit=1,
                 confirmed=1,storage='temporary',expiresAt=1)])
        p.write(self.path,doc)
        if sys.platform=='win32':
            self.enterContext(patch('web_vault.present',side_effect=AssertionError('unexpected vault check')))
            self.enterContext(patch('web_vault.load',side_effect=AssertionError('unexpected vault read')))
        with self.assertRaisesRegex(ValueError,'WEB_ACCOUNT_EXPIRED'):p.web_profile(self.cfg)
        with self.assertRaisesRegex(ValueError,'WEB_ACCOUNT_EXPIRED'):
            p.environment(False,None,'ws',self.account)
        self.cmd.assert_not_called()
        doc['accounts'][0].update(storage='permanent',expiresAt=1)
        p.write(self.path,doc)
        with self.assertRaisesRegex(ValueError,'WEB_ACCOUNT_INVALID'):p.web_profile(self.cfg)

    def test_windows_account_dispatch_is_explicit_and_never_falls_back(self):
        import web_vault
        with patch.object(sys,'platform','win32'), patch.object(web_vault,'present',return_value=True) as present, \
             patch.object(web_vault,'load',return_value=('fake_test_account','actor test')) as load:
            cfg=self.select('ws',8)
            present.assert_called_once_with(p.HOME/'web',self.account)
            load.assert_not_called()
            self.assertNotIn('webSerial',cfg)
            self.assertEqual((cfg['accountLimit'],cfg['limit']),(8,2))
            p.environment(True,None,'ws',self.account)
            load.assert_not_called()
            env=p.environment(False,None,'ws',self.account)
            self.assertEqual((env['PIRTEN_API_KEY'],env['PIRTEN_ACTOR']),('fake_test_account','actor test'))
            load.assert_called_once_with(p.HOME/'web',self.account,'ws')
            load.side_effect=ValueError()
            with self.assertRaisesRegex(ValueError,'WEB_ACCOUNT_EXPIRED'):p.environment(False,None,'ws',self.account)
            present.return_value=False
            with self.assertRaisesRegex(ValueError,'WEB_ACCOUNT_EXPIRED'):self.select('ws',8)
            self.cmd.assert_not_called()
    @unittest.skipUnless(sys.platform=='linux','Linux user keyring')
    def test_web_admission_rechecks_settings_before_publishing(self):
        cfg=self.select('ws',8)
        lock=self.path.with_name('limits.lock')
        with p.web_admission(cfg):
            self.assertTrue(lock.exists())
            with self.assertRaisesRegex(ValueError,'WEB_ACCOUNT_BUSY'):
                with p.web_admission(cfg):self.fail('second admission')
            self.assertTrue(lock.exists())
        self.assertFalse(lock.exists())
        for provider,limit in [('ws',4),('free',8)]:
            self.select(provider,limit)
            with self.assertRaisesRegex(ValueError,'WEB_ACCOUNT_CHANGED'):
                with p.web_admission(cfg):self.fail('stale account configuration')
        self.account='p'+'9'*32
        self.select('ws',8)
        with self.assertRaisesRegex(ValueError,'WEB_ACCOUNT_CHANGED'):
            with p.web_admission(cfg):self.fail('stale account')
        self.assertFalse(lock.exists())
    @unittest.skipUnless(sys.platform=='linux','Linux user keyring')
    def test_isolated_worker_providers(self):
        for provider,url in [('free','https://free.pirten.com/v1'),('ws','https://api.pirten.com')]:
            cfg=tomllib.loads(p.worker_config(provider).decode())
            service=cfg['model_providers']['pirten']
            self.assertEqual(service['base_url'],url)
            self.assertEqual(service['supports_websockets'],provider=='ws')
            self.assertEqual(service.get('env_http_headers',{}),{'x-openai-actor-authorization':'PIRTEN_ACTOR'} if provider=='ws' else {})
            self.assertTrue({'PIRTEN_API_KEY','PIRTEN_ACTOR'}.issubset(cfg['shell_environment_policy']['exclude']))
        for provider,raw in [('free',b'offline_fake_key'),('ws',b'offline_fake_key\nactor fixture')]:
            self.cmd.reset_mock()
            self.cmd.return_value=raw
            env=p.environment(False,'123',provider)
            self.cmd.assert_called_once_with(['/usr/bin/keyctl','pipe','123'],timeout=3)
            self.assertEqual(env['PIRTEN_API_KEY'],'offline_fake_key')
            self.assertEqual(env.get('PIRTEN_ACTOR'),'actor fixture' if provider=='ws' else None)
            without=p.environment(True,'123',provider)
            self.assertEqual(self.cmd.call_count,1)
            self.assertFalse({'PIRTEN_API_KEY','PIRTEN_ACTOR'}.intersection(without))
            with self.assertRaisesRegex(ValueError,'WEB_ACCOUNT_INVALID'):
                p.environment(False,'123','ws' if provider=='free' else 'free')

if __name__=='__main__':unittest.main()
