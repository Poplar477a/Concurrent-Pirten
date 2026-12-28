import {pathToFileURL} from 'node:url'
import {join} from 'node:path'
import assert from 'node:assert/strict'
const sdk=name=>import(pathToFileURL(join(process.argv[2],name,'lib/index.js')))
const {Context}=await sdk('cordis')
const {createScope}=await sdk('dsh-scope')
const {ToolsService}=await sdk('dsh-tools')
const registry=await sdk('dsh-tool-registry-native')
const plugin=await import(pathToFileURL(join(process.argv[3],'native.mjs')))
const app=new Context()
let declarations
app.provide('systemPrompt',{tools(render){declarations=render},section(){return ()=>{}}})
const tools=app.plugin(ToolsService)
await tools
registry.apply(app)
const hosts=['pwsh','read_file','write_file','cua_run_code','web_fetch','new_external_plugin']
const blocked=['subagent','subagent_fork','list_agents','wait_agent','send_message','interrupt_agent']
for(const name of [...hosts,...blocked])app.tools.register({name,description:name,output:{schema:{type:'object'},render:()=>[]},parameters:{type:'object',properties:{}},execute:async()=>({})})
for(const preset of ['standard','pirten-review']){
 const agent={session:{id:'example'}}
 const scope=createScope(app,agent)
 await scope.ctx.inject(['tools'],ctx=>{agent.ctx=ctx})
 const ctx={agentPresets:{presetForSession:()=>preset}}
 if(preset==='standard'){
   const old=agent.ctx.tools.restrict({allow:[]})
   assert.equal(app.tools.getAll(agent).length,0)
   old()
   plugin.protectAgent(ctx,agent)
 }else{
   registry.apply(agent.ctx)
   plugin.apply(agent.ctx,{scoped:true})
 }
 const names=app.tools.getAll(agent).map(t=>t.name)
 const model=declarations({scope:agent}).schemas.map(s=>s.name)
 for(const name of hosts){
   assert.ok(names.includes(name)&&model.includes(name),name)
   assert.equal(plugin.workspaceGuard(ctx,{agent,name}),undefined)
 }
 for(const name of blocked){
   if(preset==='standard')assert.ok(!names.includes(name)&&!model.includes(name))
   assert.equal(plugin.workspaceGuard(ctx,{agent,name}).info.code,'DSH_SUBAGENT_DISABLED')
 }
 assert.equal(names.filter(n=>n.startsWith('pirten_')).length,13)
 console.log({preset,hosts:hosts.length,blocked:blocked.length,isolated:13})
 await scope.dispose()
}
await tools.dispose()
import {createRequire} from 'node:module'
import {readFileSync} from 'node:fs'
import {homedir} from 'node:os'
const require=createRequire(import.meta.url)
const yaml=require(join(process.argv[2],'..','yaml'))
const real=readFileSync(join(homedir(),'.dsh/profiles/desktop/cordis.patch.yml'),'utf8')
const candidate=readFileSync('cordis.patch.yml','utf8')+'\n'+readFileSync('preset.yml','utf8').replace('__PIRTEN_RULES__',()=>JSON.stringify(readFileSync('dispatch-rules.md','utf8')))
const entries=yaml.parse(process.argv.includes('--candidate')?candidate:real.split('# BEGIN dsh-pirten managed')[1],{customTags:[{tag:'tag:yaml.org,2002:js',resolve:x=>x}]})[0].insert
const preset=entries.find(e=>e.id==='preset-pirten-review')
assert.equal(entries[0].name,plugin.name)
assert.equal(preset.config.plugins.filter(e=>e.name===plugin.name&&e.config.scoped).length,1)
let count=0
for(const p of [preset,...preset.config.plugins,...preset.config.plugins.find(e=>e.id==='compaction').config]){
 if(!p.name.startsWith('@deepseek-ai/'))continue
 const m=await sdk(p.name.split('/')[1])
 const schema=m.Config??m.default?.Config
 if(schema){
   try{schema(p.config??{});count++}catch(e){throw Error(p.id+' '+e.message.slice(0,100))}
 }
}
console.log({configs:count})
