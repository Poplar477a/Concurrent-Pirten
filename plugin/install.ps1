#requires -Version 7
param([switch]$Uninstall)
$ErrorActionPreference='Stop'
$profileFile=Join-Path $HOME '.dsh/profiles/desktop/cordis.patch.yml'
$dest=Join-Path $HOME '.dsh/plugins/dsh-pirten-native'
$original=[IO.File]::ReadAllText($profileFile)
$pattern='(?ms)^# BEGIN dsh-pirten managed\r?\n.*?^# END dsh-pirten managed\r?\n?'
$clean=[regex]::Replace($original,$pattern,'')
# A freshly initialized DSH profile has a standalone empty YAML sequence.
# Restore it on uninstall if the user hasn't added any entries in the meantime.
$emptyMarker='# dsh-pirten:empty-sequence'
if($original.Contains($emptyMarker) -and $clean -notmatch '(?m)^[ \t]*[^ \t#\r\n]'){
 $clean=$clean.TrimEnd()+[Environment]::NewLine+'[]'+[Environment]::NewLine
}
if($clean -match 'mcp-pirten|serverName:\s*pirten\b'){throw 'Existing unmanaged Pirten entry'}
# Remove only our own marker when updating/uninstalling. Preserve every other standard tool.
$clean=[regex]::Replace($clean,'(?m)^            disabled: true # dsh-pirten:subagent\r?\n','')
$next=$clean
if(!$Uninstall){
 $entry='(?m)^          - id: tool-subagent(?:-control|-fork)?\r?\n            name: ''@deepseek-ai/dsh-tool-subagent(?:-control)?''\r?\n(?!            disabled:)'
 $clean=[regex]::Replace($clean,$entry,{param($m) $m.Value+"            disabled: true # dsh-pirten:subagent"+[Environment]::NewLine})
 $node=(Get-Command node.exe).Source
 $nodeVersion=(& $node --version).Trim()
 if($LASTEXITCODE -ne 0 -or $nodeVersion -notmatch '^v(\d+)\.(\d+)\.'){throw 'Node.js unavailable'}
 if([int]$Matches[1] -lt 22 -or ([int]$Matches[1] -eq 22 -and [int]$Matches[2] -lt 5)){throw 'Node.js >= 22.5 required for node:sqlite'}
 $agentRules=[IO.File]::ReadAllText((Join-Path $PSScriptRoot 'dispatch-rules.md'))
 $preset=[IO.File]::ReadAllText((Join-Path $PSScriptRoot 'preset.yml')).Replace('__PIRTEN_RULES__',($agentRules | ConvertTo-Json -Compress))
 # Only migrate direct children of top-level insert lists.
 $root=[regex]::Match($clean,'(?m)^ *(?=- )').Value
 $insert="(?ms)^(?<header>${root}- +insert:[ \t]*\r?\n)(?<items>.*?)(?=^${root}[^ \t#\r\n]|\z)"
 $clean=[regex]::Replace($clean,$insert,{param($block)
   $items=$block.Groups['items'].Value
   if($items -cnotmatch '\A(?:[ \t]*(?:#[^\r\n]*)?\r?\n)*( +)- '){return $block.Value}
   $indent=$Matches[1]
   $legacy="(?m)^${indent}- id:[ \t]+plugin-pirten-workspaces-280[ \t]*\r?\n"+
           "${indent}  name:[ \t]+dsh-pirten-workspaces-v295[ \t]*(?:\r?\n|\z)"
   # Leave entries with extra fields for the unmanaged guard.
   $legacy+="(?!(?:[ \t]*(?:#[^\r\n]*)?\r?\n)*${indent} +[^ \t#\r\n])"
   $remaining=[regex]::Replace($items,$legacy,'')
   if($remaining -ceq $items){return $block.Value}
   # Drop the header only if no items remain. Preserve comments and blank lines.
   if($remaining -match '(?m)^[ \t]*[^ \t#\r\n]'){return $block.Groups['header'].Value+$remaining}
   return $remaining
 })
 if($clean -match 'preset-pirten-review|plugin-pirten-native|plugin-pirten-workspaces'){throw 'Unmanaged preset already exists'}
 $patch=[IO.File]::ReadAllText((Join-Path $PSScriptRoot 'cordis.patch.yml'))
 $emptySequence='(?m)^[ \t]*\[[ \t]*\][ \t]*\r?$'
 if($clean -match $emptySequence -and [regex]::Replace($clean,$emptySequence,'') -notmatch '(?m)^[ \t]*[^ \t#\r\n]'){
   $clean=[regex]::Replace($clean,$emptySequence,'')
   $patch=$emptyMarker+[Environment]::NewLine+$patch
 }
 if((Test-Path -LiteralPath $dest) -and !(Test-Path -LiteralPath "$dest/.managed")){throw 'Unmanaged plugin folder'}
 New-Item -ItemType Directory -Path $dest -Force | Out-Null
 New-Item -ItemType File -Path "$dest/.managed" -Force | Out-Null
 $modules=Join-Path $HOME '.dsh/profiles/desktop/node_modules/dsh-pirten-workspaces-v297'
 if((Test-Path -LiteralPath $modules) -and !(Test-Path -LiteralPath "$modules/.managed")){throw 'Unmanaged module'}
 New-Item -ItemType Directory -Path $modules -Force|Out-Null
 New-Item -ItemType File -Path "$modules/.managed" -Force|Out-Null
 foreach($name in 'error-view.mjs','workspace-export.mjs','workspace_export.py','native.mjs','remedy.mjs','emergency.mjs','retention.mjs','session-policy.mjs','session-policy.json','retention-store.py','sidecar.mjs','emergency-run.ps1','transport.mjs','safety.mjs','zone.py','combine.py','coordinator.mjs','state.mjs','draft.mjs','recovery.mjs','rust-acceptance.mjs','baseline.mjs','baseline.py','continuity.mjs','handoff.mjs','verification.mjs','mediation.mjs','project-inspect.py','project-check.py','network-check.py','lifecycle.mjs','selfcheck.mjs','inherit.mjs','inherit.py','unstarted.mjs','stress.mjs','accounts.mjs','profile.mjs','protect-profile.ps1','source-sync.mjs','source-sync.py','public_source.py','source-job.mjs','intent.mjs','ramp.mjs','parallel-intent.mjs','acceptance.mjs','supervision.mjs','bindings.mjs','toolchain.mjs','instructions.mjs','guard.mjs','dispatch-rules.md','core.mjs','worker.mjs','limits.mjs','isolation.mjs','isolated-run.ps1','slot.sh','budget.py','prepare.py','worker-AGENTS.md','worker-SKILL.md','second-pass.py','probe.py','provider_error.py','content_safety.py','session_metrics.py','LICENSE','package.json','dashboard.mjs','panel-http.mjs','safe-text.mjs','operators.mjs','dashboard.html','view.js','open-dashboard.ps1'){
   Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination $dest -Force
 }
 $lib=Join-Path $dest 'node_modules'
 New-Item -ItemType Directory -Path $lib -Force|Out-Null
 if(!(Test-Path -LiteralPath "$lib/zod")){
   Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'node_modules/zod') -Destination "$lib/zod" -Recurse
 }
 foreach($name in 'package.json','LICENSE','native.mjs','supervision.mjs','bindings.mjs','parallel-intent.mjs','guard.mjs','safety.mjs'){Copy-Item -LiteralPath "$dest/$name" -Destination $modules -Force}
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
 if(!$doc.dependencies['dsh-pirten-workspaces-v297']){
   $old=@($doc.dependencies.Keys | Where-Object {$_ -match '^dsh-pirten(?:-native|-workspaces(?:-v[0-9]+)?)$' -and $doc.dependencies[$_] -eq 'file:../../plugins/dsh-pirten-native'})
   foreach($legacy in $old){$doc.dependencies.Remove($legacy)}
   $doc.dependencies['dsh-pirten-workspaces-v297']='file:../../plugins/dsh-pirten-native'
   if($doc.dsh.profile.bundles){
     $doc.dsh.profile.bundles=@($doc.dsh.profile.bundles | ForEach-Object {if($_ -in $old){'dsh-pirten-workspaces-v297'}else{$_}} | Select-Object -Unique)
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
