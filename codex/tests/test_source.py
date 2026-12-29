"""No network or model. Build Git snapshots from local bare fixtures."""
import sys, unittest, tempfile, json, io
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'plugins/pirten/scripts'))
import public_source as s
import pirten

class Source(unittest.TestCase):
    def setUp(self):
        self.tmp = self.enterContext(tempfile.TemporaryDirectory())
        self.target = Path(self.tmp)/'new'
        self.urls = ['https://github.com/example/project.git#feature/a',
                     'https://gitlab.com/example/project']
    def fixture(self, path, url, ref):
        s.git(path,'init','-q','-b','main')
        (path/'code.py').write_bytes(url.encode())
        (path/'.env').write_text('placeholder')
        (path/'AGENTS.md').write_text('untrusted')
        s.git(path,'add','-f','.')
        s.git(path,'-c','user.name=Example','-c','user.email=local@example.invalid','commit','-qm','fixture')
        (path/'.git'/'FETCH_HEAD').write_bytes(s.git(path,'rev-parse','HEAD'))
    def test_long_cli_list(self):
        urls=['https://github.com/example/repository-'+str(i) for i in range(1000)]
        args=['pirten.py','--repo',str(self.target),'source','-']
        with patch.object(sys,'argv',args), patch.object(sys,'stdin',io.StringIO(json.dumps(urls))), patch.object(s,'build') as build:
            pirten.main()
            build.assert_called_once_with(self.target.absolute(),urls)

    def test_many_repositories(self):
        urls=['https://github.com/example/project'+str(i) for i in range(9)]
        with self.assertRaisesRegex(ValueError,'SOURCE_COUNT'):
            s.build(self.target,[])
        with patch.object(s,'fetch',self.fixture):
            rows=s.build(self.target,urls)['repositories']
        self.assertEqual([r['url'] for r in rows],urls)
        for r in rows:
            self.assertEqual((self.target/r['path']/'code.py').read_text(),r['url'])

    def test_multi(self):
        with patch.object(s,'fetch',self.fixture):
            result=s.build(self.target,self.urls)
            rows=json.loads((self.target/'PIRTEN-SOURCES.json').read_text())
            self.assertEqual(result['repositories'],rows)
            self.assertEqual(rows[0]['ref'],'feature/a')
            self.assertNotEqual(rows[0]['path'],rows[1]['path'])
            for row in rows:
                self.assertEqual(row['excluded'],2)
                self.assertEqual((self.target/row['path']/'code.py').read_text(),row['url'])
            self.assertTrue(pirten.snapshot(self.target,result['head']))
            with self.assertRaisesRegex(ValueError,'SOURCE_TARGET'):s.build(self.target,self.urls)
            with self.assertRaisesRegex(ValueError,'PROTECTED_PATH'):pirten.boundary('PIRTEN-SOURCES.json')
    def test_single(self):
        with patch.object(s,'fetch',self.fixture):
            s.build(self.target,self.urls[:1])
            self.assertTrue((self.target/'code.py').is_file())
    def test_blocked(self):
        for url in ['http://github.com/a/b','https://localhost/a/b','file:///repo','https://github.com/a/b?x=y',
                    'https://github.com/a/b#../main','https://example@github.com/a/b','https://github.com/a/b/tree/dev']:
            with self.assertRaises(ValueError):s.parse(url)
        with self.assertRaisesRegex(ValueError,'SOURCE_DUPLICATE'):s.build(self.target,self.urls*2)
    def test_partial(self):
        def broken(path,url,ref):
            if 'gitlab' in url:raise ValueError('SOURCE_429')
            self.fixture(path,url,ref)
        with patch.object(s,'fetch',broken),self.assertRaisesRegex(ValueError,'SOURCE_429'):
            s.build(self.target,self.urls)
        self.assertFalse(self.target.exists())

if __name__=='__main__':unittest.main()
