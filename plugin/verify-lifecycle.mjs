// Pass the local DSH Cordis entry point. This runs only in the test process.
import {pathToFileURL} from 'node:url'
import {resolve} from 'node:path'
import {monitor} from './supervision.mjs'
import assert from 'node:assert/strict'
const {Context}=await import(pathToFileURL(resolve(process.argv[2])))
const app=new Context()
let next=0,reads=0
const clock={setInterval(fn){next++;return fn},clearInterval(){next--}}
app.provide('agents',{list(){reads++;return []}})
for(let i=0;i<100;i++){
 let tick
 const f=app.plugin({name:'dsh-lifecycle-test',inject:['agents'],apply(ctx){
  monitor(ctx,()=>null,{...clock,setInterval(fn){tick=fn;return clock.setInterval(fn)}})
 }})
 await f
 assert.equal(next,1)
 tick()
 await f.dispose()
 assert.equal(next,0)
 tick()
}
assert.equal(reads,100)
console.log({reloads:100,activeObservers:next,reads})
