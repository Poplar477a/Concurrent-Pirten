import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {dirname} from 'node:path'
import {applySecretScan,shouldReview,engineeringCheckpoint} from './core.mjs'

const here=dirname(fileURLToPath(import.meta.url))

test('secret findings force review, skip second pass and pin evidence',()=>{
 const m={calls:20,peakInput:30000,governor:'normal',tools:19,sessions:1,gitVerified:true,gitAudit:'verified',changed:1,outside:0,uncommitted:false,flags:[],secretFindings:['provider_token','private_key'],patchSha256:'e'.repeat(64)}
 applySecretScan(m)
 assert.equal(m.gitAudit,'review')
 assert(m.flags.includes('secret_found'))
 assert.equal(m.error.code,'CONTENT_REVIEW')
 assert.equal(m.error.stage,'audit')
 assert.equal(shouldReview(m,{exit:0}),false)
 const checkpoint=engineeringCheckpoint('id','task1','base',m)
 assert.equal(checkpoint.patchSha256,'e'.repeat(64))
 assert.deepEqual(checkpoint.secretFindings,['provider_token','private_key'])
 assert.equal(checkpoint.issue,'CONTENT_REVIEW')
})

test('probe.py scans diffs and untracked files without returning secret text',t=>{
 const script=`
import json,os,subprocess,sys,tempfile
from pathlib import Path
import probe
diff=b'''diff --git a/x.py b/x.py
--- a/x.py
+++ b/x.py
@@ -0,0 +1,4 @@
+normal = 1
+api_key = "abcdefghijklmnopqrstuvwx"
+token = "sk-1234567890abcdef"
+-----BEGIN RSA PRIVATE KEY-----
'''
scan=probe.scan_patch([diff])
assert 'private_key' in scan['findings'], scan
assert 'credential_assignment' in scan['findings'], scan
assert 'provider_token' in scan['findings'], scan
assert len(scan['sha256'])==64
raw=json.dumps(scan)
for needle in ('abcdefghijklmnopqrstuvwx','BEGIN RSA','sk-1234567890abcdef'):
    assert needle not in raw, needle
clean=probe.scan_patch([b'--- a/x\\n+++ b/x\\n@@ -0,0 +1 @@\\n+value = 1\\n'])
assert clean['findings']==[], clean
with tempfile.TemporaryDirectory() as tmp:
    root=Path(tmp)
    subprocess.run(['git','init','-q','-b','main',str(root)],check=True)
    (root/'a.txt').write_text('base\\n',encoding='utf8')
    subprocess.run(['git','-C',str(root),'add','a.txt'],check=True)
    subprocess.run(['git','-C',str(root),'-c','user.name=t','-c','user.email=t@example.invalid','commit','-qm','base'],check=True)
    base=subprocess.check_output(['git','-C',str(root),'rev-parse','HEAD']).decode().strip()
    (root/'a.txt').write_text('base\\npassword = "super-secret-value-12345"\\n',encoding='utf8')
    subprocess.run(['git','-C',str(root),'add','a.txt'],check=True)
    subprocess.run(['git','-C',str(root),'-c','user.name=t','-c','user.email=t@example.invalid','commit','-qm','secret'],check=True)
    row={}
    probe.secret_scan(root,base,row)
    assert 'credential_assignment' in row['secretFindings'], row
    assert len(row['patchSha256'])==64
print('SCAN_OK')
`
 const result=spawnSync(process.platform==='win32'?'python':'python3',['-B','-c',script],{cwd:here,encoding:'utf8',timeout:60000,env:{...process.env,PYTHONPATH:here}})
 if(result.error?.code==='ENOENT'){t.skip('python3 unavailable');return}
 assert.equal(result.status,0,result.stderr||result.stdout)
 assert.match(result.stdout,/SCAN_OK/)
})
