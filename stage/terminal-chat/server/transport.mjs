import {execFile, spawn} from 'node:child_process';
import path from 'node:path';
import {StringDecoder} from 'node:string_decoder';
import {emitDiagnostic} from './diagnostic-outlet.ts';
import {CLOSE_FORCE_MS} from '../shared/close-budgets.mjs';

const execFileAsync = (file, args, options) =>
  new Promise((resolve, reject) => execFile(file, args, options, (error, stdout, stderr) => error ? reject(error) : resolve({stdout, stderr})));

function readJsonLines(stream, onLine) {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  stream.on('data', chunk => {
    buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    let start = 0;
    for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n', start)) {
      let line = buffer.slice(start, end);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      onLine(line);
      start = end + 1;
    }
    buffer = buffer.slice(start);
  });
  stream.on('end', () => {
    buffer += decoder.end();
    if (buffer.length > 0) {
      const line = buffer.endsWith('\r') ? buffer.slice(0, -1) : buffer;
      buffer = '';
      onLine(line);
    }
  });
}

const windowsGuardProgram=String.raw`
$ErrorActionPreference='Stop'
$owned=@{}
$uncertain=$false
function Capture($parents) {
 while($parents.Count){
  $filter=($parents.Keys | ForEach-Object {"ParentProcessId="+$_}) -join ' OR '
  $next=@{}
  $rows=Get-CimInstance Win32_Process -Filter $filter -Property ProcessId,ParentProcessId,CreationDate,CommandLine,ExecutablePath
  foreach($row in $rows) {
   if($owned.ContainsKey($row.ProcessId)){continue}
   if(!$row.CommandLine -or !$row.ExecutablePath){$script:uncertain=$true;continue}
   if($row.CommandLine -match '(?i)(?:^|[\\/\s"])coordinator\.mjs(?:$|[\s"])'){continue}
   $child=$null
   try {
    $child=[Diagnostics.Process]::GetProcessById($row.ProcessId)
    $null=$child.Handle
    $born=$child.StartTime.ToUniversalTime()
    if($born -lt $parents[$row.ParentProcessId] -or
       [Math]::Abs($born.Ticks-$row.CreationDate.ToUniversalTime().Ticks) -ge 10 -or
       $child.MainModule.FileName -ne $row.ExecutablePath){$script:uncertain=$true;continue}
    $owned[$row.ProcessId]=@{process=$child;born=$born}
    $next[$row.ProcessId]=$born
   }catch{$script:uncertain=$true}
   finally{if($child -and !$owned.ContainsKey($row.ProcessId)){$child.Dispose()}}
  }
  $parents=$next
 }
}
function StopOwned {
 foreach($item in $owned.Values){
  try{if(!$item.process.HasExited){$item.process.Kill()}}
  catch{if(!$item.process.HasExited){$script:uncertain=$true}}
 }
}
try{
 $root=[Diagnostics.Process]::GetProcessById([int]$env:TERMINAL_CHAT_BRIDGE_PID)
 $null=$root.Handle
 $row=Get-CimInstance Win32_Process -Filter ("ProcessId="+$root.Id) -Property ParentProcessId
 if($row.ParentProcessId -ne [int]$env:TERMINAL_CHAT_PROVIDER_PID){exit 1}
 $born=$root.StartTime.ToUniversalTime()
 [Console]::WriteLine('pinned')
 $null=[Console]::ReadLine()
 $parents=@{([uint32]$root.Id)=$born}
 Capture $parents
 [Console]::WriteLine('captured')
 $root.WaitForExit()
 StopOwned
 foreach($id in $owned.Keys){$parents[$id]=$owned[$id].born}
 Capture $parents
 StopOwned
 foreach($item in $owned.Values){$item.process.WaitForExit();$item.process.Dispose()}
 if($uncertain){exit 1}
 [Console]::WriteLine('swept')
}finally{if($root){$root.Dispose()}}
`;

function windowsRoot() {
  const root = process.env.SystemRoot || process.env.windir;
  if (!root || !path.isAbsolute(root)) throw Object.assign(Error('DIRECT_MCP_BRIDGE_CLOSE_FAILED'), {code: 'DIRECT_MCP_BRIDGE_CLOSE_FAILED'});
  return root;
}

function pinWindowsBridge(child) {
  const root = windowsRoot();
  const monitor = spawn(
    path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(windowsGuardProgram, 'utf16le').toString('base64')],
    {
      stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
      env: {...process.env, SystemRoot: root, TERMINAL_CHAT_BRIDGE_PID: String(child.pid), TERMINAL_CHAT_PROVIDER_PID: String(process.pid)},
    },
  );
  const pin = Promise.withResolvers(), captured = Promise.withResolvers(), swept = Promise.withResolvers();
  readJsonLines(monitor.stdout, line => {
    if (line === 'pinned') pin.resolve(true);
    else if (line === 'captured') captured.resolve(true);
    else if (line === 'swept') swept.resolve(true);
  });
  const ended = () => { pin.resolve(false); captured.resolve(false); swept.resolve(false); };
  monitor.once('error', ended);
  monitor.once('close', ended);
  monitor.stdin.on('error', ended);
  return {
    ready: pin.promise,
    pinned: () => monitor.exitCode === null && monitor.signalCode === null,
    capture() { if (!monitor.stdin.writableEnded) monitor.stdin.end(); return captured.promise; },
    swept: swept.promise,
    release() { monitor.kill(); },
  };
}

async function unixProcessRows(args) {
  const {stdout} = await execFileAsync('ps', args, {timeout: CLOSE_FORCE_MS});
  return stdout.trim().split('\n').map(row => row.trim()).filter(Boolean);
}

async function stopUnixBridge(child) {
  const fields = 'pid=,ppid=,pgid=,lstart=';
  try {
    const rows = await unixProcessRows(['-A', '-o', fields]);
    const children = new Map();
    for (const row of rows) {
      const [pid, parent] = row.split(/\s+/);
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push({pid, identity: row.replace(/\s+/g, ' ')});
    }
    const visit = async parent => {
      for (const {pid, identity} of children.get(parent) ?? []) {
        try {
          const inspect = async () => (await unixProcessRows(['-ww', '-p', pid, '-o', fields + ',args=']))[0]?.replace(/\s+/g, ' ');
          const current = await inspect();
          if (!current?.startsWith(identity + ' ')) { emitDiagnostic('PROBE_FAILED'); continue; }
          if (/(?:^|[\/\s"])coordinator[.]mjs(?:$|[\s"])/i.test(current)) continue;
          await visit(pid);
          if (await inspect() === current) process.kill(Number(pid), 'SIGKILL');
          else emitDiagnostic('PROBE_FAILED');
        } catch { emitDiagnostic('PROBE_FAILED'); }
      }
    };
    if (rows.some(row => {
      const [pid, ppid, pgid] = row.split(/\s+/);
      return Number(pid) === child.pid && Number(ppid) === process.pid && pid === pgid;
    })) await visit(String(child.pid));
    else emitDiagnostic('PROBE_FAILED');
  } catch { emitDiagnostic('PROBE_FAILED'); }
  child.kill('SIGKILL');
}

export async function readProviderCatalog(launch) {
  let stdout;
  try {
    ({stdout} = await execFileAsync(launch.command, [...launch.args, '--terminal-chat-direct-mcp', '--terminal-chat-read-catalog'], {
      env: launch.env, windowsHide: true, timeout: 15000, maxBuffer: 1024 * 1024,
    }));
  } catch { throw Error('Terminal catalog unavailable'); }
  const reply = JSON.parse(stdout);
  if (reply.jsonrpc !== '2.0' || reply.id !== 'catalog' || !Array.isArray(reply.result?.modes) ||
      !Array.isArray(reply.result.models)) throw Error('Invalid terminal catalog');
  return reply.result;
}

export async function archiveProviderSession(launch, sessionId) {
  try {
    await execFileAsync(launch.command, [...launch.args, '--terminal-chat-direct-mcp', '--terminal-chat-archive', sessionId], {
      env: launch.env, windowsHide: true, timeout: 12000,
    });
  } catch { throw Error('Terminal archive unavailable'); }
}

import {PLUGIN_GRACE_MS, bridgeDrainDeadlines} from '../shared/close-budgets.mjs';

export function bridgeConnector(launch, env, binding, {onHostRejection, onHostQualification, isCapabilityProbe, onTransportLost} = {}) {
  let stopped = false, shutdown = async () => {}, forceShutdown = async () => {}, failTransport = () => {};
  let observed = Object.freeze({started: false}), completion = Promise.resolve(observed);
  let explicitCloseSent = false, sessionOpenWritten = false;
  const connect = async () => {
    if (stopped) throw Error('DIRECT_MCP_BRIDGE_CLOSE_FAILED');
    explicitCloseSent = false;
    sessionOpenWritten = false;
    const probe = isCapabilityProbe?.();
    const source = Symbol();
    const child = spawn(launch.command, [...launch.args, '--terminal-chat-direct-mcp'], {
      env: {...launch.env, ...env, TERMINAL_CHAT_HOST_REPLY: '1', TERMINAL_CHAT_DRAIN_BUDGET: '1'},
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'], windowsHide: true, detached: process.platform !== 'win32',
    });
    const guard = process.platform === 'win32' && child.pid ? pinWindowsBridge(child) : null;
    let forcing = false, drainFamily = false, drainDeadline;
    child.on('message', message => {
      if (message?.draining === true && drainDeadline !== undefined && child.connected) {
        const end = Math.min(drainDeadline, bridgeDrainDeadlines.get(exit) ?? Infinity);
        const drainRemainingMs = Math.max(0, Math.floor(end - performance.now()));
        child.send({drainRemainingMs}, error => { if (error && !observed) emitDiagnostic('PROBE_FAILED'); });
        return;
      }
      if (typeof message?.hostRejection !== 'string') return;
      onHostQualification?.(source, message);
      if (!message.hostRejection && Object.hasOwn(message, 'qualifiedAt')) return;
      if (message.hostRejection) onHostRejection?.(message.hostRejection);
      child.send({received: true}, error => { if (error) binding.close(error); });
    });
    observed = null;
    completion = new Promise(resolve => child.once('close', (code, signal) => {
      onHostQualification?.(source, null);
      const status = Object.freeze({code, signal});
      if (completion === exit) observed = status;
      if (!forcing && !drainFamily) guard?.release();
      resolve(status);
    }));
    const exit = completion;
    let reader, readableClosed = false, closing = false, stderr = '', settled;
    const writeStop = new AbortController();
    const explain = () => stderr.trim().split(/\r?\n/).filter(Boolean).slice(-3).join(' ');
    const close = (pluginShutdown = false, explicitClose = false) => {
      if (pluginShutdown === true) {
        drainFamily = true;
        drainDeadline ??= performance.now() + PLUGIN_GRACE_MS;
      }
      if (settled) return settled;
      closing = true;
      writeStop.abort(Error('Bridge transport is closed'));
      return settled = (async () => {
        void guard?.capture();
        if (pluginShutdown === true) {
          child.stdin.end('{"jsonrpc":"2.0","method":"_terminal_chat/detach"}\n');
        }
        else if (explicitClose) {
          const method = explicitClose === 'cancel-open' ? '_terminal_chat/cancel-open' : '_terminal_chat/close';
          child.stdin.end(JSON.stringify({jsonrpc: '2.0', method}) + '\n', error => {
            if (completion === exit) explicitCloseSent = !error;
          });
        }
        else child.stdin.end();
        const {code} = await exit;
        if (drainFamily && guard && !await guard.swept) emitDiagnostic('PROBE_FAILED');
        if (code !== 0) throw Error(code === 73 ? 'DIRECT_MCP_EXIT_UNCONFIRMED' : 'DIRECT_MCP_BRIDGE_CLOSE_FAILED');
      })();
    };
    shutdown = close;
    forceShutdown = async (pluginShutdown = false) => {
      const canSignal = !observed && child.pid && child.exitCode === null && child.signalCode === null;
      if (canSignal) {
        if (process.platform === 'win32') {
          const root = windowsRoot();
          if (!guard?.pinned() || !await guard.ready) {
            emitDiagnostic('PROBE_FAILED');
            child.kill('SIGKILL');
          } else {
            forcing = true;
            try {
              const captured = guard.capture();
              if (!settled || pluginShutdown) await captured;
              if (pluginShutdown) child.kill('SIGKILL');
              else await execFileAsync(path.join(root, 'System32', 'taskkill.exe'), ['/pid', String(child.pid), '/f'], {
                env: {...process.env, SystemRoot: root}, windowsHide: true, timeout: CLOSE_FORCE_MS,
              });
              await completion;
              if (!await guard.swept) emitDiagnostic('PROBE_FAILED');
            } finally {
              forcing = false;
              if (observed) guard.release();
            }
          }
        } else {
          await stopUnixBridge(child);
        }
      }
      const {code} = await completion;
      if (code === 73) throw Error('DIRECT_MCP_EXIT_UNCONFIRMED');
      if (!canSignal && code !== 0) throw Error('DIRECT_MCP_BRIDGE_CLOSE_FAILED');
    };
    child.stderr.on('data', chunk => { stderr = `${stderr}${chunk.toString('utf8')}`.slice(-8000); });
    const fail = error => {
      if (closing) return;
      const detail = explain();
      binding.close(detail ? Error(`${error.message}：${detail}`) : error);
      void close(true).catch(() => {});
      if (!readableClosed) { readableClosed = true; reader?.error(error); }
      onTransportLost?.();
    };
    failTransport = fail;
    binding.onFailure = fail;
    child.stdin.on('error', fail);
    child.on('error', fail);
    const stream = {
      readable: new ReadableStream({
        start(controller) {
          reader = controller;
          readJsonLines(child.stdout, line => {
            if (closing) return;
            try { controller.enqueue(JSON.parse(line)); } catch (error) { fail(error); }
          });
          child.on('close', () => {
            if (!readableClosed) { readableClosed = true; controller.close(); }
            if (!closing) {
              const detail = explain();
              binding.close(detail ? Error(`终端 Claude 桥接进程退出：${detail}`) : Error('Bridge process exited'));
              closing = true;
              writeStop.abort(Error('Bridge process exited'));
              onTransportLost?.();
            }
          });
        },
        cancel() { readableClosed = true; return close(); },
      }),
      writable: new WritableStream({
        async write(message) {
          writeStop.signal.throwIfAborted();
          const {promise, resolve, reject} = Promise.withResolvers();
          void promise.catch(() => {});
          const cancel = () => reject(writeStop.signal.reason);
          writeStop.signal.addEventListener('abort', cancel, {once: true});
          const timer = setTimeout(() => fail(Error('Bridge write timed out')), binding.timeoutMs);
          try {
            const value = binding.serialize(message, promise);
            child.stdin.write(JSON.stringify(value).replaceAll('\u2028','\\u2028').replaceAll('\u2029','\\u2029') + '\n',
              error => error ? reject(error) : resolve());
            if (completion === exit && !probe && (message?.method === 'session/new' || message?.method === 'session/load')) {
              sessionOpenWritten = true;
            }
            await promise;
          } catch (error) {
            fail(error);
            throw error;
          } finally {
            clearTimeout(timer);
            writeStop.signal.removeEventListener('abort', cancel);
          }
        },
        close,
        abort: close,
      }),
    };
    if (guard && !probe) await guard.ready;
    return stream;
  };
  return Object.assign(connect, {
    fail(error) { failTransport(error); },
    shutdown(pluginShutdown = false, explicitClose = false) { stopped = true; return shutdown(pluginShutdown, explicitClose); },
    forceShutdown(pluginShutdown = false) { stopped = true; return forceShutdown(pluginShutdown); },
    exitStatus: () => observed,
    explicitCloseSent: () => explicitCloseSent,
    sessionOpenWritten: () => sessionOpenWritten,
    waitForExit: () => completion,
  });
}

export function wrapSessionConnector(connect, {onConnect, onOpen, onInbound, onOutbound, onClose, forwardFail = false}) {
  const wrapped = async () => {
    const stream = await connect();
    const reader = stream.readable.getReader();
    const writer = stream.writable.getWriter();
    const send = message => writer.write(message);
    const failTransport = error => connect.fail?.(error);
    const state = onConnect?.();
    let opening, nativeSession;
    return {
      readable: new ReadableStream({
        async pull(controller) {
          try {
            for (;;) {
              const {value, done} = await reader.read();
              if (done) { onClose(send, state); controller.close(); return; }
              if (opening !== undefined && value.id === opening && !value.method) {
                opening = undefined;
                nativeSession = value.result?.sessionId;
                onOpen(nativeSession, send, failTransport, true, state);
              }
              if (!onInbound(value, {opening, nativeSession, send, state})) {
                controller.enqueue(value);
                return;
              }
            }
          } catch (error) {
            onClose(send, state);
            controller.error(error);
          }
        },
        cancel(reason) { onClose(send, state); return reader.cancel(reason); },
      }),
      writable: new WritableStream({
        write(message) {
          if (message.method === 'session/new') opening = message.id;
          if (message.method === 'session/load') {
            nativeSession = message.params.sessionId;
            onOpen(nativeSession, send, failTransport, false, state);
          }
          return send(onOutbound ? onOutbound(message) : message);
        },
        close() { onClose(send, state); return writer.close(); },
        abort(reason) { onClose(send, state); return writer.abort(reason); },
      }),
    };
  };
  return Object.assign(wrapped, {
    ...(forwardFail ? {fail: error => connect.fail?.(error)} : {}),
    shutdown: async (pluginShutdown = false, explicitClose = false) => {
      onClose();
      await connect.shutdown(pluginShutdown, explicitClose);
    },
    forceShutdown: pluginShutdown => connect.forceShutdown(pluginShutdown),
    exitStatus: () => connect.exitStatus(),
    explicitCloseSent: () => connect.explicitCloseSent(),
    sessionOpenWritten: () => connect.sessionOpenWritten(),
    waitForExit: () => connect.waitForExit(),
  });
}
