import {readFileSync} from 'node:fs'
import {join} from 'node:path'

// Expose validated counters, relative collection paths and fixed errors. Recompute the verdict on read.
export function projectReport(runner,revision,manifest,testedAt,row){
 if(!['node-test','python-unittest'].includes(runner)||!/^[a-f0-9]{40}$/.test(revision)||
   !/^[a-f0-9]{64}$/.test(manifest)||!Number.isSafeInteger(testedAt)||testedAt<=0||!row)return
 const {exit,reason,passed,failed,skipped}=row
 const meta={runner,revision,manifest,testedAt,exit}
 if(reason!==undefined){
   if(!['TREE_CHANGED','NO_TESTS','RUNNER_ERROR','TIMEOUT'].includes(reason)||
      !(exit===null||Number.isSafeInteger(exit))||[passed,failed,skipped].some(n=>n!==undefined)||
      (exit!==null&&reason!=='RUNNER_ERROR'&&!(reason==='NO_TESTS'&&exit===0)))return
   return {...meta,reason,ok:false}
 }
 if(![passed,failed,skipped].every(n=>Number.isSafeInteger(n)&&n>=0)||
   !(passed||failed||skipped)||exit!==Number(failed>0))return
 let scope={}
 if(row.testFiles!==undefined){
   const files=row.testFiles
   if(!Array.isArray(files)||!files.length||files.length>10000||new Set(files).size!==files.length||
      files.some((f,i)=>typeof f!=='string'||!f.startsWith('tests/')||!f.endsWith('.py')||
        /[\x00-\x1f\x7f\\]/.test(f)||f.split('/').some(p=>['','.','..'].includes(p))))return
   scope={testFiles:files}
 }
 return {...meta,passed,failed,skipped,...scope,ok:passed>0&&!failed&&!skipped}
}

export function projectEvidence(dir,r){
 if(!r.published||r.diverged||r.recycled||r.review||r.test||!/^[0-9a-f]{64}$/.test(r.id))return
 try{
   const record=JSON.parse(readFileSync(join(dir,'project-tests-'+r.id+'.json'),'utf8'))
   const row=record.result
   if(record.version!==1||record.id!==r.id||record.base!==r.head||row?.revision!==r.next?.head)return
   const report=projectReport(row.runner,row.revision,row.manifest,row.testedAt,row)
   if(report&&report.ok===row.ok)return report
 }catch{return}
}

// Offline retests are evidence about a particular merged revision. They never
// create a worker handoff, a DSH decision, a Git receipt or a platform verdict.
export function offlineEvidence(root,r,jobs,batchFor){
 if(!r.published||r.diverged||r.recycled||!r.maa||jobs.length!==32||
   !/^[0-9a-f]{64}$/.test(r.id)||!/^[0-9a-f]{40}$/.test(r.next?.head))return
 try{
   const record=JSON.parse(readFileSync(join(root,r.id,'rust-verification-'+r.next.head+'.json'),'utf8'))
   const {suites,integration:run}=record
   if(record.version!==1||record.id!==r.id||record.head!==r.next.head||record.base!==r.head||
      !Number.isSafeInteger(record.at)||!Array.isArray(suites)||suites.length!==jobs.length||
      run.compile!==0||run.exit!==0||run.errors!==0||run.ignored!==0)return
   const names=new Set(),rows=[]
   let passed=0
   for(let i=1;i<=32;i++){
     const slot='task'+i,m=jobs.find(j=>j.slot===slot),s=suites.find(x=>x.slot===slot)
     if(!m||!s||!m.archived||!m.sealed||m.gitAudit!=='verified'||m.exit!==0||m.outside||m.uncommitted||m.error||
       s.batch!==batchFor(r,slot)||s.commit!==m.commit||!/^[a-f0-9]{40}$/.test(s.commit)||
       !/^[a-z0-9_]{1,160}\.rs$/.test(s.name)||names.has(s.name)||!Number.isSafeInteger(s.passed)||s.passed<=0)return
     names.add(s.name)
     rows.push({item:i,file:s.name,passed:s.passed})
     passed+=s.passed
   }
   if(passed!==run.passed||!Number.isSafeInteger(passed))return
   return {revision:record.head.slice(0,12),testedAt:record.at,modules:rows.length,passed,combinedPassed:run.passed,failed:0,ignored:0,rows,
     scope:'合并快照中的 Rust 模块逐文件编译测试，再在同一测试程序中联合复测。两次覆盖同一组用例，不重复计数。仅证明代码产物及离线测试，不代表应用接入、硬件验证或历史交接结论。'}
 }catch{return}
}
