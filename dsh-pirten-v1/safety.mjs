export function redact(v){
 return String(v??'').replace(/(?:[A-Z]:[\\/]|\/(?:root|home|workspace(?:-wt)?|tmp)\/)[^\r\n"']*/gi,'[local path]')
 .replace(/(?:authorization|password|secret|token|api[-_]?key|cookie|bearer|private key|credential|密钥|凭据)[^\n]*/gi,'[protected]')
 .replace(/(?:https?:\/\/|git@)\S+|[\w.+-]+@[\w.-]+|(?:\+?\d[- ()]*){8,}|[\w/+_-]{32,}/g,'[redacted]').slice(0,1600)
}
export function fault(e,stage='dispatch'){
 const status=Number(e.status||e.statusCode)||Number((String(e.stderr||'').match(/\b(401|403|429|5\d\d)\b/)||[])[1])||null
 const code=String(e.code||e.name||'UNKNOWN')
 const retryable=e.retryable??(status>=500||['EAGAIN','ETIMEDOUT','ECONNRESET','LOCKED'].includes(code))
 return {stage,code:redact(code),type:redact(e.name),message:redact(e.message?.split('\n')[0]),status,exit:Number.isInteger(e.code)?e.code:null,
 signal:e.signal||null,retryable,retryAfter:e.retryAfter||null,details:redact(e.stderr||e.detail),issues:e.issues?.map(i=>({path:i.path,code:i.code,message:redact(i.message)})),
 cause:e.cause?{code:redact(e.cause.code),message:redact(e.cause.message)}:null,
 next:e.next|| (status===429?'暂停新请求，尊重服务端等待时间，保留现有结果':retryable?'稍后仅重查状态，不能重投':'检查绑定、输入及审计，不要向用户索要内部参数')}
}
export function fail(code,message,next){
 throw Object.assign(new Error(message),{code,next})
}
