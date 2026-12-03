import fs from 'node:fs';
import {execFile, execFileSync} from 'node:child_process';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import type {PluginServerContext} from '@getpaseo/plugin/server';
import {isWindowsAbsolutePath} from '../shared/settings-contract.ts';
import {
  setupInitializeRpc, setupPreviewRpc, SetupInitializeDataSchema, SetupInitializeInputSchema, SetupInitializeResultSchema, SetupPreviewResultSchema,
  type SetupIssueCode, type SetupErrorCode, type SetupInitializeInput, type SetupInitializeResult, type SetupPreviewResult,
} from '../shared/setup-contract.ts';
import {registerAction, registerReadModel} from './diagnostic-outlet.ts';
import {isInsideRoot, ordinaryFileStat, ordinaryDirStat, readOrdinaryFdBytes, readOrdinaryJson} from './fs-read.mjs';
import {assertNoReparsePoint} from './trusted-path.mjs';
import {readClaudeFileVersionNode, readClaudePackageVersion} from './claude-version.mjs';
import type {resolveTrustedRuntimeInfo} from './trusted-bootstrap.ts';

type ResolveInfo = typeof resolveTrustedRuntimeInfo;
type Trusted = NonNullable<ReturnType<ResolveInfo>['trusted']>;
type Deps = {platform?: NodeJS.Platform; portAvailable?: (port: number) => Promise<boolean> | boolean; resolveInfo?: ResolveInfo};
const defaultPort = 18468;
const defaultDaemon = 'ws://127.0.0.1:6767/ws';
const lockStaleMs = 30_000;
const lockRecordMaxBytes = 4096;
const messages: Record<SetupErrorCode, string> = {
  UNSUPPORTED_PLATFORM: 'Terminal Claude currently supports Windows only.', ALREADY_INITIALIZED: 'Already initialized.',
  CLAUDE_NOT_FOUND: 'Select the Claude executable.', CLAUDE_PATH_INVALID: 'Select an ordinary Claude executable outside protected directories.',
  PASEO_ROOT_NOT_FOUND: 'Select the directory containing Paseo.exe.', PASEO_CLI_NOT_FOUND: 'Paseo CLI was not found in the installation.',
  DATA_DIR_UNAVAILABLE: 'The setup data directory is unavailable.', DAEMON_URL_INVALID: 'Configure a valid loopback daemon listener.',
  HOOK_PORT_UNAVAILABLE: 'Choose an available loopback port.', WRITE_FAILED: 'Unable to save and verify the runtime configuration.',
  TYPE: 'Invalid input.', PROBE_FAILED: 'Unable to read the setup configuration.', unknown: 'Unknown error.',
};
const failure = (code: SetupErrorCode) => ({ok: false as const, error: {code, message: messages[code]}});
const isWindows = (deps: Deps) => (deps.platform ?? process.platform) === 'win32';
const batchSafePath = (file: string) => !/[!%]/.test(file);

function systemPowerShell(): string {
  const system = process.env.SystemRoot;
  if (!system || !isWindowsAbsolutePath(system)) throw Error('PROBE_FAILED');
  return path.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

async function selectPort(selected: number | undefined, test?: Deps['portAvailable']): Promise<number | null> {
  const first = selected ?? defaultPort, last = selected ?? defaultPort + 100;
  if (test) {
    for (let port = first; port <= last; port++) if (await test(port)) return port;
    return null;
  }
  const command = `
$ErrorActionPreference = 'Stop'
foreach ($port in ${first}..${last}) {
  $socket = [Net.Sockets.Socket]::new('InterNetwork', 'Stream', 'Tcp')
  try {
    $socket.ExclusiveAddressUse = $true
    $socket.Bind([Net.IPEndPoint]::new([Net.IPAddress]::Loopback, $port))
    [Console]::Write($port)
    break
  } catch [Net.Sockets.SocketException] {
    if ($_.Exception.SocketErrorCode -notin 'AddressAlreadyInUse','AccessDenied') { throw }
  } finally { $socket.Dispose() }
}`;
  return new Promise((resolve, reject) => {
    execFile(systemPowerShell(), ['-NoProfile', '-NonInteractive', '-Command', command], {windowsHide: true, timeout: 10000},
      (error, stdout) => {
        if (error) { reject(error); return; }
        const port = Number(stdout);
        resolve(Number.isInteger(port) && port >= first && port <= last ? port : null);
      });
  });
}

function detectDaemon(home: string): string | null {
  try {
    const record = readOrdinaryJson(path.join(home, 'config.json'), {optional: true, maxBytes: 1024 * 1024});
    const listen: unknown = record?.value?.daemon?.listen;
    if (listen === undefined) return defaultDaemon;
    const match = typeof listen === 'string' && /^(127\.0\.0\.1|localhost|\[::1\]):([0-9]{1,5})$/i.exec(listen);
    return match && +match[2] > 0 && +match[2] <= 65535 ? 'ws://' + match[1] + ':' + Number(match[2]) + '/ws' : null;
  } catch { return null; }
}

function ordinaryFile(file: string): boolean {
  try { ordinaryFileStat(file); return true; } catch { return false; }
}

function validClaude(file: string): boolean {
  if (!isWindowsAbsolutePath(file) || path.extname(file).toLowerCase() !== '.exe') return false;
  try {
    const stat = ordinaryFileStat(file, {allowHardlink: true, bigint: true});
    if (!stat) return false;
    assertNoReparsePoint(file);
    if (stat.nlink === 1n) return true;
    if (stat.nlink !== 2n || !/[\\/]@anthropic-ai[\\/]claude-code[\\/]bin[\\/]claude\.exe$/i.test(file)) return false;
    const packageRoot = path.dirname(path.dirname(file));
    const sibling = path.join(packageRoot, 'node_modules', '@anthropic-ai', 'claude-code-win32-x64', 'claude.exe');
    const pair = ordinaryFileStat(sibling, {allowHardlink: true, bigint: true});
    assertNoReparsePoint(sibling);
    return pair?.nlink === 2n && stat.ino !== 0n && pair.ino === stat.ino && pair.dev === stat.dev;
  } catch { return false; }
}

function claudeCandidates(excluded: string[]): string[] {
  const env = process.env;
  const entries = (env.PATH ?? '').split(path.delimiter).map(value => value.trim().replace(/^"(.*)"$/, '$1'));
  if (env.USERPROFILE) entries.push(path.join(env.USERPROFILE, '.local', 'bin'));
  if (env.LOCALAPPDATA) entries.push(path.join(env.LOCALAPPDATA, 'Programs', 'claude-code'));
  const npm = env.APPDATA && path.join(env.APPDATA, 'npm');
  if (npm) entries.push(npm);
  const results = new Map<string, string>();
  const packaged = path.join('node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
  for (const dir of new Set(entries.filter(isWindowsAbsolutePath))) {
    const files = [path.join(dir, 'claude.exe')];
    if (['claude.cmd', 'claude.bat', 'claude'].some(name => ordinaryFile(path.join(dir, name)))) {
      files.push(path.join(dir, 'bin', 'claude.exe'), path.join(dir, packaged));
    } else if (dir === npm) files.push(path.join(dir, packaged));
    for (const file of files) {
      if (!excluded.some(root => isInsideRoot(root, file)) && validClaude(file)) results.set(file.toLowerCase(), file);
      if (results.size === 8) return [...results.values()];
    }
  }
  return [...results.values()];
}

function version(file: string | null): string | null {
  return file ? readClaudeFileVersionNode(file) ?? readClaudePackageVersion(file) : null;
}

function checkedDirectory(dir: string): void {
  if (!ordinaryDirStat(dir, {walkAncestors: true})) throw Error('DATA_DIR_UNAVAILABLE');
  assertNoReparsePoint(dir);
}

function sameFile(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
  return left.ino !== 0n && left.ino === right.ino && left.dev === right.dev && left.birthtimeNs === right.birthtimeNs;
}

function unchangedFile(before: fs.BigIntStats, after: fs.BigIntStats): boolean {
  return sameFile(before, after) && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs && before.size === after.size;
}

function checkedLock(dataDir: string, lock: string): fs.BigIntStats {
  checkedDirectory(dataDir);
  try { assertNoReparsePoint(lock); } catch (error) {
    if (error instanceof Error && error.message === 'TRUSTED_ROOTS_LINK') fs.lstatSync(lock);
    throw error;
  }
  const stat = fs.lstatSync(lock, {bigint: true});
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.ino === 0n) throw Error('WRITE_FAILED');
  return stat;
}

function lockProcess(lock: string, stat: fs.BigIntStats): {pid: number; createdAt: string | null} | null {
  if (stat.size > BigInt(lockRecordMaxBytes)) return null;
  const record = readOrdinaryFdBytes(lock, {maxBytes: lockRecordMaxBytes});
  if (!record) throw Error('WRITE_FAILED');
  let value: unknown;
  try { value = JSON.parse(record.bytes.toString('utf8')); } catch { return null; }
  if (!value || typeof value !== 'object' || !('pid' in value) || typeof value.pid !== 'number') return null;
  if (!Number.isInteger(value.pid) || value.pid <= 0 || value.pid > 0x7fffffff) return null;
  return {pid: value.pid, createdAt: 'createdAt' in value && typeof value.createdAt === 'string' &&
    /^[1-9]\d{0,18}$/.test(value.createdAt) ? value.createdAt : null};
}

function processCreatedAt(pid: number): string {
  const command = "$ErrorActionPreference = 'Stop'; [Diagnostics.Process]::GetProcessById(" + pid +
    ").StartTime.ToFileTimeUtc()";
  const createdAt = execFileSync(systemPowerShell(), ['-NoProfile', '-NonInteractive', '-Command', command],
    {windowsHide: true, encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe']}).trim();
  if (!/^[1-9]\d{0,18}$/.test(createdAt)) throw Error('WRITE_FAILED');
  return createdAt;
}

function lockIsStale(lock: string, stat: fs.BigIntStats): boolean {
  const owner = lockProcess(lock, stat);
  if (owner === null) return BigInt(Date.now() - lockStaleMs) * 1_000_000n > stat.mtimeNs;
  const {pid, createdAt} = owner;
  try { process.kill(pid, 0); } catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
  return createdAt !== null && processCreatedAt(pid) !== createdAt;
}

const holdRecoveryMutex = `
$ErrorActionPreference = 'Stop'
$mutex = [Threading.Mutex]::new($false, $env:TERMINAL_CLAUDE_SETUP_MUTEX)
try {
  try { $held = $mutex.WaitOne(0) }
  catch [Threading.AbandonedMutexException] { $held = $true }
  if (!$held) { exit 1 }
  try {
    [Console]::Write('1')
    [void][Console]::In.Read()
  } finally { $mutex.ReleaseMutex() }
} finally { $mutex.Dispose() }
`;

function recoverSetupLock(dataDir: string, lock: string, flags: number): Promise<number> {
  checkedDirectory(dataDir);
  const directory = fs.lstatSync(dataDir, {bigint: true});
  const mutex = 'Global\\terminal-claude-setup-' + directory.dev + '-' + directory.ino;
  return new Promise((resolve, reject) => {
    const child = execFile(systemPowerShell(), ['-NoProfile', '-NonInteractive', '-Command', holdRecoveryMutex],
      {windowsHide: true, encoding: 'utf8', env: {...process.env, TERMINAL_CLAUDE_SETUP_MUTEX: mutex}},
      error => reject(error ?? Error('WRITE_FAILED')));
    let expired = false;
    const timeout = setTimeout(() => { expired = true; child.kill(); }, 10_000);
    child.once('close', () => clearTimeout(timeout));
    child.stdin?.on('error', reject);
    child.stdout?.once('data', (chunk: string) => {
      clearTimeout(timeout);
      try {
        if (expired || chunk !== '1') throw Error('WRITE_FAILED');
        const stale = checkedLock(dataDir, lock);
        if (!sameFile(directory, fs.lstatSync(dataDir, {bigint: true})) || !lockIsStale(lock, stale)) throw Error('WRITE_FAILED');
        const current = checkedLock(dataDir, lock);
        if (!unchangedFile(stale, current) || !sameFile(directory, fs.lstatSync(dataDir, {bigint: true}))) throw Error('WRITE_FAILED');
        fs.unlinkSync(lock);
        if (fs.lstatSync(lock, {throwIfNoEntry: false})) throw Error('WRITE_FAILED');
        resolve(fs.openSync(lock, flags, 0o600));
      } catch (error) { reject(error); }
      finally { child.stdin?.end(); }
    });
  });
}

type AclEntry = {path: string; kind: 'private-directory' | 'private-file' | 'ancestor' | 'parent'};
type AclRequest = {entries: readonly AclEntry[]; create?: readonly string[]; publish?: {file: string; temp: string; content: string}};

const localDataAcl = `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$trustedOwners = @($sid.Value, 'S-1-5-18', 'S-1-5-32-544')
$installerOwner = 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'
$inheritDirectory = [Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit'
$inheritFile = [Security.AccessControl.InheritanceFlags]::None

function CheckType([string]$p, [bool]$directory, [bool]$optional) {
  try { $attributes = [IO.File]::GetAttributes($p) }
  catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] {
    if ($optional) { return $false }
    throw
  }
  if (($attributes -band [IO.FileAttributes]::ReparsePoint) -or
      [bool]($attributes -band [IO.FileAttributes]::Directory) -ne $directory) {
    throw 'DATA_DIR_UNAVAILABLE'
  }
  return $true
}

function NewSecurity([bool]$directory) {
  if ($directory) {
    $sec = [Security.AccessControl.DirectorySecurity]::new()
    $inherit = $inheritDirectory
  } else {
    $sec = [Security.AccessControl.FileSecurity]::new()
    $inherit = $inheritFile
  }
  $sec.SetOwner($sid)
  $sec.SetAccessRuleProtection($true, $false)
  $rule = [Security.AccessControl.FileSystemAccessRule]::new(
    $sid, [Security.AccessControl.FileSystemRights]::FullControl, $inherit,
    [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow)
  $sec.AddAccessRule($rule)
  return $sec
}

function CheckAcl([string]$p, [string]$kind) {
  $directory = $kind -ne 'private-file'
  [void](CheckType $p $directory $false)
  if ($directory) { $acl = [IO.Directory]::GetAccessControl($p) }
  else { $acl = [IO.File]::GetAccessControl($p) }
  $security = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
  if ($null -eq $security.DiscretionaryAcl) { throw 'DATA_DIR_UNAVAILABLE' }
  $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
  if ($kind -in 'parent', 'ancestor') {
    $volumeRoot = $kind -eq 'ancestor' -and $p -eq [IO.Path]::GetPathRoot($p)
    if ($owner -notin $trustedOwners -and !($volumeRoot -and $owner -eq $installerOwner)) {
      throw 'DATA_DIR_UNAVAILABLE'
    }
    $writeMask = [int][Security.AccessControl.FileSystemRights]'Write,Delete,DeleteSubdirectoriesAndFiles,ChangePermissions,TakeOwnership'
    $writeMask = $writeMask -bor 0x50000000
    foreach ($ace in $security.DiscretionaryAcl) {
      if ([int]$ace.AceFlags -band [int][Security.AccessControl.AceFlags]::InheritOnly) { continue }
      if ($ace -isnot [Security.AccessControl.QualifiedAce]) { throw 'DATA_DIR_UNAVAILABLE' }
      if ($ace.AceQualifier -eq 'AccessDenied') { continue }
      if ($ace.AceQualifier -ne 'AccessAllowed') { throw 'DATA_DIR_UNAVAILABLE' }
      if ($ace.SecurityIdentifier.Value -in $trustedOwners) { continue }
      $granted = $ace.AccessMask -band $writeMask
      if ($volumeRoot -and $granted -eq [int][Security.AccessControl.FileSystemRights]::CreateDirectories) { continue }
      if ($granted) { throw 'DATA_DIR_UNAVAILABLE' }
    }
    return
  }
  $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
  $inherit = if ($directory) { $inheritDirectory } else { $inheritFile }
  if ($owner -ne $sid.Value -or !$acl.AreAccessRulesProtected -or
      $rules.Count -ne 1 -or $security.DiscretionaryAcl.Count -ne 1) { throw 'DATA_DIR_UNAVAILABLE' }
  $rule = $rules[0]
  if ($rule.IdentityReference.Value -ne $sid.Value -or $rule.IsInherited -or $rule.AccessControlType -ne 'Allow' -or
      [int]$rule.FileSystemRights -ne [int][Security.AccessControl.FileSystemRights]::FullControl -or
      $rule.InheritanceFlags -ne $inherit -or $rule.PropagationFlags -ne 'None') { throw 'DATA_DIR_UNAVAILABLE' }
}

foreach ($entry in $request.entries) {
  CheckAcl $entry.path $entry.kind
}
foreach ($p in $request.create) {
  [void](CheckType ([IO.Path]::GetDirectoryName($p)) $true $false)
  if (!(CheckType $p $true $true)) { [void][IO.Directory]::CreateDirectory($p, (NewSecurity $true)) }
  CheckAcl $p 'private-directory'
}
if ($request.publish) {
  $file = $request.publish.file
  $temp = $request.publish.temp
  $parent = [IO.Path]::GetDirectoryName($file)
  CheckAcl $parent 'private-directory'
  $stream = [IO.FileStream]::new($temp, [IO.FileMode]::CreateNew, [Security.AccessControl.FileSystemRights]::FullControl,
    [IO.FileShare]::Read, 4096, [IO.FileOptions]::WriteThrough, (NewSecurity $false))
  try {
    try {
      CheckAcl $temp 'private-file'
      $bytes = [Text.Encoding]::UTF8.GetBytes([string]$request.publish.content)
      $stream.Write($bytes, 0, $bytes.Length)
      $stream.Flush($true)
    } finally { $stream.Dispose() }
    CheckAcl $parent 'private-directory'
    [IO.File]::Move($temp, $file)
  } finally { [IO.File]::Delete($temp) }
}
[Console]::Write('1')
`;

const encodedLocalDataAcl = Buffer.from(localDataAcl, 'utf16le').toString('base64');

function applyLocalDataAcl(input: AclRequest): void {
  const result = execFileSync(systemPowerShell(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encodedLocalDataAcl],
    {input: JSON.stringify(input), encoding: 'utf8', windowsHide: true, timeout: 15_000, stdio: ['pipe', 'pipe', 'pipe']});
  if (result !== '1') throw Error('DATA_DIR_UNAVAILABLE');
}

export function assertLocalDataAcl(entries: readonly AclEntry[]): void {
  applyLocalDataAcl({entries});
}

export function localAclAncestors(dir: string): string[] {
  const paths: string[] = [];
  for (let at = dir; path.dirname(at) !== at;) {
    at = path.dirname(at);
    paths.push(at);
  }
  return paths;
}

function prepareDataDirectory(dir: string, create: boolean): void {
  const ancestors = localAclAncestors(dir);
  if (!ancestors.length) throw Error('DATA_DIR_UNAVAILABLE');
  const chain = [dir, ...ancestors];
  const existing = chain.findIndex(file => fs.lstatSync(file, {throwIfNoEntry: false}));
  if (existing < 0 || !ordinaryDirStat(chain[existing], {walkAncestors: true})) throw Error('DATA_DIR_UNAVAILABLE');
  const entries = chain.slice(Math.max(existing, 1)).map((file, i): AclEntry =>
    ({path: file, kind: i === 0 ? 'parent' : 'ancestor'})).reverse();
  if (existing === 0) entries.push({path: dir, kind: 'private-directory'});
  else if (create) {
    applyLocalDataAcl({entries, create: chain.slice(0, existing).reverse()});
    return;
  }
  assertLocalDataAcl(entries);
}

function safeDataDir(dir: string | null, protectedDirs: string[]): string | null {
  if (!dir || !batchSafePath(dir) || protectedDirs.some(root => isInsideRoot(root, dir) || isInsideRoot(dir, root))) return null;
  try { prepareDataDirectory(dir, false); return dir; } catch { return null; }
}

async function detect(deps: Deps, selected: SetupInitializeInput = {}) {
  const bootstrap = await import('./trusted-bootstrap.ts');
  const host = await import('./host-settings.ts');
  const home = bootstrap.currentPaseoHome();
  const resolve = deps.resolveInfo ?? bootstrap.resolveTrustedRuntimeInfo;
  const {trusted, source} = resolve();
  const plugin = trusted?.pluginRoot ?? bootstrap.resolveCurrentPluginRoot(home);
  const excluded = [home, ...(plugin ? [plugin] : [])];
  const dataDir = plugin ? safeDataDir(bootstrap.defaultLocalDataDir(), excluded) : null;
  const protectedDirs = dataDir ? [...excluded, dataDir] : excluded;
  const candidates = claudeCandidates(protectedDirs);
  const roots = host.paseoInstallRootCandidates().filter(candidate => ordinaryFile(path.join(candidate.value, 'Paseo.exe')));
  const cli = (root: string) => path.join(root, 'resources', 'bin', 'paseo.cmd');
  const paseoRoot = selected.paseoInstallRoot ?? roots.find(root => ordinaryFile(cli(root.value)))?.value ?? roots[0]?.value ?? null;
  const daemon = detectDaemon(home);
  const port = await selectPort(selected.hookPort, deps.portAvailable);
  const claude = selected.claudePath ?? candidates[0] ?? null;
  const issues: SetupIssueCode[] = [];
  if (trusted) issues.push('ALREADY_INITIALIZED');
  if (!dataDir || (!trusted && source !== 'none')) issues.push('DATA_DIR_UNAVAILABLE');
  if (!claude) issues.push('CLAUDE_NOT_FOUND');
  else if (!validClaude(claude) || protectedDirs.some(root => isInsideRoot(root, claude))) issues.push('CLAUDE_PATH_INVALID');
  if (!paseoRoot || !isWindowsAbsolutePath(paseoRoot) || !batchSafePath(paseoRoot) || protectedDirs.some(root => isInsideRoot(root, paseoRoot)) ||
      !ordinaryFile(path.join(paseoRoot, 'Paseo.exe'))) issues.push('PASEO_ROOT_NOT_FOUND');
  else if (!ordinaryFile(cli(paseoRoot))) issues.push('PASEO_CLI_NOT_FOUND');
  if (!daemon) issues.push('DAEMON_URL_INVALID');
  if (!port) issues.push('HOOK_PORT_UNAVAILABLE');
  return {trusted, source, dataDir, candidates, claude, paseoRoot, daemon, port, issues};
}

export async function previewFirstRunSetup(deps: Deps = {}): Promise<SetupPreviewResult> {
  if (!isWindows(deps)) return {ok: true, data: {schemaVersion: 1, platformSupported: false, initialized: false,
    source: 'none', dataDir: null, detectedClaudePath: null, detectedClaudeVersion: null, claudeCandidates: [],
    detectedPaseoRoot: null, detectedDaemonUrl: defaultDaemon, suggestedHookPort: defaultPort, modifiesClaudeSettings: false,
    issues: ['UNSUPPORTED_PLATFORM']}};
  try {
    const {trusted, source, dataDir, candidates, claude, paseoRoot, daemon, port, issues} = await detect(deps);
    return {ok: true, data: {schemaVersion: 1, platformSupported: true, initialized: Boolean(trusted), source, dataDir,
      detectedClaudePath: claude, detectedClaudeVersion: version(claude), claudeCandidates: candidates, detectedPaseoRoot: paseoRoot,
      detectedDaemonUrl: daemon ?? defaultDaemon, suggestedHookPort: port ?? defaultPort, modifiesClaudeSettings: false, issues}};
  } catch { return failure('PROBE_FAILED'); }
}

function publishNew(file: string, record: object): fs.BigIntStats | null {
  const parent = path.dirname(file);
  checkedDirectory(parent);
  const temp = path.join(parent, '.' + randomUUID() + '.tmp');
  try {
    applyLocalDataAcl({entries: [], publish: {file, temp, content: JSON.stringify(record) + '\n'}});
  } catch (error) {
    if (fs.lstatSync(file, {throwIfNoEntry: false})) return null;
    throw error;
  }
  return ordinaryFileStat(file, {bigint: true}) as fs.BigIntStats;
}

function removePublication(file: string, owned: fs.BigIntStats | null): boolean {
  checkedDirectory(path.dirname(file));
  const current = fs.lstatSync(file, {bigint: true, throwIfNoEntry: false});
  if (!current) return true;
  if (!owned || !unchangedFile(owned, current)) return false;
  fs.unlinkSync(file);
  return true;
}

const runtimeString = (value: unknown): string | null => typeof value === 'string' && value.trim() ? value : null;

function initialized(trusted: Trusted, alreadyInitialized: boolean): SetupInitializeResult {
  const {runtimeFile} = trusted;
  const record = readOrdinaryJson(runtimeFile, {maxBytes: 1024 * 1024})?.value;
  if (!record) return failure('PROBE_FAILED');
  const claudePath = runtimeString(record.claudePath);
  const hookPort = SetupInitializeDataSchema.shape.hookPort.safeParse(record.hookPort);
  return SetupInitializeResultSchema.parse({ok: true, data: {schemaVersion: 1, initialized: true, alreadyInitialized,
    dataDir: path.dirname(trusted.stateRoot), runtimeFile, claudePath, claudeVersion: version(claudePath),
    paseoInstallRoot: runtimeString(record.paseoInstallRoot), daemonUrl: runtimeString(record.url),
    hookPort: hookPort.success ? hookPort.data : null, modifiesClaudeSettings: false}});
}

let thisProcessCreatedAt: string | undefined;

export async function initializeFirstRunSetup(input: SetupInitializeInput, deps: Deps = {}): Promise<SetupInitializeResult> {
  if (!isWindows(deps)) return failure('UNSUPPORTED_PLATFORM');
  const parsed = SetupInitializeInputSchema.safeParse(input);
  if (!parsed.success) return failure('TYPE');
  try {
    const resolve = deps.resolveInfo ?? (await import('./trusted-bootstrap.ts')).resolveTrustedRuntimeInfo;
    const before = resolve();
    if (before.trusted) return initialized(before.trusted, true);
    if (before.source !== 'none') return failure('DATA_DIR_UNAVAILABLE');
    const {trusted, dataDir, claude, paseoRoot, daemon, port, issues} = await detect(deps, parsed.data);
    if (trusted) return initialized(trusted, true);
    if (issues.length) return failure(issues[0]);
    if (!dataDir || !claude || !paseoRoot || !daemon || !port) return failure('PROBE_FAILED');
    try { prepareDataDirectory(dataDir, true); } catch { return failure('DATA_DIR_UNAVAILABLE'); }
    thisProcessCreatedAt ??= processCreatedAt(process.pid);
    const lock = path.join(dataDir, '.setup.lock');
    const flags = fs.constants;
    const temporaryFlag = 'UV_FS_O_TEMPORARY' in flags ? flags.UV_FS_O_TEMPORARY : undefined;
    const temporary = typeof temporaryFlag === 'number' && Number.isInteger(temporaryFlag) &&
      temporaryFlag > 0 && temporaryFlag <= 0x7fffffff ? temporaryFlag : 0;
    const openFlags = flags.O_CREAT | flags.O_EXCL | flags.O_WRONLY | temporary;
    checkedDirectory(dataDir);
    let fd: number;
    if (fs.lstatSync(lock, {throwIfNoEntry: false})) {
      fd = await recoverSetupLock(dataDir, lock, openFlags);
    } else {
      try { fd = fs.openSync(lock, openFlags, 0o600); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        fd = await recoverSetupLock(dataDir, lock, openFlags);
      }
    }
    let owned: fs.BigIntStats | undefined;
    try {
      owned = fs.fstatSync(fd, {bigint: true});
      if (!sameFile(owned, checkedLock(dataDir, lock))) throw Error('WRITE_FAILED');
      fs.writeFileSync(fd, JSON.stringify({pid: process.pid, token: randomUUID(), at: Date.now(), createdAt: thisProcessCreatedAt}) + '\n');
      fs.fsyncSync(fd);
      if (!sameFile(owned, checkedLock(dataDir, lock))) throw Error('WRITE_FAILED');
      const current = resolve();
      if (current.trusted) return initialized(current.trusted, true);
      if (current.source !== 'none') return failure('DATA_DIR_UNAVAILABLE');
      const stateRoot = path.join(dataDir, 'state'), registry = path.join(stateRoot, 'registry');
      const privateDir = path.join(dataDir, 'private'), runtimeFile = path.join(registry, 'terminal-chat-runtime.json');
      if (fs.lstatSync(runtimeFile, {throwIfNoEntry: false})) return failure('DATA_DIR_UNAVAILABLE');
      applyLocalDataAcl({entries: [{path: dataDir, kind: 'private-directory'}],
        create: [stateRoot, registry, path.join(registry, 'managed'), privateDir]});
      const runtime = publishNew(runtimeFile, {url: daemon, registry, hookPort: port, managedEnabled: true, hiddenTerminal: true,
        claudePath: claude, claudeMinVersion: '2.1.0', paseoInstallRoot: paseoRoot,
        paseoCli: {program: path.join(paseoRoot, 'resources', 'bin', 'paseo.cmd'), args: []}, nativeMcpPrivateRoot: privateDir});
      if (!runtime) return failure('DATA_DIR_UNAVAILABLE');
      const trustedFile = path.join(dataDir, 'trusted-roots.json');
      let descriptor: fs.BigIntStats | null = null;
      let committed = false;
      try {
        descriptor = publishNew(trustedFile, {v: 2, kind: 'terminal-chat-protected-roots', runtimeFile, stateRoot});
        if (!descriptor) return failure('DATA_DIR_UNAVAILABLE');
        const after = resolve();
        if (after.trusted && after.source === 'local-app-data' && path.relative(runtimeFile, after.trusted.runtimeFile) === '') {
          const result = initialized(after.trusted, false);
          if (result.ok) {
            committed = true;
            return result;
          }
        }
        return failure('WRITE_FAILED');
      } finally {
        if (!committed && removePublication(trustedFile, descriptor)) removePublication(runtimeFile, runtime);
      }
    } finally {
      try { fs.closeSync(fd); } finally {
        if (!temporary && owned) {
          try {
            if (sameFile(owned, checkedLock(dataDir, lock))) fs.unlinkSync(lock);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }
        }
      }
    }
  } catch { return failure('WRITE_FAILED'); }
}

export function registerFirstRunSetup(server: PluginServerContext, resolveInfo: ResolveInfo): void {
  registerReadModel(server, setupPreviewRpc, SetupPreviewResultSchema, () => previewFirstRunSetup({resolveInfo}));
  registerAction(server, setupInitializeRpc, {input: SetupInitializeInputSchema, output: SetupInitializeResultSchema},
    (input: SetupInitializeInput) => initializeFirstRunSetup(input, {resolveInfo}));
}
