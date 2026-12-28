import {protectedPath} from './guard.mjs'
import {fail} from './safety.mjs'

// Capacity is the remaining allowance for additions, independent of the hard combined cap.
export function validateExpansion(oldTasks,newTasks,capacity,ordered=false){
 if(!Array.isArray(oldTasks)||!Array.isArray(newTasks)||!newTasks.length)
   fail('INVALID_TASK','请提供明确的已有计划和非空新增任务列表')
 if(!Number.isInteger(capacity)||capacity<1||capacity>32||newTasks.length>capacity||oldTasks.length+newTasks.length>32)
   fail('FANOUT','新增任务数超出本轮授权或总任务数超过 32')
 const tasks=new Set(),files=new Map(),directories=new Map()
 for(const item of [...oldTasks,...newTasks]){
   const task=item?.task,paths=item?.owned_files
   if(typeof task!=='string'||!task.trim()||task.length>8000||!Array.isArray(paths)||!paths.length||paths.length>48)
     fail('INVALID_TASK','任务正文或独占文件清单无效')
   const key=task.normalize('NFKC').toLowerCase().replace(/\s+/g,'')
   if(tasks.has(key))fail('TASK_DUPLICATE','已有计划和新增计划中的任务不得重复')
   tasks.add(key)
   for(const path of paths){
     if(typeof path!=='string'||path.length>180||!/^\w[\w.-]*(?:\/\w[\w.-]*)*$/.test(path)||protectedPath(path))
       fail('INVALID_TASK','独占文件必须是允许的仓库相对路径')
     const lower=path.toLowerCase()
     if(files.has(lower)&&(!ordered||files.get(lower)!==path)||directories.has(lower))fail('FILE_OVERLAP','独占文件与其他文件或目录重叠')
     for(let i=path.indexOf('/');i>=0;i=path.indexOf('/',i+1)){
       const dir=path.slice(0,i),folded=lower.slice(0,i)
       if(files.has(folded)||directories.has(folded)&&directories.get(folded)!==dir)
         fail('FILE_OVERLAP','独占文件的父目录与其他文件冲突或大小写不一致')
       directories.set(folded,dir)
     }
     files.set(lower,path)
   }
 }
 return true
}
