function one(values){
 if(new Set(values).size!==1)throw Error('invalid profile')
 return values[0]
}
export function parseProfile(script){
 if(typeof script!=='string'||Buffer.byteLength(script)>131072||script.includes('\0'))throw Error('format')
 const body=script.replace(/^\uFEFF/,'').replace(/\r\n/g,'\n')
 const find=regex=>Array.from(body.matchAll(regex),m=>m[2])
 const endpoints=find(/^[ \t]*(?:export[ \t]+)?(?:BASE_URL|OPENAI_BASE_URL|base_url)[ \t]*=[ \t]*(['"])(https?:\/\/[^'"\s]+)\1[ \t]*$/gm)
 const endpoint=one(endpoints.map(x=>x.replace(/\/$/,'')))
 const provider=endpoint==='https://api.pirten.com'?'ws':endpoint==='https://free.pirten.com/v1'?'free':null
 if(!provider)throw Error('unsupported endpoint')
 if(/^\s*(?:export[ \t]+)?(?:BASE_URL|OPENAI_BASE_URL|API_KEY|OPENAI_API_KEY)[ \t]*=[ \t]*[^'\"\s]/m.test(body))throw Error('nonliteral assignment')
 const keys=find(/^[ \t]*(?:export[ \t]+)?(?:API_KEY|OPENAI_API_KEY|experimental_bearer_token)[ \t]*=[ \t]*(['"])([a-zA-Z0-9._-]{12,512})\1[ \t]*$/gm)
 const key=one(keys)
 const actors=find(/["']x-openai-actor-authorization["'][ \t]*=[ \t]*(['"])([a-zA-Z0-9._+ /=-]{1,4096})\1/gi)
 const actor=provider==='ws'?one(actors):''
 if(provider==='free'&&actors.length)throw Error('unexpected actor')
 return {provider,key,actor}
}
