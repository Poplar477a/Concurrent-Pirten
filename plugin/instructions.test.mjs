import {test} from 'node:test'
import assert from 'node:assert/strict'
import {safeText,sentPrompt,historicPrompt} from './instructions.mjs'

const HIDDEN='检测到可能的敏感字段，已隐藏整条指令。'
const LONG='[长标识已隐藏]'

test('safeText coerces falsy values to empty and stringifies primitives',()=>{
 assert.equal(safeText(''),'')
 assert.equal(safeText(null),'')
 assert.equal(safeText(undefined),'')
 assert.equal(safeText(0),'')
 assert.equal(safeText(false),'')
 assert.equal(safeText(NaN),'')
 assert.equal(safeText(123),'123')
 assert.equal(safeText(true),'true')
 assert.equal(safeText(['a','b']),'a,b')
})

test('safeText trims outer whitespace but keeps internal text',()=>{
 assert.equal(safeText('  hello \n'),'hello')
 assert.equal(safeText('line1\n  line2  '),'line1\n  line2')
})

test('safeText clamps output to 50000 characters',()=>{
 const cjk='中'.repeat(60000)
 assert.equal(safeText(cjk),'中'.repeat(50000))
 assert.equal(safeText(cjk).length,50000)
 const text='ab '.repeat(20000)
 const out=safeText(text)
 assert.equal(out.length,50000)
 assert.equal(out,'ab '.repeat(16666)+'ab')
})

test('safeText hides long identifiers at the 48 character boundary',()=>{
 const id='A'.repeat(48)
 assert.equal(safeText('A'.repeat(47)),'A'.repeat(47))
 assert.equal(safeText(id),LONG)
 assert.equal(safeText(id+'=='),LONG)
 assert.equal(safeText(id+'==='),LONG+'=')
 assert.equal(safeText('A'.repeat(47)+'=='),'A'.repeat(47)+'==')
 assert.equal(safeText('ab_CD-ef/+'.repeat(6)),LONG)
 assert.equal(safeText('A'.repeat(30)+'.'+'B'.repeat(30)),'A'.repeat(30)+'.'+'B'.repeat(30))
 assert.equal(safeText('前缀 '+id+' 后缀'),'前缀 '+LONG+' 后缀')
 assert.equal(safeText(id+' '+id),LONG+' '+LONG)
 assert.equal(safeText('中'.repeat(60)),'中'.repeat(60))
})

test('safeText does not flag secret-like negatives',()=>{
 for(const text of [
  'hello world',
  'task-123456789',
  'sk-1234567',
  'Bearer abcd',
  'Basic abcd',
  'https://example.com/path/to/file',
  '-----BEGIN PUBLIC KEY-----',
  'passwordless login',
  'the cookie jar',
  'authorization header only',
  'api_key without value',
  'password reset required',
  'monkey: banana',
  'token budget 100',
 ])assert.equal(safeText(text),text,text)
})

test('safeText hides every supported secret family without echoing values',()=>{
 const cases=[
  ['-----BEGIN PRIVATE KEY-----\nMIIEow\n-----END PRIVATE KEY-----','MIIEow'],
  ['-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaA','b3BlbnNzaA'],
  ['api_key=abc123','abc123'],
  ['api-key: abc123','abc123'],
  ['apiKey=abc123','abc123'],
  ['API_KEY: "abc123"','abc123'],
  ['authorization: Bearer abc123','abc123'],
  ['authorization=token xyz','xyz'],
  ['access_token=abc123','abc123'],
  ['access-token: abc123','abc123'],
  ['refresh_token=abc123','abc123'],
  ['client_secret=abc123','abc123'],
  ['client-secret: abc123','abc123'],
  ['password=hunter2','hunter2'],
  ["password: 'hunter2'",'hunter2'],
  ['passphrase: open sesame','open sesame'],
  ['passphrase=hunter2','hunter2'],
  ['Cookie: sid=hunter2','sid=hunter2'],
  ['cookie=hunter2','hunter2'],
  ['Bearer abcde','abcde'],
  ['bearer 12345','12345'],
  ['Basic dXNlcjpwYXNz','dXNlcjpwYXNz'],
  ['sk-12345678','sk-12345678'],
  ['ghp_12345678','ghp_12345678'],
  ['github_pat_12345678','github_pat_12345678'],
  ['AKIA12345678','AKIA12345678'],
  ['AIzaSy12345678','AIzaSy12345678'],
  ['https://user:pass@example.com/repo.git','user:pass'],
  ['PASSWORD=Hunter2','Hunter2'],
  ['BEARER abcdef','abcdef'],
 ]
 for(const [text,secret] of cases){
  const out=safeText(text)
  assert.equal(out,HIDDEN,text)
  assert.ok(!out.includes(secret),'leaked '+secret)
 }
})

test('safeText whole-message redaction takes precedence over identifier masking',()=>{
 assert.equal(safeText('sk-'+'a'.repeat(60)),HIDDEN)
 assert.equal(safeText('prefix '+'sk-'+'a'.repeat(60)+' suffix'),HIDDEN)
})

test('safeText drops secrets that fall beyond the 50000 character clamp',()=>{
 const text='中'.repeat(50000)+' password=hunter2'
 const out=safeText(text)
 assert.equal(out,'中'.repeat(50000))
 assert.ok(!out.includes('password'))
 assert.ok(!out.includes('hunter2'))
})

test('sentPrompt returns null for slots outside the batch without invoking docker',async()=>{
 const id='a'.repeat(64)
 assert.equal(await sentPrompt({id,slots:['task1']},'task2'),null)
 assert.equal(await sentPrompt({id,slots:[]},'task1'),null)
 assert.equal(await sentPrompt({id,slots:['task1']},undefined),null)
 assert.equal(await sentPrompt({legacy:true,slots:['task1']},'task1 '),null)
})

test('historicPrompt returns null for malformed refs without invoking docker',async()=>{
 const valid='a'.repeat(64)
 for(const ref of [
  '',
  'a'.repeat(63),
  'a'.repeat(65),
  'A'.repeat(64),
  'g'.repeat(64),
  valid+'\n',
  '\n'+valid,
  valid+' ',
  ' '+valid,
  '0x'+'a'.repeat(62),
  '../'.repeat(21)+'a',
  undefined,
  null,
  12345,
  {},
  ['not-a-ref'],
 ]){
  assert.equal(await historicPrompt(ref),null,JSON.stringify(ref))
 }
})
