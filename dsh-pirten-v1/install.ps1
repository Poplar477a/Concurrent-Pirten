#requires -Version 7
param([switch]$Uninstall)
$ErrorActionPreference='Stop'
$profileFile=Join-Path $HOME '.dsh/profiles/desktop/cordis.patch.yml'
$dest=Join-Path $HOME '.dsh/plugins/dsh-pirten'
$original=[IO.File]::ReadAllText($profileFile)
$pattern='(?ms)^# BEGIN dsh-pirten managed\r?\n.*?^# END dsh-pirten managed\r?\n?'
$clean=[regex]::Replace($original,$pattern,'')
if($clean -match 'mcp-pirten|serverName:\s*pirten\b'){throw 'Existing unmanaged Pirten entry'}
$next=$clean
if(!$Uninstall){
 $node=(Get-Command node.exe).Source
 $agentRules=[IO.File]::ReadAllText((Join-Path $PSScriptRoot 'dispatch-rules.md'))
 $preset=[IO.File]::ReadAllText((Join-Path $PSScriptRoot 'preset.yml')).Replace('__PIRTEN_RULES__',($agentRules | ConvertTo-Json -Compress))
 if($clean -match 'preset-pirten-review'){throw 'Unmanaged preset already exists'}
 $patch=[IO.File]::ReadAllText((Join-Path $PSScriptRoot 'cordis.patch.yml')).Replace('C:\Program Files\nodejs\node.exe',$node).Replace('F:\Test\dsh-pirten',$dest)
 if((Test-Path -LiteralPath $dest) -and !(Test-Path -LiteralPath "$dest/.managed")){throw 'Unmanaged plugin folder'}
 New-Item -ItemType Directory -Path $dest -Force | Out-Null
 New-Item -ItemType File -Path "$dest/.managed" -Force | Out-Null
 foreach($name in 'accounts.mjs','protect-profile.ps1','source-sync.mjs','source-sync.py','auto-review.mjs','scope.mjs','instructions.mjs','guard.mjs','dispatch-rules.md','server.mjs','core.mjs','worker.mjs','limits.mjs','isolation.mjs','isolated-run.ps1','slot.sh','prepare.py','probe.py','session_metrics.py','invoke.ps1','package.json','verify.mjs','pilot.json','dashboard.mjs','dashboard.html','view.js','open-dashboard.ps1'){
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination $dest -Force
 }
 $patch=$patch.TrimEnd()+[Environment]::NewLine+$preset
 [IO.File]::WriteAllText("$dest/cordis.patch.yml",$patch)
 & $node "$dest/verify.mjs"
 if($LASTEXITCODE -ne 0){throw 'MCP startup failed'}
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
$skill=Join-Path $HOME '.dsh/skills/parallel-codex-dispatch/SKILL.md'
$legacy=Join-Path $dest 'legacy-skill.md'
if(!$Uninstall){
 if((Test-Path -LiteralPath $skill) -and !(Test-Path -LiteralPath $legacy)){ Copy-Item -LiteralPath $skill -Destination $legacy }
 New-Item -ItemType Directory -Path (Split-Path -Parent $skill) -Force | Out-Null
 Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'SKILL.md') -Destination $skill -Force
}elseif((Test-Path -LiteralPath $legacy) -and (Test-Path -LiteralPath $skill) -and ((Get-FileHash -LiteralPath $skill).Hash -eq (Get-FileHash -LiteralPath (Join-Path $PSScriptRoot 'SKILL.md')).Hash)){
 Copy-Item -LiteralPath $legacy -Destination $skill -Force
}
$agents=Join-Path $HOME '.dsh/AGENTS.md'
$before=if(Test-Path -LiteralPath $agents){[IO.File]::ReadAllText($agents)}else{''}
$section='(?ms)^<!-- dsh-pirten:begin -->\r?\n.*?^<!-- dsh-pirten:end -->\r?\n?'
$after=[regex]::Replace($before,$section,'')
if(!$Uninstall){
 $rules=[IO.File]::ReadAllText((Join-Path $PSScriptRoot 'dispatch-rules.md'))
 $after=$after.TrimEnd()+[Environment]::NewLine+[Environment]::NewLine+'<!-- dsh-pirten:begin -->'+[Environment]::NewLine+$rules.TrimEnd()+[Environment]::NewLine+'<!-- dsh-pirten:end -->'+[Environment]::NewLine
}
if($after -cne $before){
 $stage="$agents.$([guid]::NewGuid()).tmp"
 [IO.File]::WriteAllText($stage,$after)
 if(Test-Path -LiteralPath $agents){
  if([IO.File]::ReadAllText($agents) -cne $before){throw 'DSH rules changed during installation'}
  [IO.File]::Replace($stage,$agents,"$agents.bak-pirten-$(Get-Date -Format yyyyMMddHHmmssfff)")
 }else{[IO.File]::Move($stage,$agents)}
}
Write-Output "Enabled $(!$Uninstall)"

