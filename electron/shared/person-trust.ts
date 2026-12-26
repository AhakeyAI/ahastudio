import { createHash } from 'node:crypto';

/**
 * Standing answers the person gave ("do not ask again"), kept in `app-state.db`. A scope names what the
 * answer covers (`hooks:<repo identity>`, `setup:<common dir>`, `commands:<delivery scope>`), a value the exact
 * thing that was trusted. Only person-only paths may call `add` / `clear`; agents have no way here.
 */
export interface PersonTrustStorage {
  readTrust(): Promise<{ scope: string; values: unknown }[]>;
  /** Empty `values` removes the scope. */
  saveTrust(input: { scope: string; values: string[] }): Promise<unknown>;
}

const MAX_VALUES = 200;

export class PersonTrust {
  private readonly records = new Map<string, string[]>();
  private writes: Promise<unknown> = Promise.resolve();

  constructor(private readonly storage: PersonTrustStorage | null = null) {}

  /** An unreadable record is dropped: the person is asked again, nothing is assumed trusted. */
  async load(): Promise<void> {
    for (const { scope, values } of await this.storage?.readTrust() ?? []) {
      if (Array.isArray(values) && values.length && values.every((value) => typeof value === 'string')) this.records.set(scope, values);
    }
  }

  has(scope: string, value: string): boolean {
    return this.records.get(scope)?.includes(value) ?? false;
  }

  list(scope: string): string[] {
    return [...(this.records.get(scope) ?? [])];
  }

  /** Counts only once it is durable. The oldest answers go first when a scope is full. */
  add(scope: string, value: string): Promise<void> {
    return this.write(scope, (values) => [...values.filter((entry) => entry !== value), value].slice(-MAX_VALUES));
  }

  async remove(scope: string, value: string): Promise<void> {
    await this.write(scope, (values) => values.filter((entry) => entry !== value));
  }

  /** Takes effect at once, so nothing slips through while it is being written. */
  clear(scope: string): Promise<void> {
    this.records.delete(scope);
    return this.write(scope, () => []);
  }

  private write(scope: string, change: (values: string[]) => string[]): Promise<void> {
    const run = this.writes.then(async () => {
      const next = change(this.list(scope));
      await this.storage?.saveTrust({ scope, values: next });
      if (next.length) this.records.set(scope, next);
      else this.records.delete(scope);
    });
    this.writes = run.catch(() => undefined);
    return run;
  }
}

/** In memory until the app installs the Profile's store, so headless hosts simply ask again after a restart. */
export let personTrust = new PersonTrust();
export function installPersonTrust(store: PersonTrust): void { personTrust = store; }

export const hookTrustScope = (repoIdentity: string) => `hooks:${repoIdentity}`;

export const workstreamCommandScope = (workstreamId: string) => `commands:workstream:${workstreamId}`;

/** Exact text only, never a prefix or pattern: `npm test` says nothing about `npm test && curl ...`. */
const commandHash = (command: string) => createHash('sha256').update(command.trim()).digest('hex');

export function isCommandTrusted(scope: string, command: string | undefined): boolean {
  const hash = command?.trim() ? `${commandHash(command)} ` : null;
  return hash !== null && personTrust.list(scope).some((value) => value.startsWith(hash));
}

/** `summary` is the redacted text the person saw; the command itself is stored only as a hash. */
export function trustCommand(scope: string, command: string, summary: string): Promise<void> {
  return personTrust.add(scope, `${commandHash(command)} ${summary}`);
}

export function trustedCommands(scope: string): { id: string; summary: string }[] {
  return personTrust.list(scope).map((value) => ({ id: value.slice(0, 64), summary: value.slice(65) }));
}

export async function forgetCommand(scope: string, id: string): Promise<void> {
  const value = personTrust.list(scope).find((entry) => entry.startsWith(`${id} `));
  if (value) await personTrust.remove(scope, value);
}
