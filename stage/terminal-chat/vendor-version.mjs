import fs from 'node:fs';
import path from 'node:path';

export const upgradeNotice = 'Paseo 已升级，请运行 vendor-sync';
export function vendorVersion() {
  try { return JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'vendor/VERSION.json'), 'utf8')).paseoVersion; }
  catch { return undefined; }
}
export async function compareVersions(client, log, notify) {
  try {
    const vendor = vendorVersion(), override = !!process.env.TERMINAL_CHAT_SDK_DIST;
    if (!vendor) { await log('vendor-version-unavailable', {vendor: null, override}); await notify?.(upgradeNotice); return false; }
    const {qualifyHost} = await import('./runtime/host-version-gate.ts');
    const decision = await qualifyHost(client);
    if (decision === 'AVAILABLE') { await log('vendor-version-match', {vendor, decision, override}); return true; }
    await log('vendor-version-mismatch', {vendor, decision, override});
    await notify?.(upgradeNotice);
    return false;
  } catch {
    try { await log('vendor-version-check-error', {kind: 'exception'}); } catch {}
    return false;
  }
}
