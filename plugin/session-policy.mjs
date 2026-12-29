import fs from 'node:fs'

const policy=JSON.parse(fs.readFileSync(new URL('./session-policy.json',import.meta.url),'utf8'))
if(policy.version!==1||!Number.isSafeInteger(policy.retentionMs)||policy.retentionMs<=0||
   !Number.isSafeInteger(policy.sessionLimit)||policy.sessionLimit<=0)throw Error('SESSION_POLICY_INVALID')
export const {retentionMs,sessionLimit}=policy
const stamp=value=>Number.isSafeInteger(value)&&value>0&&value<=8640000000000000-retentionMs

export function sealedExpiry(metrics,repairs=[],legacyAt){
 if(!metrics?.sealed||metrics.released||metrics.running)return null
 let at=metrics.sealedAt??legacyAt
 if(!stamp(at))throw Error('RETENTION_EVIDENCE')
 for(const repair of repairs){
   if(!['failed','done','interrupted'].includes(repair.phase)||!stamp(repair.finishedAt))return null
   at=Math.max(at,repair.finishedAt)
 }
 return at+retentionMs
}
