import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * The one in-memory credential table for every agent-facing MCP caller (U2): Swarm members and
 * coordinators, Workstream Orchestrators, sub-agents and the person's adapters. Tokens are 256-bit,
 * looked up by their SHA-256, compared in constant time, and never persisted. Each platform works in
 * its own plane, so a token issued for one plane never authenticates on the other.
 */
export class AgentTokenTable {
  /** Host-only redaction input. Never return credentials across IPC or MCP. */
  redactionSecrets(): string[] {
    return Array.from(this.entries.values(), entry => entry.token);
  }

  private readonly entries = new Map<string, { plane: string; token: string; value: unknown }>();

  /** A plane-scoped view; every view of the same plane shares the same entries. */
  scope<C>(plane: string): TokenScope<C> {
    return new TokenScope<C>(plane, this.entries);
  }
}

function tokenKey(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function sameToken(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export class TokenScope<C> {
  constructor(
    private readonly plane: string,
    private readonly entries: Map<string, { plane: string; token: string; value: unknown }>,
  ) {}

  /** Issues a fresh token for `value`. */
  issue(value: C): string {
    const token = randomBytes(32).toString('hex');
    this.entries.set(tokenKey(token), { plane: this.plane, token, value });
    return token;
  }

  /** The value behind `token` in this plane, or null. */
  lookup(token: string | null | undefined): C | null {
    if (!token) return null;
    const entry = this.entries.get(tokenKey(token));
    if (!entry || entry.plane !== this.plane || !sameToken(entry.token, token)) return null;
    return entry.value as C;
  }

  revoke(token: string | null | undefined): void {
    if (!token) return;
    const key = tokenKey(token);
    if (this.entries.get(key)?.plane === this.plane) this.entries.delete(key);
  }

  revokeWhere(predicate: (value: C, token: string) => boolean): void {
    for (const [key, entry] of this.entries) {
      if (entry.plane === this.plane && predicate(entry.value as C, entry.token)) this.entries.delete(key);
    }
  }

  /** Revokes every token of this plane. */
  clear(): void {
    this.revokeWhere(() => true);
  }
}
