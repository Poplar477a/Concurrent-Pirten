import {createHash} from 'node:crypto'
import {dispatch} from './coordinator.mjs'
const hash=s=>createHash('sha256').update(s).digest('hex')
const action=process.argv[2]||'status'
const request=action==='check'?'测试新版 DSH 插件隔离区，使用 Pirten gpt-6.3-astra 高推理强度，两个并发回归测试。':'检查回归测试'
const ctx={workspace:hash('dsh-pirten-native/regression/v2'),session:hash('dsh-pirten-native/regression/v2/'+(process.argv[3]||'1')),request,turn:1,action,args:{}}
const response=await dispatch(ctx)
console.log(JSON.stringify(response))
