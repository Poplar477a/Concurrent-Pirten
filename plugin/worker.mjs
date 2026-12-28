import {work,digest} from './core.mjs'
import {loadPlan} from './isolation.mjs'
const id=process.argv[2]
if(/^[a-f0-9]{64}$/.test(id)){
 const result=await work(id)
 if(result?.status){
   const plan=await loadPlan(id)
   const phase=plan.scope?.phase
   if(['pilot','main'].includes(phase?.stage)&&plan.scope.native&&digest(plan.w,plan.head,plan.scope)===id){
     // Re-enter the workspace mutex for publication. The final arriving worker checks both batches.
     const {dispatch}=await import('./coordinator.mjs')
     await dispatch({workspace:phase.workspace,session:phase.session,turn:phase.turn,request:'',action:'status'})
   }
 }
}
