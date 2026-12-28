// Never accept model-supplied remotes. A malformed or mixed list fails closed.
export function publicSources(text){
 if(/(?:ssh|file|git):\/\/|git@/i.test(text))return []
 const found=text.match(/https?:\/\/[^\s\u0080-\uffff<>()\[\],;"'\x60]+/gi)||[]
 if(!found.length)return []
 const urls=[...new Set(found.map(s=>s.replace(/[)\]>,;]+$/g,'')))]
 if(urls.length>8||urls.some(url=>!/^https:\/\/(?:github\.com|gitlab\.com|gitee\.com)\/[\w][\w.-]{0,99}\/[\w][\w.-]{0,99}\/?(?:#[\w][\w./-]{0,119})?$/.test(url)||url.includes('..')))return []
 return urls
}
// Select only URLs supplied by the user or an existing binding.
export function sourceOptions(ctx,r={},bound=false){
 const args=ctx.args||{}
 const urls=publicSources(ctx.request)
 const previous=r.sync?.urls||r.urls
 if(urls.length)return {urls,setup:false}
 if(/(?:https?|git|ssh|file):\/\/|git@/i.test(ctx.request)&&ctx.action==='sync')return {invalid:true}
 if(args.source==='maa')return {maa:true,setup:args.setup===true}
 if(previous?.length)return {urls:previous,setup:false}
 if(bound||r.maa)return {maa:true,setup:args.setup===true}
 return {}
}
