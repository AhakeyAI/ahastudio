// Keep this narrower than the screen privacy guard. A source file may describe
// a token field or reference an environment variable without containing a key.
const credential = /(?:\b(?:sk-(?:proj-|svcacct-)?|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|npm_)[a-z0-9_-]{12,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\beyJ[a-z0-9_-]{5,}\.[a-z0-9_-]{3,}\.[a-z0-9_-]{3,}|\b(?:bearer|basic)[ \t]+[a-z0-9._~+/=-]{8,}|[a-z][\w+.-]{1,20}:\/\/[^\s:@/]+:[^\s@/]+@)/i;
const pemStart = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/;
const pemEnd = /-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/;
// Require an assignment to a credential name and a concrete literal. Match
// suffixes like clientSecret and secretToken, including quoted JSON keys.
const assignment = /(?:pass(?:word|wd|phrase)|secret(?:[-_]?key)?|token|api[-_]?key|access[-_]?key(?:[-_]?id)?|private[-_]?key|authorization|密码|密钥|令牌)["']?[ \t]*(?::|=(?!=))[ \t]*(?:["'\x60](?!\$\{)[^"'\x60\s]|[a-z0-9_+/-]{8,}(?=[ \t]*(?:$|[;,}])))/i;
const continued = /(?:pass(?:word|wd|phrase)|secret(?:[-_]?key)?|token|api[-_]?key|access[-_]?key(?:[-_]?id)?|private[-_]?key|authorization|密码|密钥|令牌)["']?[ \t]*(?::|=)[ \t]*$/i;

// Check original lines before grouping or truncating. A multiline assignment
// can straddle a five-line excerpt boundary. Mark both halves in that case.
export function credentialLines(lines: readonly string[]): ReadonlySet<number> {
  const blocked = new Set<number>();
  let privateKey = false;
  let prior = 0;
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i].normalize('NFKC').replace(/[\u200b-\u200f\u2060-\u2069\ufeff]/g, '');
    const n = i + 1;
    if (pemStart.test(text)) privateKey = true;
    if (privateKey || pemEnd.test(text) || credential.test(text) || assignment.test(text)) blocked.add(n);
    if (pemEnd.test(text)) privateKey = false;
    if (!text.trim()) continue;
    if (prior && assignment.test(lines[prior - 1] + text.trimStart())) {
      blocked.add(prior);
      blocked.add(n);
    }
    prior = continued.test(text) ? n : 0;
  }
  return blocked;
}

export function blockedRange(blocked: ReadonlySet<number>, start: number, end: number): boolean {
  if (!blocked.size) return false;
  for (let line=start; line<=end; line++) if (blocked.has(line)) return true;
  return false;
}

export function containsCredential(text: string): boolean {
  return credentialLines(text.split(/\r?\n/)).size > 0;
}
