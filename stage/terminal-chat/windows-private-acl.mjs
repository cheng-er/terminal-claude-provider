import path from 'node:path';
import {execFileSync} from 'node:child_process';

const fail=code=>Object.assign(Error(code),{code});

const aclPreamble=String.raw`
$ErrorActionPreference='Stop'
[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$v=[Console]::In.ReadToEnd() | ConvertFrom-Json
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
function CheckPath([string]$p){
 $at=$p
 while($at){
  if([IO.File]::Exists($at) -or [IO.Directory]::Exists($at)){
   if(([IO.File]::GetAttributes($at) -band [IO.FileAttributes]::ReparsePoint) -ne 0){throw 'MCP_PRIVATE_PATH_INVALID'}
  }
  $next=[IO.Path]::GetDirectoryName($at);if($next -eq $at){break};$at=$next
 }
}
function Security([bool]$directory){
 if($directory){$s=[Security.AccessControl.DirectorySecurity]::new();$inherit=[Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit'}
 else{$s=[Security.AccessControl.FileSecurity]::new();$inherit=[Security.AccessControl.InheritanceFlags]::None}
 $s.SetOwner($sid);$s.SetAccessRuleProtection($true,$false)
 $rule=[Security.AccessControl.FileSystemAccessRule]::new($sid,[Security.AccessControl.FileSystemRights]::FullControl,$inherit,[Security.AccessControl.PropagationFlags]::None,[Security.AccessControl.AccessControlType]::Allow)
 $s.AddAccessRule($rule);return $s
}
function Verify([string]$p,[bool]$directory){
 CheckPath $p
 if($directory){$s=[IO.Directory]::GetAccessControl($p);$inherit=[Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit'}
 else{$s=[IO.File]::GetAccessControl($p);$inherit=[Security.AccessControl.InheritanceFlags]::None}
 $rules=@($s.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
 $raw=[Security.AccessControl.RawSecurityDescriptor]::new($s.GetSecurityDescriptorBinaryForm(),0)
 if($s.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value -or !$s.AreAccessRulesProtected -or
    $rules.Count -ne 1 -or $null -eq $raw.DiscretionaryAcl -or $raw.DiscretionaryAcl.Count -ne 1){throw 'MCP_PRIVATE_ACL_FAILED'}
 $r=$rules[0]
 if($r.IdentityReference.Value -ne $sid.Value -or $r.IsInherited -or $r.AccessControlType -ne 'Allow' -or
    $r.FileSystemRights -ne [Security.AccessControl.FileSystemRights]::FullControl -or $r.InheritanceFlags -ne $inherit -or
    $r.PropagationFlags -ne [Security.AccessControl.PropagationFlags]::None){throw 'MCP_PRIVATE_ACL_FAILED'}
 $sddl=$s.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::All)
 return $sddl
}
function EnsureDir([string]$p){if(![IO.Directory]::Exists($p)){[void][IO.Directory]::CreateDirectory($p,(Security $true))}}
function DeleteVerified([string]$p){if([IO.File]::Exists($p)){[void](Verify $p $false);[IO.File]::Delete($p)}}
CheckPath $v.root
if($v.operation -eq 'init'){EnsureDir $v.root;@{sid=$sid.Value;sddl=(Verify $v.root $true)} | ConvertTo-Json -Compress;exit}
if($v.init){EnsureDir $v.root}
$rootProof=Verify $v.root $true`;
const directAclOperations=String.raw`
$folder=[IO.Path]::Combine($v.root,$v.id)
if($v.operation -like 'direct-*'){
 CheckPath $folder
 if($v.operation -eq 'direct-write'){EnsureDir $folder}
 [void](Verify $folder $true)
 if($v.sweepPrefix){
  $keep=@{};foreach($k in @($v.keepNames)){if($k){$keep[[string]$k]=$true}}
  $rx='^([a-f0-9]{64}-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}[.]json)(?:[.]pending)?$'
  foreach($existing in [IO.Directory]::GetFiles($folder)){
   $bn=[IO.Path]::GetFileName($existing)
   if($bn.StartsWith([string]$v.sweepPrefix,[StringComparison]::Ordinal) -and $bn -cmatch $rx -and !$keep.ContainsKey($Matches[1])){
    CheckPath $existing;DeleteVerified $existing
   }
  }
 }
 if($v.operation -eq 'direct-list'){
  @{names=@([IO.Directory]::GetFiles($folder) | ForEach-Object {[IO.Path]::GetFileName($_)})} | ConvertTo-Json -Compress;exit
 }
 if($v.operation -eq 'direct-sweep'){
  $failed=0
  foreach($name in $v.names){
   try{$obsolete=[IO.Path]::Combine($folder,$name);CheckPath $obsolete;DeleteVerified $obsolete}catch{$failed++}
  }
  @{failed=$failed} | ConvertTo-Json -Compress;exit
 }
 $file=[IO.Path]::Combine($folder,$v.name);CheckPath $file
 if($v.operation -eq 'direct-write'){
  $temp=[IO.Path]::Combine($folder,$v.temp);CheckPath $temp
  $stream=[IO.FileStream]::new($temp,[IO.FileMode]::CreateNew,[Security.AccessControl.FileSystemRights]::FullControl,[IO.FileShare]::Read,4096,[IO.FileOptions]::WriteThrough,(Security $false))
  try{
   try{
    [void](Verify $temp $false)
    $bytes=[Text.Encoding]::UTF8.GetBytes([string]$v.content)
    $stream.Write($bytes,0,$bytes.Length);$stream.Flush($true)
   }finally{$stream.Dispose()}
   [void](Verify $folder $true);[IO.File]::Move($temp,$file)
  }finally{DeleteVerified $temp}
 }
 if($v.operation -eq 'direct-remove'){DeleteVerified $file;@{ok=$true} | ConvertTo-Json -Compress;exit}
 [void](Verify $file $false)
 $stream=[IO.FileStream]::new($file,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
 try{
  $hasher=[Security.Cryptography.SHA256]::Create()
  try{$hash=[BitConverter]::ToString($hasher.ComputeHash($stream)).Replace('-','').ToLowerInvariant()}finally{$hasher.Dispose()}
 }finally{$stream.Dispose()}
 @{sha256=$hash} | ConvertTo-Json -Compress;exit
}`;

const aclScript=aclPreamble+directAclOperations+"\n";
export function windowsAcl(input,{deadline}={}){
 if(process.platform!=='win32')throw fail('MCP_PRIVATE_PLATFORM_UNSUPPORTED');
 const remaining=deadline===undefined?15000:deadline-Date.now();
 if(remaining<=0)throw fail('MCP_LAUNCH_LEASE_TIMEOUT',{reason:'STORE_DEADLINE'});
 const timeout=Math.max(1,Math.min(15000,remaining)),executable=path.join(process.env.SystemRoot??'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
 try{
  return JSON.parse(execFileSync(executable,['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(aclScript,'utf16le').toString('base64')],{input:JSON.stringify(input),encoding:'utf8',windowsHide:true,maxBuffer:4194304,timeout,stdio:['pipe','pipe','pipe']}));
 }catch(e){
  if(deadline!==undefined&&(e.code==='ETIMEDOUT'||e.signal))throw fail('MCP_LAUNCH_LEASE_TIMEOUT',{reason:'STORE_TIMEOUT',cause:{code:e.code,status:e.status,signal:e.signal}});
  const code=String(e.stderr??'').match(/MCP_PRIVATE_(?:PATH_INVALID|CORRUPT|ACL_FAILED)/)?.[0]??'MCP_PRIVATE_ACL_FAILED',error=fail(code);error.cause={code:e.code,status:e.status,signal:e.signal};throw error;
 }
}
