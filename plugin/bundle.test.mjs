import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {fileURLToPath} from 'node:url'
import {dirname,join} from 'node:path'

const here=dirname(fileURLToPath(import.meta.url))
const read=name=>fs.readFileSync(join(here,name),'utf8')

test('bundle YAML keeps required spaces and references the packaged plugin',()=>{
 const preset=read('preset.yml')
 const bad=preset.split(/\r?\n/).filter(line=>/^\s*(?:-\s+)?[a-z][a-z0-9_-]*:\S/.test(line))
 assert.deepEqual(bad,[],'mapping values need a space after the colon: '+bad.join(' | '))
 assert(preset.includes('__PIRTEN_RULES__'))
 const patch=read('cordis.patch.yml')
 const pkg=JSON.parse(read('package.json'))
 assert.match(patch,/^ *- id: plugin-pirten-workspaces-v297\r?$/m)
 assert(!patch.includes('plugin-pirten-workspaces-280'))
 assert(patch.includes('dsh-pirten-workspaces-v297'))
 assert(pkg.name.includes('v297'))
 assert(pkg.engines?.node,'package.json must declare the Node floor for node:sqlite')
})

test('installer migrates the legacy registration before rejecting unmanaged plugins',()=>{
 const installer=read('install.ps1')
 const guard=installer.indexOf('preset-pirten-review|plugin-pirten-native|plugin-pirten-workspaces')
 assert(guard>=0,'unmanaged plugin guard missing')
 const migration=installer.slice(0,guard)
 assert(migration.includes('plugin-pirten-workspaces-280'))
 assert(migration.includes('dsh-pirten-workspaces-v295'))
})

test('installer copy list closes every local import of runtime modules',()=>{
 const installer=read('install.ps1')
 const block=installer.match(/foreach\(\$name in ([^)]*)\)\{/)
 assert(block,'copy list not found')
 const copied=new Set(Array.from(block[1].matchAll(/'([^']+)'/g),match=>match[1]))
 for(const required of ['emergency.mjs','emergency-run.ps1','dashboard.mjs','dashboard.html','view.js','remedy.mjs','coordinator.mjs','budget.py','worker-AGENTS.md','error-view.mjs','workspace-export.mjs','workspace_export.py'])assert(copied.has(required),required)
 const missing=[]
 for(const name of copied){
  if(!name.endsWith('.mjs'))continue
  const source=read(name)
  for(const match of source.matchAll(/from ['"]\.\/([^'"]+)['"]|import\(['"]\.\/([^'"]+)['"]\)|new URL\(['"]\.\/([^'"]+)['"]/g)){
   const target=match[1]||match[2]||match[3]
   if(!copied.has(target))missing.push(name+' -> '+target)
  }
 }
 assert.deepEqual([...new Set(missing)],[],'runtime imports missing from installer: '+missing.join(', '))
})

test('native and installer use the current Node runtime and bounded diagnostics',()=>{
 const native=read('native.mjs')
 assert(!native.includes('Program Files\\\\nodejs'),'native.mjs must not hardcode Program Files node')
 assert(native.includes('process.execPath'))
 assert(native.includes('dashboard.log'))
 const installer=read('install.ps1')
 assert(!installer.includes("Replace('C:\\Program Files\\nodejs\\node.exe'"))
 assert(installer.includes('Node.js >= 22.5 required for node:sqlite'))
 assert(installer.includes("'^dsh-pirten(?:-native|-workspaces(?:-v[0-9]+)?)$'"))
 const pkg=JSON.parse(read('package.json'))
 assert(pkg.scripts.check&&pkg.scripts.check.includes('node --check'))
})

test('shared public_source.py copies stay byte-identical',()=>{
 const a=fs.readFileSync(new URL('../codex/plugins/pirten/scripts/public_source.py',import.meta.url))
 const b=fs.readFileSync(new URL('../plugin/public_source.py',import.meta.url))
 assert(a.equals(b),'plugin/public_source.py and codex copy drifted')
})
