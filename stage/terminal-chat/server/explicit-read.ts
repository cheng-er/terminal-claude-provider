export type ExplicitReadDto = {readonly kind: 'explicit-read'; readonly value: string};

export function explicitRead(value: unknown): ExplicitReadDto {
  if (typeof value !== 'string') throw new TypeError('Explicit read value must be a string');
  return Object.freeze({kind: 'explicit-read', value});
}
