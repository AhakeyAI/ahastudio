import { assertProjectConfig } from './protocol.js';
import type { RepositoryIdentity } from './types.js';

export class ContractError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

export function parseContract(name: 'projectConfig', input: unknown): { name: string; repository: RepositoryIdentity } {
  try { assertProjectConfig(input); }
  catch { throw new ContractError('INVALID_INPUT', 'Invalid ' + name + ' contract'); }
  return input;
}
