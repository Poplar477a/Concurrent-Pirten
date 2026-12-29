#requires -Version 7
# Receive fields via stdin only. Never interpret script text or return credential data.
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
try {
 $data=ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
 $base=Join-Path $HOME '.dsh/state/pirten'
 New-Item -ItemType Directory -Path $base -Force | Out-Null
 $key=$data.key
 $actor=$data.actor
 if($key -cnotmatch '^[A-Za-z0-9._-]{12,512}$' -or $actor -cnotmatch '^[A-Za-z0-9._+ /=-]{0,4096}$'){throw 'format'}
 foreach($id in $data.ids){
  if($id -ceq 'original'){$file='E:/pirten-box-runtime/.secrets/pirten-pirten.dpapi'}
  elseif($id -ceq 'developer'){$file=Join-Path $base 'developer-v1.dpapi'}
  elseif($id -cmatch '^p[0-9a-f]{32}$'){$file=Join-Path $base "$id.dpapi"}
  else{throw 'profile'}
  if(!(Test-Path -LiteralPath $file -PathType Leaf)){continue}
  $sec=ConvertTo-SecureString ([IO.File]::ReadAllText($file).Trim())
  $ptr=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
  try{
   $plain=[Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
   if($id -ceq 'original'){$pair=@($plain.Trim(),'')}else{$pair=ConvertFrom-Json -InputObject $plain}
   if($key -ceq $pair[0]){
    if($actor -cne $pair[1]){throw 'conflicting profile'}
    [Console]::Write($id)
    exit 0
   }
  }finally{[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr);$sec.Dispose()}
 }
 $newId=$data.newId
 if($newId -cnotmatch '^p[0-9a-f]{32}$'){throw 'id'}
 $value=ConvertTo-Json -Compress -InputObject @($key,$actor)
 $secure=ConvertTo-SecureString -String $value -AsPlainText -Force
 try{$bytes=[Text.Encoding]::UTF8.GetBytes((ConvertFrom-SecureString $secure))}finally{$secure.Dispose()}
 $stream=[IO.File]::Open((Join-Path $base "$newId.dpapi"),[IO.FileMode]::CreateNew)
 try{$stream.Write($bytes)}finally{$stream.Dispose()}
 [Console]::Write($newId)
}catch{exit 1}
