#requires -Version 7
param([ValidatePattern('^[a-f0-9]{64}$')][string]$ContainerId,
      [ValidatePattern('^p[a-f0-9]{15}$')][string]$WorkspaceKey,
      [ValidatePattern('^[a-z][a-z0-9_-]{0,31}$')][string]$Slot,
      [ValidatePattern('^(original|developer|p[0-9a-f]{32})$')][string]$Account,
      [ValidateSet('free','ws')][string]$Provider,
      [ValidatePattern('^[a-f0-9]{32}$')][string]$RunId)
$ErrorActionPreference='Stop'
$base=Join-Path $HOME '.dsh/state/pirten'
if(!$Account -or !$Provider){throw 'Missing profile'}
if($Account -ceq 'original'){$file='E:/pirten-box-runtime/.secrets/pirten-pirten.dpapi'}
elseif($Account -ceq 'developer'){$file=Join-Path $base 'developer-v1.dpapi'}
else{$file=Join-Path $base "$Account.dpapi"}
if($Account -cmatch '^p[0-9a-f]{32}$'){
 $policy=ConvertFrom-Json -InputObject ([IO.File]::ReadAllText((Join-Path $base 'limits.json')))
 $items=@($policy.accounts | Where-Object { $_.id -ceq $Account })
 if($items.Count -ne 1 -or $items[0].provider -cne $Provider){throw 'Profile unavailable'}
 if($items[0].storage -ceq 'temporary' -and [long]$items[0].expiresAt -le [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()){throw 'Profile expired'}
}
$secret=ConvertTo-SecureString -String ([IO.File]::ReadAllText($file).Trim())
$ptr=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
try {
 $plain=([Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)).Trim()
 if($Account -ceq 'original'){$pair=@($plain,'')}else{$pair=ConvertFrom-Json -InputObject $plain}
 if($pair.Count -ne 2 -or !$pair[0] -or ([bool]$pair[1] -ne ($Provider -eq 'ws'))){throw 'Profile unavailable'}
 $env:PIRTEN_API_KEY=$pair[0]
 $extra=@()
 if($Provider -eq 'ws'){$env:PIRTEN_ACTOR=$pair[1];$extra=@('-e','PIRTEN_ACTOR')}
 $work="/workspace-wt/$WorkspaceKey/$Slot"
 $tmp="/tmp/wt-$WorkspaceKey-$Slot"
 $homeDir="/root/.codex-wt/$WorkspaceKey-$Slot"
 # Do not use sh -e: the runner records the real exit code even when codex fails.
 & docker.exe exec -d -w $work -e PIRTEN_API_KEY @extra -e "PIRTEN_SLOT=$Slot" -e "CODEX_HOME=$homeDir" -e "TMPDIR=$tmp" -e 'HOME=/root' -e 'OMP_NUM_THREADS=1' -e 'OPENBLAS_NUM_THREADS=1' $ContainerId sh "$tmp/emergency-$RunId.sh"
 exit $LASTEXITCODE
} finally {
 [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
 $secret.Dispose()
 Remove-Item Env:PIRTEN_ACTOR -ErrorAction SilentlyContinue
 Remove-Item Env:PIRTEN_API_KEY -ErrorAction SilentlyContinue
}
