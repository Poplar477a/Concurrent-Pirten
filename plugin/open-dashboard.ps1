$ErrorActionPreference='Stop'
$url='http://127.0.0.1:18732/'
function Test-PirtenDashboard {
 try { return (Invoke-WebRequest -Uri $url -TimeoutSec 2 -UseBasicParsing).Content.Contains('<title>Pirten') } catch {return $false}
}
if(!(Test-PirtenDashboard)){
 Start-Process -FilePath (Get-Command node.exe).Source -ArgumentList ('"'+(Join-Path $PSScriptRoot 'dashboard.mjs')+'"') -WindowStyle Hidden
 for($i=0;$i -lt 15;$i++){Start-Sleep -Milliseconds 300;if(Test-PirtenDashboard){break}}
}
if(Test-PirtenDashboard){Start-Process -FilePath $url}else{throw 'Pirten dashboard unavailable'}
