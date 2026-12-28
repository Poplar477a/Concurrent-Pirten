function causeOf(e,depth=0){
 if(!e||depth>4)return null
 const out={code:redact(e.code),message:redact(typeof e==='string'?e:e.message)}
 if(e.cause)out.cause=causeOf(e.cause,depth+1)
 return out
}
function safePath(v){return Array.isArray(v)?v.map(safePath):typeof v==='number'?v:redact(v)}
export function redact(v){
 return String(v??'').replace(/\b(?:sk-|ghp_|github_pat_|AKIA|AIza)[\w-]{6,}/gi,'[protected]').replace(/(?:https?:\/\/|git@)\S+/gi,'[redacted]')
 .replace(/(?:\b[A-Z]:[\\/]|\/(?:root|home|workspace(?:-wt)?|audit|tmp)\/)[^\r\n"']*/gi,'[local path]')
 .replace(/(?:authorization|password|secret|token|api[-_]?key|cookie|bearer|private key|credential|密钥|凭据)[^\n]*/gi,'[protected]')
 .replace(/(?:https?:\/\/|git@)\S+|[\w.+-]+@[\w.-]+|[\w/+_-]{32,}/g,'[redacted]')
 .replace(/(?:\+?\d{1,3}[ .-]?)?\d{3}\.\d{3}\.\d{4}\b/g,'[redacted]')
 .replace(/\+?\d(?:[- ()]*\d){7,}/g,(number,i,text)=>{
  // Preserve exact, labelled non-contact formats only. Unknown numbers stay protected.
  const prefix=text.slice(Math.max(0,i-20),i)
  if(/^(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/.test(number)&&/(?:日期|date)\s*[:：]?\s*$/i.test(prefix))return number
  if(/^\d{8}$/.test(number)&&/(?:订单号|order id)\s*[:：]?\s*$/i.test(prefix))return number
  if(/^\d{8}$/.test(number)&&/(?:数值|value)\s*[:：]?\s*\d+\.$/i.test(prefix))return number
  return '[redacted]'
 }).slice(0,1600)
}
export function fault(e,stage='dispatch'){
 const status=Number(e.status||e.statusCode)||Number((String(e.stderr||'').match(/\b(401|403|429|5\d\d)\b/)||[])[1])||null
 const code=String(e.code||e.name||'UNKNOWN')
 const retryable=e.retryable??(status>=500||['EAGAIN','ETIMEDOUT','ECONNRESET','LOCKED'].includes(code))
 return {stage:redact(stage),code:redact(code),type:redact(e.name),message:redact(e.message?.startsWith('Command failed:')?'External operation failed':e.message?.split('\n')[0]),status,exit:e.exit??(Number.isInteger(e.code)?e.code:null),
 signal:e.signal?redact(e.signal):null,retryable,retryAfter:Number.isFinite(e.retryAfter)?e.retryAfter:null,details:redact(e.stderr||e.detail),issues:e.issues?.map(i=>({path:safePath(i.path),code:redact(i.code),message:redact(i.message)})),
 cause:causeOf(e.cause),
 next:e.next?redact(e.next): (status===429?'暂停新请求，尊重服务端等待时间，保留现有结果':retryable?'稍后仅重查状态，不能重投':'检查绑定、输入及审计，不要向用户索要内部参数')}
}
export function fail(code,message,next){
 throw Object.assign(new Error(message),{code,next})
}
