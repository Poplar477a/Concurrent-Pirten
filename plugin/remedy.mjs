import {externalRecovery,resumeLabel} from './coordinator.mjs'

// Operator entry point. No prompt, session directory or raw credentials accepted.
try{
 const [mode,batch,receipt,until,intent,...extra]=process.argv.slice(2)
 if(extra.length||!(mode==='inspect'&&!receipt&&!until&&!intent||
    mode==='resume'&&receipt&&until&&intent===resumeLabel))throw Error()
 const r=await externalRecovery(batch,mode==='resume'?{receipt,validUntil:Number(until),intent}:null)
 const view=r.ok?r:{ok:false,code:r.error?.code||'RECOVERY_BLOCKED'}
 console.log(JSON.stringify(view,null,2))
 if(!r.ok)process.exitCode=1
}catch(e){
 console.log(JSON.stringify({ok:false,code:e.code||'INVALID_RECOVERY_REQUEST'}))
 process.exitCode=1
}
