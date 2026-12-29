"""Fast local tests of workspace packaging. No Docker or provider requests."""
import importlib.util
import io
import json
import os
from pathlib import Path
import tarfile
import tempfile
import unittest

spec=importlib.util.spec_from_file_location('exporter',Path(__file__).with_name('workspace_export.py'))
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)


def tar(entries):
    out=io.BytesIO()
    with tarfile.open(fileobj=out,mode='w') as stream:
        for name,body in entries:
            item=tarfile.TarInfo(name)
            if body is None:
                item.type=tarfile.SYMTYPE;item.linkname='/outside'
                stream.addfile(item)
            else:
                item.size=len(body);stream.addfile(item,io.BytesIO(body))
    out.seek(0)
    return out


class Export(unittest.TestCase):
    def setUp(self):
        self.root=Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.output=self.root/'export.tar.gz'

    def test_source_git_and_handoff_are_preserved_without_private_configuration(self):
        data=[('repo/source.py',b'print(1)'),('repo/HANDOFF-task9.md',b'local handoff'),
              ('repo/.git/HEAD',b'ref: refs/heads/main'),('repo/.git/objects/aa/object',b'object'),
              ('repo/.git/config',b'private config'),('repo/.git/hooks/pre-commit',b'hook'),
              ('repo/.env',b'private config'),('repo/auth.json',b'private config'),
              ('repo/.codex/config.toml',b'private config'),('repo/link',None)]
        row=m.pack(tar(data),self.output,dict(slot='task9'))
        with self.output.open('wb') as stream:m.pack(tar(data),stream,dict(slot='task9'))
        self.assertEqual(row['files'],4)
        self.assertEqual(row['omitted'],6)
        with tarfile.open(self.output) as archive:
            self.assertEqual(archive.extractfile('repo/source.py').read(),b'print(1)')
            names=archive.getnames()
            self.assertNotIn('repo/.git/config',names)
            self.assertNotIn('repo/link',names)
            report=json.load(archive.extractfile('EXPORT-MANIFEST.json'))
            self.assertEqual(len(report['files']),4)
            self.assertIn('raw conversations',report['exclusions'])

    def test_traversal_and_duplicate_members_fail(self):
        for names in [[('../outside',b'bad')],[('/repo/outside',b'bad')],
                      [('repo/../outside',b'bad')],[('repo/..'+chr(92)+'outside',b'bad')],[('repo/source',b'a'),('repo/source',b'b')]]:
            with self.subTest(names=names),self.assertRaisesRegex(ValueError,'EXPORT_'):
                m.pack(tar(names),self.output,{})

    def test_size_and_file_caps_fail(self):
        from unittest.mock import patch
        with patch.object(m,'MAX_BYTES',2),self.assertRaisesRegex(ValueError,'EXPORT_SIZE_LIMIT'):
            m.pack(tar([('repo/a',b'abc')]),self.output,{})
        with patch.object(m,'MAX_FILES',1),self.assertRaisesRegex(ValueError,'EXPORT_SIZE_LIMIT'):
            m.pack(tar([('repo/a',b'a'),('repo/b',b'b')]),self.output,{})

    def test_evidence_rejects_links(self):
        path=self.root/'record.json';path.write_text('{}')
        linked=self.root/'linked.json';os.link(path,linked)
        with self.assertRaisesRegex(ValueError,'EXPORT_EVIDENCE'):m.read(path)

    def test_container_checks_reject_running_wrong_owner_and_mounts(self):
        from unittest.mock import patch
        cid='a'*64
        obj=dict(Id=cid,Config=dict(Labels={'pirten.codex.worker.v1':'owner'}),Image='image',Mounts=[],
                 HostConfig=dict(Privileged=False,NetworkMode='none',CapDrop=['ALL'],SecurityOpt=['no-new-privileges']),
                 State=dict(Running=False,Status='exited',StartedAt='a',FinishedAt='b'))
        expected=dict(label=('pirten.codex.worker.v1','owner'),image='image')
        with patch.object(m,'docker',side_effect=lambda *args:json.dumps([obj]).encode()) as run:
            self.assertEqual(m.verify(cid,expected),('a','b'))
            obj['State']['Running']=True
            with self.assertRaisesRegex(ValueError,'EXPORT_NOT_SEALED'):m.verify(cid,expected)
            obj['State']['Running']=False;obj['Mounts']=[{}]
            with self.assertRaisesRegex(ValueError,'EXPORT_NOT_SEALED'):m.verify(cid,expected)
            obj['Mounts']=[];obj['Config']['Labels']['pirten.codex.worker.v1']='other'
            with self.assertRaisesRegex(ValueError,'EXPORT_NOT_SEALED'):m.verify(cid,expected)
            self.assertTrue(all(call.args[:1]==('inspect',) for call in run.call_args_list))

    def test_codex_account_and_blocked_state_are_required(self):
        workspace=self.root/('a'*64);batch='run-'+'b'*32;folder=workspace/batch;folder.mkdir(parents=True)
        account='p'+'c'*32
        report=dict(batch=batch,mode='docker',smoke=False,webAccount=account,tasks=[dict(state='review',calls=20)])
        path=folder/'status.json';path.write_text(json.dumps(report))
        with self.assertRaisesRegex(ValueError,'EXPORT_SCOPE'):m.target(self.root,'codex','original',batch,'task1')
        with self.assertRaisesRegex(ValueError,'EXPORT_NOT_BLOCKED'):m.target(self.root,'codex',account,batch,'task1')
        report['tasks'][0]['state']='blocked';path.write_text(json.dumps(report))
        sealed=self.root/'sealed';sealed.mkdir();(sealed/(batch+'-task1.json')).write_text(json.dumps(
            dict(repo=workspace.name,batch=batch,slot='task1',cid='d'*64,image='image')))
        cid,path,expected,row=m.target(self.root,'codex',account,batch,'task1')
        self.assertEqual((cid,path),('d'*64,'/tmp/pirten-job/repo'))
        self.assertNotIn('sessionId',row)


if __name__=='__main__':unittest.main()
