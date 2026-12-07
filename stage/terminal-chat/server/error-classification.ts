export type DiagnosticCode = 'TYPE' | 'PROBE_FAILED' | 'unknown';

export function classifyError(input: unknown): DiagnosticCode {
  try {
    return input instanceof TypeError ? 'TYPE' : 'PROBE_FAILED';
  } catch {
    return 'PROBE_FAILED';
  }
}
