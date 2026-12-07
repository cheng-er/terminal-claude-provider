type Decision = 'AVAILABLE' | 'MISSING_CAPABILITY' | 'MISSING_STATUS_METHOD' | 'WRONG_IDENTITY' | 'UNKNOWN_ABI' | 'no_server_info' | 'host_unreachable';
interface HostClient {
  getLastServerInfoMessage(): {version?: string | null; serverId: string; permissions?: readonly string[]; protocolVersion?: number} | null;
  getDaemonStatus(): Promise<{version?: string | null; serverId?: string}>;
}

const reviewedProtocols: ReadonlySet<number> = new Set([1]);
const requiredPermission = 'daemon.read';

type Qualification = Readonly<{decision: Decision; version: string | null; checkedAt: number}>;
let lastQualification: Qualification | null = null;

export function lastHostQualification(): Qualification | null {
  return lastQualification;
}

export async function qualifyHost(client: HostClient): Promise<Decision> {
  let observedVersion: string | null = null;
  function finish(decision: Decision): Decision {
    lastQualification = Object.freeze({decision, version: observedVersion, checkedAt: Date.now()});
    return decision;
  }
  let info: ReturnType<HostClient['getLastServerInfoMessage']>;
  try {
    info = client.getLastServerInfoMessage();
  } catch {
    return finish('no_server_info');
  }
  if (!info) return finish('no_server_info');
  const {version, serverId, permissions, protocolVersion} = info;
  if (typeof version === 'string') observedVersion = version;
  if (typeof client.getDaemonStatus !== 'function') return finish('MISSING_STATUS_METHOD');
  let status: Awaited<ReturnType<HostClient['getDaemonStatus']>>;
  try {
    status = await client.getDaemonStatus();
  } catch {
    return finish('host_unreachable');
  }
  const reported = typeof status === 'object' && status !== null && 'serverId' in status ? status.serverId : undefined;
  if (typeof serverId !== 'string' || !serverId || reported !== serverId) return finish('WRONG_IDENTITY');
  if (!Array.isArray(permissions) || !permissions.includes(requiredPermission)) return finish('MISSING_CAPABILITY');
  if (typeof protocolVersion !== 'number' || !reviewedProtocols.has(protocolVersion)) return finish('UNKNOWN_ABI');
  return finish('AVAILABLE');
}
