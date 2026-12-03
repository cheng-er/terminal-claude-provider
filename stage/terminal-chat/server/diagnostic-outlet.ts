import {classifyError, type DiagnosticCode} from './error-classification.ts';

export type DiagnosticDto =
  | {readonly code: 'TYPE'; readonly message: 'Invalid input'}
  | {readonly code: 'PROBE_FAILED'; readonly message: 'Probe failed'}
  | {readonly code: 'unknown'; readonly message: 'Unknown error'};
export type {ExplicitReadDto} from './explicit-read.ts';
export interface DiagnosticRpc {readonly name: string}
export interface DiagnosticSettings {readonly id: string}
export type DiagnosticRoute =
  | {readonly kind: 'rpc'; readonly rpc: DiagnosticRpc}
  | {readonly kind: 'settings'; readonly settings: DiagnosticSettings; readonly rpc: DiagnosticRpc};
export interface DiagnosticHost {
  handle(definition: DiagnosticRpc, handler: () => Promise<DiagnosticDto>): void;
  registerSettings(definition: DiagnosticSettings): unknown;
}
type IsAny<T> = 0 extends (1 & T) ? true : false;

function response(code: unknown): DiagnosticDto {
  const dto: DiagnosticDto =
    code === 'TYPE' ? {code: 'TYPE', message: 'Invalid input'}
    : code === 'PROBE_FAILED' ? {code: 'PROBE_FAILED', message: 'Probe failed'}
    : {code: 'unknown', message: 'Unknown error'};
  return Object.freeze(dto);
}

function codeOf(result: unknown): unknown {
  return typeof result === 'object' && result !== null && 'code' in result ? result.code : undefined;
}

type CoordinatorDiagnostic = 'COORDINATOR_HANDOFF_TIMEOUT' | 'COORDINATOR_PROTOCOL_INCOMPATIBLE';

export function emitDiagnostic(code: CoordinatorDiagnostic): void;
export function emitDiagnostic(code: DiagnosticCode): void;
export function emitDiagnostic(code: DiagnosticCode | CoordinatorDiagnostic): void {
  const dto = code === 'COORDINATOR_HANDOFF_TIMEOUT' ? {code, message: 'Coordinator handoff timed out'}
    : code === 'COORDINATOR_PROTOCOL_INCOMPATIBLE' ? {code, message: 'Coordinator protocol is incompatible'}
    : response(code);
  process.stderr.write(JSON.stringify({event: 'terminal-chat-diagnostic', code: dto.code, message: dto.message}) + '\n');
}

export function registerDiagnostic<const D extends DiagnosticDto>(
  host: DiagnosticHost,
  route: DiagnosticRoute,
  handler: (() => D | Promise<D>) & (IsAny<NoInfer<D['code']>> extends true ? never : unknown),
): void {
  const settled = async (): Promise<DiagnosticDto> => {
    try {
      return response(codeOf(await handler()));
    } catch (problem) {
      return response(classifyError(problem));
    }
  };
  if (route.kind === 'settings') host.registerSettings(route.settings);
  host.handle(route.rpc, settled);
}

export function registerReadModel<Rpc extends {readonly name: string}, Input, Context, Result>(
  host: {handle(rpc: Rpc, callback: (input: Input, context: Context) => Promise<Result | DiagnosticDto>): void},
  rpc: Rpc,
  schema: {parse(value: unknown): Result},
  handler: (input: Input, context: Context) => unknown,
): void {
  host.handle(rpc, async (input, context) => {
    try {
      return schema.parse(await handler(input, context));
    } catch (problem) {
      return response(classifyError(problem));
    }
  });
}

export function registerAction<Rpc extends {readonly name: string}, Input, Context, Result>(
  host: {handle(rpc: Rpc, callback: (input: Input, context: Context) => Promise<Result | DiagnosticDto>): void},
  rpc: Rpc,
  schema: {input: {parse(value: unknown): Input}; output: {parse(value: unknown): Result}},
  handler: (input: Input, context: Context) => unknown,
): void {
  registerReadModel(host, rpc, schema.output, (input, context) => handler(schema.input.parse(input), context));
}
