import {requireSDK} from './core.mjs'
import wave from './pilot.json' with {type:'json'}
import {join} from 'node:path'
const {Client}=requireSDK('@modelcontextprotocol/sdk/client/index.js')
const {StdioClientTransport}=requireSDK('@modelcontextprotocol/sdk/client/stdio.js')
const client=new Client({name:'local-check',version:'1'})
await client.connect(new StdioClientTransport({command:process.execPath,args:[join(import.meta.dirname,'server.mjs')]}))
async function call(name,args={}){
 const r=await client.callTool({name,arguments:args})
 if(r.isError)throw Error(r.content[0].text)
 return JSON.parse(r.content[0].text)
}
try{
 console.log((await client.listTools()).tools.map(x=>x.name))
 const [mode,id]=process.argv.slice(2)
 if(mode==='workspace')console.log(await call('workspace',{}))
 else if(mode==='status')console.log(JSON.stringify(await call('status',{id})))
 else if(mode==='history'){
 const {records,below18,recent}=await call('history')
 console.log({records,below18,calls:recent.map(r=>r.calls),peak:recent.map(r=>r.peakInput)})
 }else if(mode==='plan'||mode==='launch'){
 const user_request=process.argv[3]
 const p=await call('plan',{wave,user_request})
 console.log(p)
 if(mode==='launch')console.log(await call('launch',{id:p.id,user_request}))
 }
}finally{await client.close()}
