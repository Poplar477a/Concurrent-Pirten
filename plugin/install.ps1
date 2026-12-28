#requires -Version 7
param([switch]$Uninstall)
$ErrorActionPreference='Stop'
$profileFile=Join-Path $HOME '.dsh/profiles/desktop/cordis.patch.yml'
$dest=Join-Path $HOME '.dsh/plugins/dsh-pirten-native'
$original=[IO.File]::ReadAllText($profileFile)
$pattern='(?ms)^# BEGIN dsh-pirten managed\r?\n.*?^# END dsh-pirten managed\r?\n?'
$clean=[regex]::Replace($original,$pattern,'')
if($clean -match 'mcp-pirten|serverName:\s*pirten\b'){throw 'Existing unmanaged Pirten entry'}
# Remove only our own marker when updating/uninstalling. Preserve every other standard tool.
$clean=[regex]::Replace($clean,'(?m)^            disabled: true # dsh-pirten:subagent\r?\n','')
$next=$clean
if(!$Uninstall){
 $entry='(?m)^          - id: tool-subagent(?:-control|-fork)?\r?\n            name: ''@deepseek-ai/dsh-tool-subagent(?:-control)?''\r?\n(?!            disabled:)'
 $clean=[regex]::Replace($clean,$entry,{param($m) $m.Value+"            disabled: true # dsh-pirten:subagent"+[Environment]::NewLine})
 $node=(Get-Command node.exe).Source
 $agentRules=[IO.File]::ReadAllText((Join-Path $PSScriptRoot 'dispatch-rules.md'))
 $preset=[IO.File]::ReadAllText((Join-Path $PSScriptRoot 'preset.yml')).Replace('__PIRTEN_RULES__',($agentRules | ConvertTo-Json -Compress))
 if($clean -match 'preset-pirten-review|plugin-pirten-native|plugin-pirten-workspaces'){throw 'Unmanaged preset already exists'}
 $patch=[IO.File]::ReadAllText((Join-Path $PSScriptRoot 'cordis.patch.yml')).Replace('C:\Program Files\nodejs\node.exe',$node).Replace('F:\Test\dsh-pirten',$dest)
 if((Test-Path -LiteralPath $dest) -and !(Test-Path -LiteralPath "$dest/.managed")){throw 'Unmanaged plugin folder'}
 New-Item -ItemType Directory -Path $dest -Force | Out-Null
 New-Item -ItemType File -Path "$dest/.managed" -Force | Out-Null
 $modules=Join-Path $HOME '.dsh/profiles/desktop/node_modules/dsh-pirten-workspaces-v295'
 if((Test-Path -LiteralPath $modules) -and !(Test-Path -LiteralPath "$modules/.managed")){throw 'Unmanaged module'}
 New-Item -ItemType Directory -Path $modules -Force|Out-Null
 New-Item -ItemType File -Path "$modules/.managed" -Force|Out-Null
 foreach($name in 'native.mjs','remedy.mjs','transport.mjs','safety.mjs','zone.py','combine.py','coordinator.mjs','draft.mjs','recovery.mjs','rust-acceptance.mjs','baseline.mjs','baseline.py','continuity.mjs','handoff.mjs','verification.mjs','mediation.mjs','project-inspect.py','lifecycle.mjs','selfcheck.mjs','inherit.mjs','inherit.py','unstarted.mjs','stress.mjs','accounts.mjs','protect-profile.ps1','source-sync.mjs','source-sync.py','public_source.py','source-job.mjs','intent.mjs','ramp.mjs','parallel-intent.mjs','acceptance.mjs','supervision.mjs','bindings.mjs','toolchain.mjs','instructions.mjs','guard.mjs','dispatch-rules.md','core.mjs','worker.mjs','limits.mjs','isolation.mjs','isolated-run.ps1','slot.sh','budget.py','prepare.py','worker-AGENTS.md','worker-SKILL.md','second-pass.py','probe.py','session_metrics.py','package.json','dashboard.mjs','dashboard.html','view.js','open-dashboard.ps1'){
   Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination $dest -Force
 }
 $lib=Join-Path $dest 'node_modules'
 New-Item -ItemType Directory -Path $lib -Force|Out-Null
 if(!(Test-Path -LiteralPath "$lib/zod")){
   Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'node_modules/zod') -Destination "$lib/zod" -Recurse
 }
 foreach($name in 'package.json','native.mjs','supervision.mjs','bindings.mjs','parallel-intent.mjs','guard.mjs','safety.mjs'){Copy-Item -LiteralPath "$dest/$name" -Destination $modules -Force}
 $patch=$patch.TrimEnd()+[Environment]::NewLine+$preset
 [IO.File]::WriteAllText("$dest/cordis.patch.yml",$patch)
 Copy-Item -LiteralPath "$dest/cordis.patch.yml" -Destination $modules -Force
 & $node --check "$modules/native.mjs"
 if($LASTEXITCODE){throw 'Invalid native plugin'}
 Push-Location $dest
 try{
   & $node --input-type=module -e "import './coordinator.mjs'"
   if($LASTEXITCODE){throw 'Native runtime unavailable'}
 }finally{Pop-Location}
 $manifest=Join-Path $HOME '.dsh/profiles/desktop/package.json'
 $doc=Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json -AsHashtable
 if(!$doc.dependencies['dsh-pirten-workspaces-v295']){
   $old=@('dsh-pirten-native','dsh-pirten-workspaces','dsh-pirten-workspaces-v21','dsh-pirten-workspaces-v211','dsh-pirten-workspaces-v22','dsh-pirten-workspaces-v23','dsh-pirten-workspaces-v24','dsh-pirten-workspaces-v25','dsh-pirten-workspaces-v251','dsh-pirten-workspaces-v26','dsh-pirten-workspaces-v261','dsh-pirten-workspaces-v262','dsh-pirten-workspaces-v263','dsh-pirten-workspaces-v264','dsh-pirten-workspaces-v265','dsh-pirten-workspaces-v266','dsh-pirten-workspaces-v267','dsh-pirten-workspaces-v268','dsh-pirten-workspaces-v269','dsh-pirten-workspaces-v2610','dsh-pirten-workspaces-v2611','dsh-pirten-workspaces-v2612','dsh-pirten-workspaces-v2613','dsh-pirten-workspaces-v2614','dsh-pirten-workspaces-v2615','dsh-pirten-workspaces-v270','dsh-pirten-workspaces-v280','dsh-pirten-workspaces-v290','dsh-pirten-workspaces-v291','dsh-pirten-workspaces-v292','dsh-pirten-workspaces-v293','dsh-pirten-workspaces-v294') | Where-Object {$doc.dependencies[$_] -eq 'file:../../plugins/dsh-pirten-native'}
   foreach($legacy in $old){$doc.dependencies.Remove($legacy)}
   $doc.dependencies['dsh-pirten-workspaces-v295']='file:../../plugins/dsh-pirten-native'
   if($doc.dsh.profile.bundles){
     $doc.dsh.profile.bundles=@($doc.dsh.profile.bundles | ForEach-Object {if($_ -in $old){'dsh-pirten-workspaces-v295'}else{$_}} | Select-Object -Unique)
   }
   $stage=$manifest+'.'+[guid]::NewGuid()
   [IO.File]::WriteAllText($stage,($doc|ConvertTo-Json -Depth 40))
   [IO.File]::Replace($stage,$manifest,"$manifest.bak-pirten-$([guid]::NewGuid())")
 }
 $next=$clean.TrimEnd()+"`n# BEGIN dsh-pirten managed`n"+$patch.TrimEnd()+"`n# END dsh-pirten managed`n"
}
if($original -cne $next){
 $backup="$profileFile.bak-pirten-$(Get-Date -Format yyyyMMddHHmmssfff)"
 $tmp="$profileFile.$([guid]::NewGuid()).tmp"
 [IO.File]::WriteAllText($tmp,$next)
 if([IO.File]::ReadAllText($profileFile) -cne $original){throw 'Profile changed during installation'}
 [IO.File]::Replace($tmp,$profileFile,$backup)
 Write-Output "Backup $backup"
}

if(!$Uninstall){
 $agents=Join-Path $HOME '.dsh/AGENTS.md'
 if(Test-Path -LiteralPath $agents){
   $before=[IO.File]::ReadAllText($agents)
   $after=[regex]::Replace($before,'(?ms)^<!-- dsh-pirten:begin -->\r?\n.*?^<!-- dsh-pirten:end -->\r?\n?','')
   if($after -cne $before){
     $tmp=$agents+'.'+[guid]::NewGuid()
     [IO.File]::WriteAllText($tmp,$after)
     if([IO.File]::ReadAllText($agents) -cne $before){throw 'DSH rules changed'}
     [IO.File]::Replace($tmp,$agents,"$agents.bak-pirten-$([guid]::NewGuid())")
   }
 }
 $skill=Join-Path $HOME '.dsh/skills/parallel-codex-dispatch/SKILL.md'
 if((Test-Path -LiteralPath $skill) -and ([IO.File]::ReadAllText($skill) -match 'pirten MCP plugin|dsh-pirten-native|name: parallel-codex-dispatch')){
   Copy-Item -LiteralPath $skill -Destination "$skill.bak-$([guid]::NewGuid())"
   Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'SKILL.md') -Destination $skill -Force
 }
}
Write-Output "Native preset enabled: $(!$Uninstall)"
