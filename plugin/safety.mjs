import fs from 'node:fs'
import os from 'node:os'
import {join} from 'node:path'

const PROTECTED='[protected]'
const REDACTED='[redacted]'
const LOCAL_PATH='[local path]'
const OUTPUT_LIMIT=1600
const INVISIBLE=/[\u200B-\u200F\u2060\uFEFF]/
const TERM_LIMIT=64
const PATTERN_LIMIT=32
const TERM_LENGTH=128
const PATTERN_LENGTH=256
const CONFIG_BYTES=65536
const CACHE_MS=1000

function emptyConfig(){return {terms:[],patterns:[],ignored:0}}
let configCache={path:null,checkedAt:0,mtimeMs:-1,size:-1,value:emptyConfig()}

export function clearRedactionCache(){configCache={path:null,checkedAt:0,mtimeMs:-1,size:-1,value:emptyConfig()}}

export function redactionConfig(){
 const value=loadConfig()
 return {terms:value.terms.length,patterns:value.patterns.length,ignored:value.ignored}
}

function parseConfig(path,size){
 const value=emptyConfig()
 if(size>CONFIG_BYTES)return {...value,ignored:1}
 let doc
 try{doc=JSON.parse(fs.readFileSync(path,'utf8'))}catch{return {...value,ignored:1}}
 if(!doc||typeof doc!=='object'||Array.isArray(doc))return {...value,ignored:1}
 const rawTerms=Array.isArray(doc.terms)?doc.terms:[]
 if(doc.terms!==undefined&&!Array.isArray(doc.terms))value.ignored++
 for(const item of rawTerms){
  if(value.terms.length>=TERM_LIMIT){value.ignored++;continue}
  if(typeof item!=='string'){value.ignored++;continue}
  const term=item.trim()
  if(!term||term.length>TERM_LENGTH){value.ignored++;continue}
  if(value.terms.some(existing=>existing.toLowerCase()===term.toLowerCase()))continue
  value.terms.push(term)
 }
 const rawPatterns=Array.isArray(doc.patterns)?doc.patterns:[]
 if(doc.patterns!==undefined&&!Array.isArray(doc.patterns))value.ignored++
 for(const item of rawPatterns){
  if(value.patterns.length>=PATTERN_LIMIT){value.ignored++;continue}
  if(typeof item!=='string'||!item.trim()||item.length>PATTERN_LENGTH){value.ignored++;continue}
  try{value.patterns.push(new RegExp(item,'gi'))}catch{value.ignored++}
 }
 return value
}

function loadConfig(){
 let path
 try{path=join(os.homedir(),'.dsh','state','pirten','redaction.json')}catch{return emptyConfig()}
 const now=Date.now()
 if(configCache.path===path&&now-configCache.checkedAt<CACHE_MS)return configCache.value
 let stat=null
 try{stat=fs.statSync(path)}catch{}
 if(!stat||!stat.isFile()){
  configCache={path,checkedAt:now,mtimeMs:-1,size:-1,value:emptyConfig()}
  return configCache.value
 }
 if(configCache.path===path&&configCache.mtimeMs===stat.mtimeMs&&configCache.size===stat.size){
  configCache.checkedAt=now
  return configCache.value
 }
 const value=parseConfig(path,stat.size)
 configCache={path,checkedAt:now,mtimeMs:stat.mtimeMs,size:stat.size,value}
 return value
}

function escapeRegex(text){return text.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}

function decodeLayer(text,map){
 let out='',next=[],changed=false
 for(let i=0;i<text.length;){
  const c=text[i]
  if(c==='\\'&&i+1<text.length){
   const n=text[i+1]
   let decoded=null,size=2
   if(n==='"'||n==='\\'||n==='/')decoded=n
   else if(n==='u'&&/^[0-9a-fA-F]{4}$/.test(text.slice(i+2,i+6))){
    decoded=String.fromCharCode(parseInt(text.slice(i+2,i+6),16))
    size=6
   }
   if(decoded!==null){
    if(text.slice(i,i+size)!==decoded)changed=true
    const span=[map[i][0],map[i+size-1][1]]
    out+=decoded
    for(let k=0;k<decoded.length;k++)next.push(span)
    i+=size
    continue
   }
  }
  out+=c
  next.push(map[i])
  i++
 }
 return {text:out,map:next,changed}
}

// Normalize only for matching: decode nested JSON string escapes (at most 4 layers),
// then NFKC and strip zero-width characters while tracking original offsets.
function normalizeForMatch(original){
 let text=original
 let map=new Array(text.length)
 for(let i=0;i<text.length;i++)map[i]=[i,i+1]
 for(let layer=0;layer<4;layer++){
  const next=decodeLayer(text,map)
  if(!next.changed)break
  text=next.text
  map=next.map
 }
 let out=''
 const nextMap=[]
 for(let i=0;i<text.length;){
  const cp=text.codePointAt(i)
  const size=cp>0xFFFF?2:1
  const ch=text.slice(i,i+size)
  const span=[map[i][0],map[i+size-1][1]]
  if(!INVISIBLE.test(ch)){
   const folded=[...ch.normalize('NFKC')].filter(unit=>!INVISIBLE.test(unit)).join('')
   for(let k=0;k<folded.length;k++){
    out+=folded[k]
    nextMap.push(span)
   }
  }
  i+=size
 }
 return {text:out,map:nextMap}
}

function segmentsOf(normalized){
 const segments=[]
 for(let i=0;i<normalized.text.length;){
  let j=i+1
  while(j<normalized.text.length&&normalized.map[j][0]===normalized.map[i][0]&&normalized.map[j][1]===normalized.map[i][1])j++
  segments.push({text:normalized.text.slice(i,j),s:normalized.map[i][0],e:normalized.map[i][1],replaced:false})
  i=j
 }
 return segments
}

function segmentAt(offsets,pos){
 let low=0,high=offsets.length-2
 while(low<high){
  const mid=(low+high+1)>>1
  if(offsets[mid]<=pos)low=mid
  else high=mid-1
 }
 return low
}

function applyRule(segments,pattern,replace){
 const text=segments.map(segment=>segment.text).join('')
 if(!text)return segments
 const flags=pattern.flags.includes('g')?pattern.flags:pattern.flags+'g'
 const matches=[...text.matchAll(new RegExp(pattern.source,flags))].filter(match=>match[0].length>0)
 if(!matches.length)return segments
 const offsets=[0]
 for(const segment of segments)offsets.push(offsets[offsets.length-1]+segment.text.length)
 const out=[]
 let cursor=0
 for(const match of matches){
  const start=match.index,end=start+match[0].length
  const first=segmentAt(offsets,start)
  if(first<cursor)continue
  let last=first
  while(last+1<segments.length&&offsets[last+1]<end)last++
  const replacement=typeof replace==='function'?replace(match[0],match.index,text):replace
  for(let i=cursor;i<first;i++)out.push(segments[i])
  if(replacement===undefined||replacement===null||replacement===match[0]){
   for(let i=first;i<=last;i++)out.push(segments[i])
  }else{
   out.push({text:String(replacement),s:segments[first].s,e:segments[last].e,replaced:true})
  }
  cursor=last+1
 }
 for(let i=cursor;i<segments.length;i++)out.push(segments[i])
 return out
}

const RULES=[
 {name:'provider_token',pattern:/\b(?:sk-|gh[pousr]_|github_pat_|AKIA|AIza|xox[baprs]-|glpat-|npm_)[\w-]{6,}/gi,replace:PROTECTED},
 {name:'private_key',pattern:/-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|$)/g,replace:PROTECTED},
 {name:'jwt',pattern:/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,replace:PROTECTED},
 {name:'authorization_literal',pattern:/\bauthorization\b\s*[:=]\s*['"]?(?:bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{6,}['"]?/gi,replace:PROTECTED},
 {name:'cookie_literal',pattern:/\b(?:set-)?cookie\b\s*[:=]\s*[^\r\n]+/gi,replace:PROTECTED},
 {name:'url',pattern:/(?:https?:\/\/|git@)\S+/gi,replace:REDACTED},
 {name:'signed_url',pattern:/[?&](?:sig|signature|access_token|api_key)=[^\s"'<>&#]+/gi,replace:REDACTED},
 {name:'local_path',pattern:/(?:\b[A-Z]:[\\/]|\/(?:root|home|workspace(?:-wt)?|audit|tmp)\/)[^\r\n"']*/gi,replace:LOCAL_PATH},
 {name:'keyword_line',pattern:/(?:authorization|password|secret|token|api[-_]?key|cookie|bearer|private key|credential|密钥|凭据)[^\n]*/gi,replace:PROTECTED},
 {name:'credential_assignment',pattern:/\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret[_-]?key|private[_-]?key|password|passwd)\b\s*[:=]\s*['"]?[A-Za-z0-9_./+=-]{12,}['"]?/gi,replace:PROTECTED},
 {name:'generic_secret',pattern:/(?:https?:\/\/|git@)\S+|[\w.+-]+@[\w.-]+|[\w/+_-]{32,}/g,replace:REDACTED},
 {name:'pii_ipv4',pattern:/\b(?:\d{1,3}\.){3}\d{1,3}\b/g,replace:REDACTED},
 {name:'pii_dotted_number',pattern:/(?:\+?\d{1,3}[ .-]?)?\d{3}\.\d{3}\.\d{4}\b/g,replace:REDACTED},
 {name:'pii_id',pattern:/(?<!\d)\d{17}[\dXx](?!\d)/g,replace:REDACTED},
 {name:'pii_phone',pattern:/\+?\d(?:[- ()]*\d){7,}/g,replace:(number,index,text)=>{
  // Preserve exact, labelled non-contact formats only. Unknown numbers stay protected.
  const prefix=text.slice(Math.max(0,index-20),index)
  if(/^(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/.test(number)&&/(?:日期|date)\s*[:：]?\s*$/i.test(prefix))return number
  if(/^\d{8}$/.test(number)&&/(?:订单号|order id)\s*[:：]?\s*$/i.test(prefix))return number
  if(/^\d{8}$/.test(number)&&/(?:数值|value)\s*[:：]?\s*\d+\.$/i.test(prefix))return number
  return REDACTED
 }},
]

function applyCustom(segments,config){
 let next=segments
 if(config.terms.length){
  const terms=config.terms.slice().sort((a,b)=>b.length-a.length).map(escapeRegex).join('|')
  next=applyRule(next,new RegExp(terms,'gi'),PROTECTED)
 }
 for(const pattern of config.patterns)next=applyRule(next,pattern,REDACTED)
 return next
}

export function redact(v){
 const original=String(v??'')
 if(!original)return ''
 const config=loadConfig()
 let segments=segmentsOf(normalizeForMatch(original))
 for(const rule of RULES)segments=applyRule(segments,rule.pattern,rule.replace)
 segments=applyCustom(segments,config)
 let out=''
 for(const segment of segments)out+=segment.replaced?segment.text:original.slice(segment.s,segment.e)
 return out.slice(0,OUTPUT_LIMIT)
}

function causeOf(e,depth=0){
 if(!e||depth>4)return null
 const out={code:redact(e.code),message:redact(typeof e==='string'?e:e.message)}
 if(e.cause)out.cause=causeOf(e.cause,depth+1)
 return out
}
function safePath(v){return Array.isArray(v)?v.map(safePath):typeof v==='number'?v:redact(v)}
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
